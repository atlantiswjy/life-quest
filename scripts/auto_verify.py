#!/usr/bin/env python3
"""Unattended verifier helper with optional vision and quiet notifications."""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from common import (
    ROOT,
    load_env_file,
    no_window_kwargs,
    read_json,
    request_bytes,
    request_json,
    write_json_atomic,
)


DEFAULT_REWARD_LIMIT = 80


def fetch_pending(base_url: str, api_key: str) -> dict[str, Any]:
    response = request_json(
        "GET",
        base_url.rstrip("/") + "/api/verifier/pending",
        api_key=api_key,
    )
    return response if isinstance(response, dict) else {}


def _vision_endpoint(url: str) -> str:
    normalized = url.rstrip("/")
    if normalized.endswith("/chat/completions"):
        return normalized
    return normalized + "/chat/completions"


def _json_content(value: str) -> Any:
    text = value.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        end = text.rfind("}")
        if start >= 0 and end > start:
            return json.loads(text[start : end + 1])
        raise


def classify_weight_photo(
    *,
    vision_url: str,
    vision_api_key: str,
    vision_model: str,
    image_bytes: bytes,
    image_content_type: str,
) -> dict[str, Any]:
    data_url = f"data:{image_content_type};base64,{base64.b64encode(image_bytes).decode('ascii')}"
    payload = {
        "model": vision_model,
        "messages": [
            {
                "role": "system",
                "content": 'Return only JSON: {"readable": bool, "weight_kg": number|null, "is_real_scale_photo": bool, "reason": string}',
            },
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "Read the weight from this photo. Return only the requested JSON."},
                    {"type": "image_url", "image_url": {"url": data_url}},
                ],
            },
        ],
        "temperature": 0,
        "response_format": {"type": "json_object"},
    }
    response = request_json(
        "POST",
        _vision_endpoint(vision_url),
        payload,
        api_key=vision_api_key,
        timeout=45,
    )
    content = response.get("choices", [{}])[0].get("message", {}).get("content", "")
    result = _json_content(content)
    if not isinstance(result, dict):
        raise ValueError("vision model returned non-object JSON")
    return result


def _log_value(log: dict[str, Any], *keys: str, default: Any = None) -> Any:
    for key in keys:
        if key in log and log[key] is not None:
            return log[key]
    return default


def verify_weight_logs(
    base_url: str,
    api_key: str,
    logs: list[dict[str, Any]],
    *,
    vision_url: str,
    vision_api_key: str,
    vision_model: str,
) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    for log in logs:
        log_id = str(log.get("id") or "")
        if not log_id:
            continue
        result: dict[str, Any] = {"id": log_id, "action": "left_pending"}
        try:
            image_bytes, content_type = request_bytes(
                base_url.rstrip("/") + f"/api/verifier/weight-logs/{log_id}/photo",
                api_key=api_key,
                timeout=30,
            )
            vision = classify_weight_photo(
                vision_url=vision_url,
                vision_api_key=vision_api_key,
                vision_model=vision_model,
                image_bytes=image_bytes,
                image_content_type=content_type,
            )
            submitted_weight = float(_log_value(log, "weightKg", "weight_kg", "weight", default=0))
            vision_weight = vision.get("weight_kg")
            is_readable = vision.get("readable") is True
            is_real_photo = vision.get("is_real_scale_photo") is True
            is_numeric_weight = (
                type(vision_weight) in (int, float)
                and not isinstance(vision_weight, bool)
                and 25.0 <= float(vision_weight) <= 300.0
            )
            result["readable"] = is_readable
            result["realScalePhoto"] = is_real_photo
            if (
                is_readable
                and is_real_photo
                and is_numeric_weight
                and abs(float(vision_weight) - submitted_weight) <= 0.3
            ):
                request_json(
                    "POST",
                    base_url.rstrip("/") + f"/api/verifier/weight-logs/{log_id}/approve",
                    {
                        "verifiedWeightKg": float(vision_weight),
                        "verifiedBy": "auto-vision",
                    },
                    api_key=api_key,
                )
                result["action"] = "approved"
                result["verifiedWeightKg"] = float(vision_weight)
            elif vision.get("reason"):
                result["reason"] = str(vision.get("reason"))
        except Exception as error:
            result["action"] = "left_pending"
            result["error"] = str(error)
        results.append(result)
    return results


def _project_records() -> list[dict[str, Any]]:
    projects_json = os.environ.get("PROJECTS_JSON", "").strip()
    if projects_json:
        value = read_json(Path(projects_json), [])
        if isinstance(value, dict):
            value = value.get("projects", value.get("data", []))
        return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []
    return []


def _sync_project_records() -> list[dict[str, Any]]:
    sync_script = os.environ.get("MULTICA_SYNC_SCRIPT", "").strip()
    if not sync_script or not Path(sync_script).is_file():
        return []
    try:
        process = subprocess.run(
            [sys.executable, "-X", "utf8", sync_script, "list-projects"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            **no_window_kwargs(),
        )
        if process.returncode != 0:
            return []
        value = json.loads(process.stdout.strip())
        if isinstance(value, list):
            raw = value
        elif isinstance(value, dict):
            raw = value.get("projects", value.get("data", []))
        else:
            raw = []
        return [item for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
        return []


def _linked_local_paths(item: dict[str, Any], projects: list[dict[str, Any]]) -> list[str]:
    direct = item.get("localPaths") or item.get("local_paths")
    if isinstance(direct, str):
        return [direct]
    if isinstance(direct, list):
        direct_paths = [str(path) for path in direct if str(path).strip()]
        if direct_paths:
            return direct_paths
    external_id = str(item.get("projectExternalId") or item.get("project_external_id") or "").strip()
    title = str(item.get("projectTitle") or item.get("project_title") or "").strip().casefold()
    for project in projects:
        candidate_id = str(project.get("externalId") or project.get("id") or "").strip()
        candidate_title = str(project.get("title") or project.get("name") or "").strip().casefold()
        if (external_id and external_id == candidate_id) or (title and title == candidate_title):
            raw_paths = project.get("localPaths") or project.get("local_paths") or []
            if isinstance(raw_paths, str):
                raw_paths = [raw_paths]
            return [str(path) for path in raw_paths if str(path).strip()] if isinstance(raw_paths, list) else []
    return []


def _has_real_git_changes(path: str, item: dict[str, Any]) -> tuple[bool, str, str]:
    try:
        process = subprocess.run(
            ["git", "-C", path, "log", "--since=24 hours ago", "--stat", "--name-only"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=15,
            **no_window_kwargs(),
        )
    except (OSError, subprocess.SubprocessError):
        return False, "", ""
    output = process.stdout.strip()
    if process.returncode != 0 or not output:
        return False, "", ""

    submission_note = str(item.get("submissionNote") or item.get("submission_note") or "").strip()
    evidence_url = str(item.get("evidenceUrl") or item.get("evidence_url") or "").strip()
    evidence_text = f"{submission_note} {evidence_url}".lower()

    # Reject pure docs/README-only commits and require task-specific reference (commit sha or changed file path)
    code_files: list[str] = []
    commit_shas: list[str] = []
    for line in output.splitlines():
        stripped = line.strip()
        if stripped.startswith("commit "):
            sha = stripped.split()[1]
            commit_shas.append(sha.lower())
        elif "|" in stripped:
            file_part = stripped.split("|", 1)[0].strip()
            lower_file = file_part.lower()
            if file_part and not lower_file.endswith((".md", ".txt", ".rst")) and "readme" not in lower_file:
                code_files.append(file_part)

    if not code_files:
        return False, "", ""

    matched_task = False
    for sha in commit_shas:
        if len(sha) >= 7 and sha[:7] in evidence_text:
            matched_task = True
            break
    if not matched_task:
        for file_path in code_files:
            base = Path(file_path).name.lower()
            if len(base) >= 4 and (file_path.lower() in evidence_text or base in evidence_text):
                matched_task = True
                break
    if not matched_task:
        return False, "", ""

    digest = hashlib.sha256(output.encode("utf-8")).hexdigest()
    summary = output.splitlines()[0][:300] if output else ""
    return True, summary, digest


def _reward_amount(item: dict[str, Any]) -> int | None:
    for key in ("baseRewardAmount", "base_reward_amount", "rewardAmount", "reward_amount", "amount"):
        if key in item and item[key] is not None:
            try:
                return int(item[key])
            except (TypeError, ValueError):
                continue
    return None


def verify_code_items(
    base_url: str,
    api_key: str,
    items: list[dict[str, Any]],
    *,
    item_type: str,
    auto_approve: bool,
    projects: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    projects = projects if projects is not None else _project_records() + _sync_project_records()
    results: list[dict[str, Any]] = []
    for item in items:
        item_id = str(item.get("id") or "")
        if not item_id:
            continue
        result: dict[str, Any] = {"id": item_id, "type": item_type, "action": "logged_evidence"}
        for local_path in _linked_local_paths(item, projects):
            has_changes, summary, digest = _has_real_git_changes(local_path, item)
            if not has_changes:
                continue
            result["evidence"] = {
                "localPath": local_path,
                "gitSummary": summary,
                "evidenceHash": digest,
            }
            reward = _reward_amount(item)
            low_risk = reward is None or reward <= DEFAULT_REWARD_LIMIT
            if auto_approve and low_risk:
                try:
                    request_json(
                        "POST",
                        base_url.rstrip("/") + f"/api/verifier/{item_type}/{item_id}/approve",
                        {
                            "evidenceType": "git",
                            "evidenceSummary": f"Real code changes in the last 24 hours: {summary}",
                            "evidenceHash": digest,
                            "verifiedBy": "auto-git-v3",
                        },
                        api_key=api_key,
                    )
                    result["action"] = "approved"
                except Exception as error:
                    result["action"] = "left_pending"
                    result["error"] = str(error)
            break
        results.append(result)
    return results


def send_feishu_message(settings: dict[str, Any], message: str) -> bool:
    webhook = str(settings.get("webhook") or settings.get("webhook_url") or "").strip()
    if webhook:
        request_json(
            "POST",
            webhook,
            {"msg_type": "text", "content": {"text": message}},
            timeout=15,
        )
        return True
    api_base = str(settings.get("api_base") or settings.get("apiBase") or "").strip().rstrip("/")
    app_id = str(settings.get("app_id") or settings.get("appId") or "").strip()
    app_secret = str(settings.get("app_secret") or settings.get("appSecret") or "").strip()
    chat_id = str(settings.get("chat_id") or settings.get("chatId") or settings.get("open_id") or "").strip()
    if not (api_base and app_id and app_secret and chat_id):
        return False
    token_response = request_json(
        "POST",
        api_base + "/auth/v3/tenant_access_token/internal",
        {"app_id": app_id, "app_secret": app_secret},
        timeout=15,
    )
    token = token_response.get("tenant_access_token")
    if not token:
        return
    receive_id_type = str(settings.get("receive_id_type") or "chat_id")
    request_json(
        "POST",
        api_base + f"/im/v1/messages?receive_id_type={receive_id_type}",
        {
            "receive_id": chat_id,
            "msg_type": "text",
            "content": json.dumps({"text": message}, ensure_ascii=False),
        },
        api_key=token,
        timeout=15,
    )
    return True


def notify_once(key: str, message: str, state_path: Path) -> bool:
    state = read_json(state_path, {})
    if not isinstance(state, dict):
        state = {}
    sent = state.get("sent")
    if isinstance(sent, dict) and key in sent:
        return False
    settings_path = Path(os.environ.get("FEISHU_SETTINGS_PATH", ""))
    settings = read_json(settings_path, {})
    if not isinstance(settings, dict):
        return False
    try:
        sent_message = send_feishu_message(settings, message)
    except Exception:
        return False
    if not sent_message:
        return False
    sent = sent if isinstance(sent, dict) else {}
    sent[key] = datetime.now(timezone.utc).isoformat()
    state["sent"] = sent
    write_json_atomic(state_path, state)
    return True


def _wishes(value: dict[str, Any]) -> list[dict[str, Any]]:
    for key in ("wishes", "pendingWishes", "maturedWishes"):
        raw = value.get(key)
        if isinstance(raw, list):
            return [item for item in raw if isinstance(item, dict)]
    return []


def _matured_affordable_wishes(pending: dict[str, Any], now: datetime) -> list[dict[str, Any]]:
    matches: list[dict[str, Any]] = []
    balances: dict[str, int] = {}
    raw_buckets = pending.get("buckets")
    if isinstance(raw_buckets, list):
        for bucket in raw_buckets:
            if isinstance(bucket, dict) and bucket.get("id") and bucket.get("balance") is not None:
                try:
                    balances[str(bucket["id"])] = int(bucket["balance"])
                except (TypeError, ValueError):
                    continue
    for wish in _wishes(pending):
        cooling_until = wish.get("coolingUntil") or wish.get("cooling_until")
        try:
            cooling_time = datetime.fromisoformat(str(cooling_until).replace("Z", "+00:00"))
        except (TypeError, ValueError):
            continue
        if cooling_time > now or cooling_time < now.replace(microsecond=0) - timedelta(hours=24):
            continue
        affordable = wish.get("affordable") is True
        if not affordable and wish.get("bucketId") in balances:
            try:
                affordable = float(wish.get("price") or 0) <= balances[str(wish["bucketId"])]
            except (TypeError, ValueError):
                affordable = False
        if affordable:
            matches.append(wish)
    return matches


def quiet_notifications(pending: dict[str, Any], state_path: Path) -> list[str]:
    if not os.environ.get("FEISHU_SETTINGS_PATH", "").strip():
        return []
    sent_messages: list[str] = []
    now = datetime.now(timezone.utc)
    matured = _matured_affordable_wishes(pending, now)
    if matured:
        titles = [str(wish.get("title") or wish.get("productUrl") or "a wish") for wish in matured[:3]]
        message = "Life Quest: matured affordable wish: " + ", ".join(titles)
        if notify_once(f"wish:{now.date().isoformat()}", message, state_path):
            sent_messages.append(message)

    harvest_state = read_json(ROOT / ".local" / "harvest_state.json", {})
    if isinstance(harvest_state, dict) and int(harvest_state.get("newRevenue") or 0) > 0:
        message = f"Life Quest: passive revenue harvested: {harvest_state.get('newRevenue')} CNY"
        run_key = str(harvest_state.get("lastRunAt") or "latest")
        if notify_once(f"revenue:{run_key}", message, state_path):
            sent_messages.append(message)

    sync_state = read_json(ROOT / ".local" / "sync_state.json", {})
    if isinstance(sync_state, dict) and int(sync_state.get("consecutiveFailures") or 0) > 2:
        message = "Life Quest: sync has failed more than twice consecutively"
        if notify_once("sync-failure:current", message, state_path):
            sent_messages.append(message)
    return sent_messages


def run_once(base_url: str, api_key: str, *, auto_approve_git: bool) -> dict[str, Any]:
    pending = fetch_pending(base_url, api_key)
    weight_results: list[dict[str, Any]] = []
    vision_url = os.environ.get("VISION_API_URL", "").strip()
    vision_api_key = os.environ.get("VISION_API_KEY", "").strip()
    vision_model = os.environ.get("VISION_MODEL", "").strip()
    if vision_url and vision_api_key and vision_model:
        logs = [item for item in pending.get("pendingWeightLogs", []) if isinstance(item, dict)]
        weight_results = verify_weight_logs(
            base_url,
            api_key,
            logs,
            vision_url=vision_url,
            vision_api_key=vision_api_key,
            vision_model=vision_model,
        )

    focus_items = [item for item in pending.get("pendingFocusTasks", []) if isinstance(item, dict)]
    milestone_items = [item for item in pending.get("pendingMilestones", []) if isinstance(item, dict)]
    project_records = _project_records() + _sync_project_records()
    focus_results = verify_code_items(
        base_url,
        api_key,
        focus_items,
        item_type="focus-tasks",
        auto_approve=auto_approve_git,
        projects=project_records,
    )
    milestone_results = verify_code_items(
        base_url,
        api_key,
        milestone_items,
        item_type="milestones",
        auto_approve=auto_approve_git,
        projects=project_records,
    )
    notify_state_path = ROOT / ".local" / "notify_state.json"
    notifications = quiet_notifications(pending, notify_state_path)
    return {
        "ok": True,
        "weightLogs": weight_results,
        "focusTasks": focus_results,
        "milestones": milestone_results,
        "notifications": notifications,
        "at": datetime.now(timezone.utc).isoformat(),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--auto-approve-git", action="store_true")
    parser.add_argument("--interval", type=float, default=0, help="polling interval in seconds; 0 runs once")
    args = parser.parse_args()
    load_env_file(ROOT / ".local" / "sync.env")
    base_url = os.environ.get("LIFE_QUEST_URL", "").strip()
    api_key = os.environ.get("VERIFIER_API_KEY", "").strip()
    if not base_url or not api_key:
        print("LIFE_QUEST_URL and VERIFIER_API_KEY are required", file=sys.stderr)
        return 2
    if args.interval < 0:
        print("--interval must be non-negative", file=sys.stderr)
        return 2
    while True:
        try:
            result = run_once(base_url, api_key, auto_approve_git=args.auto_approve_git)
            print(json.dumps(result, ensure_ascii=False, indent=2))
        except Exception as error:
            print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False), file=sys.stderr)
            if not args.interval:
                return 1
        if not args.interval:
            return 0
        time.sleep(args.interval)


if __name__ == "__main__":
    raise SystemExit(main())
