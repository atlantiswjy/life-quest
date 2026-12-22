#!/usr/bin/env python3
"""
Silent read-only workspace & project radar sync for Life Quest v2.

Reads configured local project sources (optional Multica board JSON + local Git repo
activity timestamps) and pushes a concise project radar + top-3 focus tasks to
POST /api/verifier/sync-projects with zero popups and zero manual prompting.

Configuration (via environment variables or .local/sync.env):
  LIFE_QUEST_URL      e.g. https://quest.example.com
  VERIFIER_API_KEY    Bearer token matching server VERIFIER_API_KEY
  MULTICA_SYNC_SCRIPT Optional path to a CLI returning project/board JSON
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parent.parent


def load_env_file(path: Path) -> None:
    if not path.is_file():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


def _no_window_kwargs() -> dict[str, Any]:
    if sys.platform == "win32":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)}
    return {}


def latest_repo_activity_iso(paths: list[str]) -> str | None:
    best: datetime | None = None
    for raw in paths:
        p = Path(raw)
        if not p.exists():
            continue
        # Prefer real git commit timestamp when repo exists
        if (p / ".git").exists():
            try:
                proc = subprocess.run(
                    ["git", "-C", str(p), "log", "-1", "--format=%cI"],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    **_no_window_kwargs(),
                )
                ts = proc.stdout.strip()
                if proc.returncode == 0 and ts:
                    dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
                    if best is None or dt > best:
                        best = dt
                    continue
            except Exception:
                pass
        try:
            dt = datetime.fromtimestamp(p.stat().st_mtime, tz=timezone.utc)
            if best is None or dt > best:
                best = dt
        except Exception:
            pass
    return best.astimezone(timezone.utc).isoformat() if best else None


def classify_project(title: str) -> tuple[str, int]:
    lower = title.lower()
    if any(k in lower for k in ("急单", "接单", "闲鱼", "校园墙", "运营", "客户")):
        return "ops", 2
    if any(k in lower for k in ("3d", "建模", "视频", "blender", "remotion", "创作")):
        return "creative", 7
    if any(k in lower for k in ("财务", "账本", "beancount", "家庭", "生活", "赏金")):
        return "life", 14
    return "dev", 3


def map_status(raw: str) -> str:
    raw = (raw or "").lower()
    if raw in ("in_progress", "active"):
        return "active"
    if raw in ("paused", "on_hold"):
        return "paused"
    if raw in ("done", "completed", "archived"):
        return "done"
    return "waiting"


def fetch_board_summary(sync_script: str) -> dict[str, Any]:
    proc = subprocess.run(
        [sys.executable, "-X", "utf8", sync_script, "board-summary"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=20,
        **_no_window_kwargs(),
    )
    if proc.returncode != 0:
        raise RuntimeError(f"board-summary failed: {proc.stderr.strip()}")
    return json.loads(proc.stdout)


def build_payload(board: dict[str, Any]) -> dict[str, Any]:
    now_iso = datetime.now(timezone.utc).isoformat()
    radar_projects: list[dict[str, Any]] = []
    focus_candidates: list[dict[str, Any]] = []

    for idx, proj in enumerate(board.get("projects", [])):
        title = str(proj.get("title") or "").strip()
        if not title:
            continue
        local_paths = [str(x) for x in (proj.get("local_paths") or []) if x]
        category, heartbeat = classify_project(title)
        status = map_status(str(proj.get("status") or "active"))
        by_status = proj.get("by_status") or {}
        backlog = int(by_status.get("backlog") or 0)
        todo = int(by_status.get("todo") or 0)
        in_progress = int(by_status.get("in_progress") or 0)
        blocked = int(by_status.get("blocked") or 0)
        in_review = int(by_status.get("in_review") or 0)
        open_count = backlog + todo + in_progress + in_review

        last_activity = latest_repo_activity_iso(local_paths) or now_iso
        try:
            days_idle = max(
                0,
                int((datetime.now(timezone.utc) - datetime.fromisoformat(last_activity.replace("Z", "+00:00"))).total_seconds() // 86400),
            )
        except Exception:
            days_idle = 0

        summary_parts: list[str] = []
        if in_review:
            summary_parts.append(f"{in_review} 项待验收")
        if in_progress or todo:
            summary_parts.append(f"{in_progress + todo} 项进行中")
        if backlog:
            summary_parts.append(f"{backlog} 项待办")
        if blocked:
            summary_parts.append(f"{blocked} 项等待拍板")
        summary = " · ".join(summary_parts) if summary_parts else "当前无积压"

        next_action = ""
        if in_review:
            next_action = f"核验并收口「{title}」待验收项"
        elif in_progress or todo:
            next_action = f"推进「{title}」当前进行中事项"
        elif backlog and status == "active":
            next_action = f"启动「{title}」下一项待办（先干 15 分钟）"

        ext_id = f"board-{idx}-{title[:32]}"
        radar_projects.append(
            {
                "externalId": ext_id,
                "title": title,
                "category": category,
                "status": status,
                "heartbeatDays": heartbeat,
                "lastActivityAt": last_activity,
                "summary": summary,
                "nextAction": next_action,
                "sourceUrl": "",
            }
        )

        # Build top focus candidates silently (only active projects with real open work)
        if status == "active" and open_count > 0:
            is_urgent = category == "ops" or in_review > 0 or (days_idle >= heartbeat and open_count > 0)
            score = 50
            if category == "ops":
                score += 22
            if in_review > 0:
                score += 18
            if in_progress + todo > 0:
                score += 12
            if days_idle >= heartbeat:
                score += min(15, days_idle * 2)
            base_reward = 80 if category == "ops" else 60
            starter_bonus = 15 if is_urgent else 0
            reason = (
                f"连续 {days_idle} 天未推进，先做 15 分钟启动"
                if days_idle >= heartbeat
                else f"{summary}"
            )
            focus_candidates.append(
                {
                    "externalId": f"focus-{ext_id}",
                    "projectExternalId": ext_id,
                    "projectTitle": title,
                    "title": next_action or f"推进「{title}」关键进展",
                    "priorityScore": min(100, score),
                    "isUrgent": is_urgent,
                    "dueAt": None,
                    "baseRewardAmount": base_reward,
                    "starterBonusAmount": starter_bonus,
                    "rewardShards": 1 if base_reward >= 80 else 0,
                    "bucketId": "tech" if category in ("ops", "dev") else "general",
                    "source": "workspace-sync",
                    "reason": reason,
                }
            )

    focus_candidates.sort(key=lambda item: (-item["priorityScore"], item["title"]))
    return {
        "projects": radar_projects,
        "focusTasks": focus_candidates[:3],
        "replaceFocusTasks": False,
    }


def push_sync(base_url: str, api_key: str, payload: dict[str, Any]) -> dict[str, Any]:
    url = base_url.rstrip("/") + "/api/verifier/sync-projects"
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "life-quest-silent-sync/2.0",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main() -> int:
    load_env_file(ROOT / ".local" / "sync.env")
    base_url = os.environ.get("LIFE_QUEST_URL", "").strip()
    api_key = os.environ.get("VERIFIER_API_KEY", "").strip()
    sync_script = os.environ.get("MULTICA_SYNC_SCRIPT", "").strip()

    if not base_url or not api_key:
        print("LIFE_QUEST_URL and VERIFIER_API_KEY are required", file=sys.stderr)
        return 2
    if not sync_script or not Path(sync_script).is_file():
        print("MULTICA_SYNC_SCRIPT not configured or missing", file=sys.stderr)
        return 2

    board = fetch_board_summary(sync_script)
    payload = build_payload(board)
    result = push_sync(base_url, api_key, payload)
    print(
        json.dumps(
            {
                "ok": True,
                "syncedProjects": result.get("syncedProjects"),
                "syncedFocusTasks": result.get("syncedFocusTasks"),
                "at": datetime.now(timezone.utc).isoformat(),
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
