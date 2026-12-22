#!/usr/bin/env python3
"""Silent read-only workspace and project radar sync for Life Quest v3."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import urllib.error
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from common import (
    DEFAULT_OUTBOX_PATH,
    ROOT,
    flush_outbox,
    is_transient_error,
    load_env_file,
    no_window_kwargs,
    read_json,
    read_outbox,
    request_json,
    save_outbox,
    write_json_atomic,
)


SYNC_SOURCE = "silent-sync-v3"
DEFAULT_HEARTBEAT_DAYS = 30


def run_sync_command(script: str, command: str) -> Any:
    process = subprocess.run(
        [sys.executable, "-X", "utf8", script, command],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        **no_window_kwargs(),
    )
    if process.returncode != 0:
        message = (process.stderr or process.stdout or "").strip()
        raise RuntimeError(f"{command} failed: {message}")
    output = process.stdout.strip()
    try:
        parsed = json.loads(output)
    except json.JSONDecodeError as error:
        obj_start, obj_end = output.find("{"), output.rfind("}")
        arr_start, arr_end = output.find("["), output.rfind("]")
        candidates: list[str] = []
        if arr_start >= 0 and arr_end > arr_start:
            candidates.append(output[arr_start : arr_end + 1])
        if obj_start >= 0 and obj_end > obj_start:
            candidates.append(output[obj_start : obj_end + 1])
        candidates.sort(key=len, reverse=True)
        parsed = None
        for snippet in candidates:
            try:
                parsed = json.loads(snippet)
                break
            except json.JSONDecodeError:
                continue
        if parsed is None:
            raise RuntimeError(f"{command} returned invalid JSON") from error
    if not isinstance(parsed, (dict, list)):
        raise RuntimeError(f"{command} must return a JSON object or array")
    return parsed


def project_list(response: Any) -> list[dict[str, Any]]:
    if isinstance(response, list):
        raw = response
    elif isinstance(response, dict):
        raw = response.get("projects", response.get("data", []))
    else:
        raw = []
    return [item for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []


def board_project_list(response: Any) -> list[dict[str, Any]]:
    if isinstance(response, list):
        raw = response
    elif isinstance(response, dict):
        raw = response.get("projects", response.get("board", response.get("data", [])))
    else:
        raw = []
    return [item for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []


def normalize_title(value: Any) -> str:
    return " ".join(str(value or "").casefold().split())


def normalize_local_paths(value: Any) -> list[str]:
    if isinstance(value, str):
        values = [value]
    elif isinstance(value, (list, tuple)):
        values = value
    else:
        values = []
    return [str(item).replace("\\", "/").casefold().rstrip("/") for item in values if str(item).strip()]


def _safe_datetime(value: Any) -> datetime | None:
    if value in (None, ""):
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    except ValueError:
        return None


def latest_repo_activity_iso(paths: list[str]) -> str | None:
    best: datetime | None = None
    for raw_path in paths:
        path = Path(raw_path)
        if not path.exists():
            continue
        if (path / ".git").exists():
            try:
                process = subprocess.run(
                    ["git", "-C", str(path), "log", "-1", "--format=%cI"],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    timeout=5,
                    **no_window_kwargs(),
                )
                timestamp = process.stdout.strip()
                if process.returncode == 0 and timestamp:
                    parsed = _safe_datetime(timestamp)
                    if parsed and (best is None or parsed > best):
                        best = parsed
                    continue
            except (OSError, subprocess.SubprocessError):
                pass
        try:
            parsed = datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc)
            if best is None or parsed > best:
                best = parsed
        except OSError:
            continue
    return best.isoformat() if best else None


def classify_project(title: str) -> tuple[str, int]:
    lower = title.casefold()
    if any(keyword in lower for keyword in ("urgent", "client", "deadline", "ops", "急单", "接单", "客户")):
        return "ops", 2
    if any(keyword in lower for keyword in ("3d", "model", "video", "blender", "remotion", "creative", "建模", "视频")):
        return "creative", 7
    if any(keyword in lower for keyword in ("finance", "ledger", "beancount", "family", "life", "财务", "家庭", "生活")):
        return "life", 14
    return "dev", 3


def map_status(raw: str) -> str:
    raw = (raw or "").casefold()
    if raw in ("in_progress", "active"):
        return "active"
    if raw in ("paused", "on_hold"):
        return "paused"
    if raw in ("done", "completed", "archived"):
        return "done"
    return "waiting"


def _project_lookup(list_projects: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    lookup: dict[str, dict[str, Any]] = {}
    for project in list_projects:
        title = normalize_title(project.get("title") or project.get("name"))
        if title:
            lookup[title] = project
        for local_path in normalize_local_paths(project.get("local_paths") or project.get("localPaths")):
            lookup.setdefault(local_path, project)
    return lookup


def _match_project(project: dict[str, Any], lookup: dict[str, dict[str, Any]]) -> dict[str, Any] | None:
    title = normalize_title(project.get("title") or project.get("name"))
    if title and title in lookup:
        return lookup[title]
    for local_path in normalize_local_paths(project.get("local_paths") or project.get("localPaths")):
        if local_path in lookup:
            return lookup[local_path]
    return None


def _stable_external_id(project: dict[str, Any], matched: dict[str, Any] | None) -> str:
    raw_id = None
    for candidate_source in (matched, project):
        if not candidate_source:
            continue
        for key in ("id", "uuid", "externalId"):
            candidate = str(candidate_source.get(key) or "").strip()
            if candidate and candidate not in ("null", "undefined"):
                raw_id = candidate
                break
        if raw_id:
            break
    if raw_id:
        prefix = "multica" if matched else "local"
        return f"{prefix}:{raw_id}"
    title = str(project.get("title") or "").strip()
    local_paths = normalize_local_paths(project.get("local_paths"))
    digest = hashlib.sha256((title + "\0" + "\0".join(local_paths)).encode("utf-8")).hexdigest()
    return f"project:{digest}"


def _thread_records(value: Any) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    if isinstance(value, dict):
        for key in ("threads", "items", "data"):
            records.extend(_thread_records(value.get(key)))
        if value.get("id") or value.get("title") or value.get("status"):
            records.append(value)
    elif isinstance(value, list):
        for item in value:
            records.extend(_thread_records(item))
    return records


def read_t3_threads(
    *,
    threads_dir: str | None = None,
    state_json: str | None = None,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    now = now or datetime.now(timezone.utc)
    recent_cutoff = now - timedelta(days=7)
    records: list[dict[str, Any]] = []

    if state_json:
        path = Path(state_json)
        if path.is_file():
            try:
                records.extend(_thread_records(read_json(path, [])))
            except OSError:
                pass
    if threads_dir:
        directory = Path(threads_dir)
        if directory.is_dir():
            for path in sorted(directory.rglob("*.json")):
                try:
                    if path.stat().st_mtime >= recent_cutoff.timestamp():
                        records.extend(_thread_records(read_json(path, [])))
                except OSError:
                    continue

    active_records: list[dict[str, Any]] = []
    settled_terms = {"done", "completed", "settled", "cancelled", "canceled", "archived", "idle"}
    for record in records:
        status = str(record.get("status") or record.get("state") or "").casefold()
        if status in settled_terms:
            continue
        updated = _safe_datetime(record.get("updatedAt") or record.get("updated_at") or record.get("lastActivity"))
        if updated and updated < recent_cutoff:
            continue
        if not status and not updated:
            continue
        active_records.append(record)
    return active_records


def _thread_hint(record: dict[str, Any]) -> tuple[str | None, list[str], bool]:
    title = str(record.get("title") or record.get("name") or record.get("summary") or "").casefold()
    local_paths = normalize_local_paths(
        record.get("localPaths") or record.get("local_paths") or record.get("projectPaths") or record.get("path")
    )
    urgent = str(record.get("urgent") or record.get("priority") or "").casefold() in ("true", "urgent", "high", "critical")
    return title, local_paths, urgent


def _thread_boost(project: dict[str, Any], threads: list[dict[str, Any]]) -> tuple[int, bool, bool]:
    title = normalize_title(project.get("title"))
    local_paths = set(normalize_local_paths(project.get("local_paths")))
    boost = 0
    urgent = False
    matched = False
    for thread in threads:
        thread_title, thread_paths, thread_urgent = _thread_hint(thread)
        path_match = any(path in local_paths for path in thread_paths)
        title_match = bool(title and thread_title and title in thread_title)
        if path_match or title_match:
            matched = True
            boost += 20
            if thread_urgent:
                boost += 15
                urgent = True
    return min(35, boost), urgent, matched


def build_payload(board: Any, list_response: Any, threads: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    threads = threads or []
    now = datetime.now(timezone.utc)
    fallback_activity = (now - timedelta(days=30)).isoformat()
    lookup = _project_lookup(project_list(list_response))
    radar_projects: list[dict[str, Any]] = []
    focus_candidates: list[dict[str, Any]] = []

    for project in board_project_list(board):
        title = str(project.get("title") or project.get("name") or "").strip()
        if not title:
            continue
        matched = _match_project(project, lookup)
        local_paths = [str(path) for path in (project.get("local_paths") or project.get("localPaths") or []) if str(path).strip()]
        category, heartbeat = classify_project(title)
        status = map_status(str(project.get("status") or "active"))
        by_status = project.get("by_status") or project.get("byStatus") or {}
        backlog = int(by_status.get("backlog") or 0)
        todo = int(by_status.get("todo") or 0)
        in_progress = int(by_status.get("in_progress") or by_status.get("inProgress") or 0)
        blocked = int(by_status.get("blocked") or 0)
        in_review = int(by_status.get("in_review") or by_status.get("inReview") or 0)
        open_count = backlog + todo + in_progress + in_review

        local_activity = latest_repo_activity_iso(local_paths)
        updated_at = matched.get("updated_at") or matched.get("updatedAt") if matched else None
        updated_at = project.get("updated_at") or project.get("updatedAt") or updated_at
        last_activity = local_activity or (str(updated_at) if updated_at else None)
        last_activity = last_activity or fallback_activity
        last_activity_dt = _safe_datetime(last_activity)
        if last_activity_dt is None:
            last_activity_dt = now - timedelta(days=30)
            last_activity = last_activity_dt.isoformat()
        days_idle = max(0, int((now - last_activity_dt).total_seconds() // 86400))

        summary_parts: list[str] = []
        if in_review:
            summary_parts.append(f"{in_review} 项待验收")
        if in_progress or todo:
            summary_parts.append(f"{in_progress + todo} 项进行中")
        if backlog:
            summary_parts.append(f"{backlog} 项待办")
        if blocked:
            summary_parts.append(f"{blocked} 项待拍板")
        summary = " · ".join(summary_parts) if summary_parts else "暂无积压事项"

        next_action = ""
        if in_review:
            next_action = f"验收并收口「{title}」待审核事项"
        elif in_progress or todo:
            next_action = f"推进「{title}」当前进行中的任务"
        elif backlog and status == "active":
            next_action = f"启动「{title}」15 分钟最小一步"

        external_id = _stable_external_id(project, matched)
        radar_projects.append(
            {
                "externalId": external_id,
                "title": title,
                "category": category,
                "status": status,
                "heartbeatDays": heartbeat,
                "lastActivityAt": last_activity,
                "summary": summary,
                "nextAction": next_action,
                "sourceUrl": str(
                    project.get("sourceUrl")
                    or project.get("source_url")
                    or (matched.get("sourceUrl") if matched else "")
                    or ""
                ),
            }
        )

        if status == "active" and open_count > 0:
            thread_boost, thread_urgent, thread_matched = _thread_boost(project, threads)
            is_urgent = (
                category == "ops"
                or in_review > 0
                or (days_idle >= heartbeat and open_count > 0)
                or thread_urgent
            )
            score = 50
            if category == "ops":
                score += 22
            if in_review:
                score += 18
            if in_progress + todo:
                score += 12
            if days_idle >= heartbeat:
                score += min(15, days_idle * 2)
            score += thread_boost
            base_reward = 80 if category == "ops" else 60
            starter_bonus = 15 if is_urgent else 0
            reason = (
                f"已静置 {days_idle} 天，先推 15 分钟最小一步"
                if days_idle >= heartbeat
                else summary
            )
            if thread_matched:
                reason = f"近期有活跃会话关联；{reason}"
            focus_candidates.append(
                {
                    "externalId": f"focus:{external_id}",
                    "projectExternalId": external_id,
                    "projectTitle": title,
                    "title": next_action or f"Advance {title}",
                    "priorityScore": min(100, score),
                    "isUrgent": is_urgent,
                    "dueAt": None,
                    "baseRewardAmount": base_reward,
                    "starterBonusAmount": starter_bonus,
                    "rewardShards": 1 if base_reward >= 80 else 0,
                    "bucketId": "tech" if category in ("ops", "dev") else "general",
                    "source": SYNC_SOURCE,
                    "reason": reason,
                }
            )

    focus_candidates.sort(key=lambda item: (-item["priorityScore"], item["title"]))
    return {
        "projects": radar_projects,
        "focusTasks": focus_candidates[:3],
        "replaceFocusTasks": True,
        "syncSource": SYNC_SOURCE,
    }


def push_sync(base_url: str, api_key: str, payload: dict[str, Any]) -> dict[str, Any]:
    response = request_json(
        "POST",
        base_url.rstrip("/") + "/api/verifier/sync-projects",
        payload,
        api_key=api_key,
    )
    return response if isinstance(response, dict) else {}


def _record_sync_result(success: bool, path: Path) -> None:
    state = read_json(path, {})
    failures = int(state.get("consecutiveFailures", 0)) if isinstance(state, dict) else 0
    failures = 0 if success else failures + 1
    write_json_atomic(
        path,
        {
            "consecutiveFailures": failures,
            "lastSuccessAt": datetime.now(timezone.utc).isoformat() if success else state.get("lastSuccessAt"),
            "lastFailureAt": None if success else datetime.now(timezone.utc).isoformat(),
        },
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--outbox-path", default=os.environ.get("OUTBOX_PATH", str(DEFAULT_OUTBOX_PATH)))
    args = parser.parse_args()
    load_env_file(ROOT / ".local" / "sync.env")
    base_url = os.environ.get("LIFE_QUEST_URL", "").strip()
    api_key = os.environ.get("VERIFIER_API_KEY", "").strip()
    sync_script = os.environ.get("MULTICA_SYNC_SCRIPT", "").strip()
    outbox_path = Path(os.environ.get("OUTBOX_PATH", args.outbox_path))
    sync_state_path = ROOT / ".local" / "sync_state.json"

    if not base_url or not api_key:
        print("LIFE_QUEST_URL and VERIFIER_API_KEY are required", file=sys.stderr)
        return 2
    if not sync_script or not Path(sync_script).is_file():
        print("MULTICA_SYNC_SCRIPT not configured or missing", file=sys.stderr)
        return 2

    pending_outbox = read_outbox(outbox_path)
    pending_events = list(pending_outbox.get("events", []))
    if pending_outbox.get("syncPayload") or pending_events:
        try:
            flush_result = flush_outbox(base_url, api_key, outbox_path)
            remaining = read_outbox(outbox_path)
            pending_events = list(remaining.get("events", []))
            if remaining.get("syncPayload"):
                pending_events.extend(flush_result.get("pendingEvents", []))
                save_outbox(remaining.get("syncPayload"), pending_events, outbox_path)
                pending_events = list(read_outbox(outbox_path).get("events", []))
        except Exception:
            pending_outbox = read_outbox(outbox_path)
            pending_events = list(pending_outbox.get("events", []))

    try:
        list_response = run_sync_command(sync_script, "list-projects")
        board = run_sync_command(sync_script, "board-summary")
        threads = read_t3_threads(
            threads_dir=os.environ.get("T3_THREADS_DIR"),
            state_json=os.environ.get("T3_STATE_JSON"),
        )
        payload = build_payload(board, list_response, threads)
    except Exception as error:
        _record_sync_result(False, sync_state_path)
        print(f"failed to build sync payload: {error}", file=sys.stderr)
        return 1

    try:
        result = push_sync(base_url, api_key, payload)
    except Exception as error:
        _record_sync_result(False, sync_state_path)
        if is_transient_error(error):
            save_outbox(payload, pending_events, outbox_path)
            print(
                json.dumps(
                    {
                        "ok": False,
                        "queued": True,
                        "reason": "transient network error",
                        "pendingEvents": len(pending_events) + 1,
                    },
                    ensure_ascii=False,
                )
            )
            return 1
        print(f"sync failed: {error}", file=sys.stderr)
        return 1

    _record_sync_result(True, sync_state_path)
    if pending_events:
        save_outbox(None, pending_events, outbox_path)
    else:
        outbox_path.unlink(missing_ok=True)
    print(
        json.dumps(
            {
                "ok": True,
                "syncedProjects": result.get("syncedProjects"),
                "syncedFocusTasks": result.get("syncedFocusTasks"),
                "flushedPendingEvents": len(pending_events),
                "at": datetime.now(timezone.utc).isoformat(),
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
