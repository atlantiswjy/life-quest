#!/usr/bin/env python3
"""Unattended verifier helper with optional vision and quiet notifications."""

from __future__ import annotations

import argparse
import base64
import hashlib
import ipaddress
import json
import math
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import unquote, unquote_plus, urlsplit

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
MAX_EVIDENCE_PHOTO_BYTES = 6 * 1024 * 1024
ALLOWED_EVIDENCE_CONTENT_TYPES = ("image/jpeg", "image/png", "image/webp")
ALLOWED_EVIDENCE_TYPES = ("git", "screenshot", "url")
BLOCKED_HOST_SUFFIXES = (".localhost", ".local", ".internal", ".lan", ".home.arpa")
SENSITIVE_URL_PARAM_RE = re.compile(
    r"(?:^|[_-])(access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|secret|password|passwd|pwd|auth|authorization|jwt|session|session[_-]?id|sid|sig|signature|credential|credentials|private[_-]?key|client[_-]?secret|x-amz-security-token|x-amz-signature|x-goog-signature|key)$",
    re.IGNORECASE,
)
UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
ISSUE_REF_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]*-\d+$")
REFEREE_SYSTEM_PROMPT = (
    "你是一名严格、审慎、反作弊的独立核验裁判。你只能依据提供的客观证据判断任务是否真的完成，绝不轻信用户自述。\n"
    "核验规则：\n"
    "1. 只有满足以下任一客观证据条件才可返回 approve："
    "(a) 最近 72 小时的真实 Git 提交内容与任务目标或项目相符（evidence_type=\"git\"）；"
    "(b) 附带真实截图清晰显示任务已完成（evidence_type=\"screenshot\"）；"
    "(c) 提供了可验证的具体公开外部链接且与任务目标一致（evidence_type=\"url\"）。\n"
    "2. 仅凭用户文字自述绝对不能放行！如果没有任何 Git 提交、没有截图、也没有公开链接，必须返回 reject，"
    "并礼貌、具体地告诉用户需要补充什么截图或公开链接。\n"
    "3. 证据与任务无关、模糊、疑似伪造、或所选 evidence_type 与实际提供的证据不符时，返回 reject 或 hold。\n"
    "4. reason 使用简短中文（不超过 80 字），verdict 只能是 approve/reject/hold 之一，confidence 为 0 到 1 的数字。\n"
    "只输出纯 JSON 对象，不要输出任何解释或 Markdown：\n"
    '{"verdict": "approve" | "reject" | "hold", "confidence": number (0..1), '
    '"evidence_type": "git" | "screenshot" | "url", "reason": "简短中文结论（<=80字）"}'
)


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
    fence_match = re.fullmatch(r"```(?:json)?\s*([\s\S]*?)\s*```", text)
    if fence_match:
        text = fence_match.group(1).strip()
    return json.loads(text)


def _has_sensitive_url_params(raw_pairs: str) -> bool:
    if not raw_pairs:
        return False
    cleaned = raw_pairs.lstrip("?#")
    candidates = [cleaned]
    decoded = unquote(cleaned)
    if decoded != cleaned:
        candidates.append(decoded)
    for candidate in candidates:
        for part in re.split(r"[?&;]", candidate):
            if not part:
                continue
            raw_key = part.split("=", 1)[0] if "=" in part else part
            key = unquote_plus(raw_key).strip()
            if key and SENSITIVE_URL_PARAM_RE.search(key):
                return True
    return False


def _sanitize_public_http_url(raw: Any) -> str:
    text = str(raw or "").strip()
    if not text:
        return ""
    try:
        parsed = urlsplit(text)
    except ValueError:
        return ""
    if parsed.scheme.lower() not in ("http", "https"):
        return ""
    if parsed.username is not None or parsed.password is not None:
        return ""
    if parsed.query and _has_sensitive_url_params(parsed.query):
        return ""
    if parsed.fragment and "=" in parsed.fragment and _has_sensitive_url_params(parsed.fragment):
        return ""
    host = (parsed.hostname or "").strip().rstrip(".").lower()
    if not host or host == "localhost" or any(host.endswith(suffix) for suffix in BLOCKED_HOST_SUFFIXES):
        return ""
    try:
        ip = ipaddress.ip_address(host)
        if not ip.is_global:
            return ""
    except ValueError:
        pass
    return text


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


def _weight_reject_reason(
    *,
    is_readable: bool,
    is_real_photo: bool,
    is_numeric_weight: bool,
    vision_weight: Any,
    submitted_weight: float,
) -> str:
    if not is_readable:
        return "体重照片无法清晰读取，请重新拍摄清晰的体重秤读数照片"
    if not is_real_photo:
        return "照片不是真实体重秤照片，请上传真实体重秤照片"
    if not is_numeric_weight:
        return "未能识别有效的体重读数，请重新拍摄清晰的体重秤照片"
    return (
        f"照片读数 {float(vision_weight):g}kg 与提交值 {submitted_weight:g}kg "
        "相差超过 0.3kg，请核对后重新提交"
    )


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
        expected_created_at = str(_log_value(log, "createdAt", "created_at", default="") or "").strip()
        try:
            image_bytes, content_type = request_bytes(
                base_url.rstrip("/") + f"/api/verifier/weight-logs/{log_id}/photo",
                api_key=api_key,
                timeout=30,
                max_bytes=MAX_EVIDENCE_PHOTO_BYTES,
                allowed_content_types=ALLOWED_EVIDENCE_CONTENT_TYPES,
            )
            if not image_bytes:
                raise ValueError("empty weight photo response")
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
                approve_body: dict[str, Any] = {
                    "verifiedWeightKg": float(vision_weight),
                    "verifiedBy": "auto-vision",
                }
                if expected_created_at:
                    approve_body["expectedCreatedAt"] = expected_created_at
                request_json(
                    "POST",
                    base_url.rstrip("/") + f"/api/verifier/weight-logs/{log_id}/approve",
                    approve_body,
                    api_key=api_key,
                )
                result["action"] = "approved"
                result["verifiedWeightKg"] = float(vision_weight)
            else:
                reason = _weight_reject_reason(
                    is_readable=is_readable,
                    is_real_photo=is_real_photo,
                    is_numeric_weight=is_numeric_weight,
                    vision_weight=vision_weight,
                    submitted_weight=submitted_weight,
                )
                reject_body: dict[str, Any] = {
                    "reason": reason,
                    "verifiedBy": "auto-vision",
                }
                if expected_created_at:
                    reject_body["expectedCreatedAt"] = expected_created_at
                request_json(
                    "POST",
                    base_url.rstrip("/") + f"/api/verifier/weight-logs/{log_id}/reject",
                    reject_body,
                    api_key=api_key,
                )
                result["action"] = "rejected"
                result["reason"] = reason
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


def _parse_json_output(output: str) -> Any:
    text = output.strip()
    if not text:
        raise json.JSONDecodeError("empty output", text, 0)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        candidates: list[str] = []
        for opener, closer in (("[", "]"), ("{", "}")):
            start = text.find(opener)
            end = text.rfind(closer)
            if start >= 0 and end > start:
                candidates.append(text[start : end + 1])
        candidates.sort(key=len, reverse=True)
        for snippet in candidates:
            try:
                return json.loads(snippet)
            except json.JSONDecodeError:
                continue
        raise


def _run_sync_command(script: str, args: list[str]) -> Any:
    process = subprocess.run(
        [sys.executable, "-X", "utf8", script, *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        **no_window_kwargs(),
    )
    if process.returncode != 0:
        message = (process.stderr or process.stdout or "").strip()
        raise RuntimeError(message or f"sync command failed: {' '.join(args)}")
    return _parse_json_output(process.stdout)


def load_multica_issues() -> list[dict[str, Any]]:
    sync_script = os.environ.get("MULTICA_SYNC_SCRIPT", "").strip()
    if not sync_script or not Path(sync_script).is_file():
        return []
    try:
        response = _run_sync_command(sync_script, ["list-issues"])
    except (OSError, subprocess.SubprocessError, RuntimeError, json.JSONDecodeError):
        return []
    if isinstance(response, list):
        raw = response
    elif isinstance(response, dict):
        raw = response.get("issues", response.get("data", []))
    else:
        raw = []
    return [item for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []


def close_multica_issue(sync_script: str, ref: str, reason: str) -> bool:
    if not sync_script or not ref:
        return False
    try:
        if not Path(sync_script).is_file():
            return False
        process = subprocess.run(
            [
                sys.executable,
                "-X",
                "utf8",
                sync_script,
                "close-issue",
                "--ref",
                ref,
                "--status",
                "done",
                "--comment",
                f"人生赏金自动核验通过：{reason}",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            **no_window_kwargs(),
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return process.returncode == 0


def _issue_lookup_keys(item: dict[str, Any]) -> list[str]:
    keys: list[str] = []
    external_id = str(item.get("externalId") or item.get("external_id") or "").strip()
    if external_id.startswith("focus:issue:"):
        suffix = external_id[len("focus:issue:") :].strip()
        if suffix:
            keys.append(suffix)
    spec = item.get("spec") if isinstance(item.get("spec"), dict) else {}
    source_ref = str(
        spec.get("sourceRef") or item.get("sourceRef") or item.get("source_ref") or ""
    ).strip()
    if source_ref:
        keys.append(source_ref)
    return keys


def _close_issue_ref(item: dict[str, Any]) -> str:
    external_id = str(item.get("externalId") or item.get("external_id") or "").strip()
    if external_id.startswith("focus:issue:"):
        suffix = external_id[len("focus:issue:") :].strip()
        if UUID_RE.match(suffix):
            return suffix
    spec = item.get("spec") if isinstance(item.get("spec"), dict) else {}
    source_ref = str(
        spec.get("sourceRef") or item.get("sourceRef") or item.get("source_ref") or ""
    ).strip()
    if source_ref and ISSUE_REF_RE.match(source_ref):
        return source_ref
    return ""


def verify_multica_done(
    base_url: str,
    api_key: str,
    focus_items: list[dict[str, Any]],
    issues: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    by_id: dict[str, dict[str, Any]] = {}
    by_identifier: dict[str, dict[str, Any]] = {}
    for issue in issues:
        issue_id = str(issue.get("id") or "").strip()
        if issue_id:
            by_id[issue_id.lower()] = issue
        identifier = str(issue.get("identifier") or "").strip()
        if identifier:
            by_identifier[identifier.casefold()] = issue

    results: list[dict[str, Any]] = []
    remaining: list[dict[str, Any]] = []
    for item in focus_items:
        item_id = str(item.get("id") or "")
        if not item_id:
            continue
        matched: dict[str, Any] | None = None
        for key in _issue_lookup_keys(item):
            matched = by_id.get(key.lower()) or by_identifier.get(key.casefold())
            if matched:
                break
        status = str(matched.get("status") or "").strip().casefold() if matched else ""
        if matched is None or status != "done":
            remaining.append(item)
            continue
        expected_submitted_at = str(item.get("submittedAt") or item.get("submitted_at") or "").strip()
        try:
            multica_approve: dict[str, Any] = {
                "evidenceType": "multica",
                "evidenceSummary": "Multica 看板对应事项已结案完成",
                "verifiedBy": "auto-multica-v4",
            }
            if expected_submitted_at:
                multica_approve["expectedSubmittedAt"] = expected_submitted_at
            request_json(
                "POST",
                base_url.rstrip("/") + f"/api/verifier/focus-tasks/{item_id}/approve",
                multica_approve,
                api_key=api_key,
            )
            results.append(
                {
                    "id": item_id,
                    "type": "focus-tasks",
                    "action": "approved",
                    "evidenceType": "multica",
                    "verifiedBy": "auto-multica-v4",
                }
            )
        except Exception as error:
            results.append(
                {
                    "id": item_id,
                    "type": "focus-tasks",
                    "action": "left_pending",
                    "error": str(error),
                }
            )
    return results, remaining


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


def _is_doc_path(path: str) -> bool:
    lowered = path.strip().lower()
    if not lowered:
        return True
    base = lowered.replace("\\", "/").rsplit("/", 1)[-1]
    return lowered.endswith((".md", ".txt", ".rst")) or "readme" in base


def _git_evidence(path: str) -> tuple[bool, str, str]:
    try:
        process = subprocess.run(
            ["git", "-C", path, "log", "--since=72 hours ago", "--stat", "-n", "10"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
            **no_window_kwargs(),
        )
    except (OSError, subprocess.SubprocessError):
        return False, "", ""
    output = (process.stdout or "").strip()
    if process.returncode != 0 or not output:
        return False, "", ""

    blocks: list[list[str]] = []
    current: list[str] = []
    for line in output.splitlines():
        if line.startswith("commit "):
            if current:
                blocks.append(current)
            current = [line]
        elif current:
            current.append(line)
    if current:
        blocks.append(current)

    kept: list[str] = []
    for block in blocks:
        has_non_doc = False
        for line in block:
            if "|" not in line:
                continue
            file_part = line.split("|", 1)[0].strip()
            if file_part and not _is_doc_path(file_part):
                has_non_doc = True
                break
        if has_non_doc:
            kept.append("\n".join(block).rstrip())
    if not kept:
        return False, "", ""

    full_text = "\n".join(kept)
    digest = hashlib.sha256(full_text.encode("utf-8")).hexdigest()
    summary = full_text if len(full_text) <= 2000 else full_text[:1997].rstrip() + "..."
    return True, summary, digest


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
                expected_submitted_at = str(item.get("submittedAt") or item.get("submitted_at") or "").strip()
                git_approve: dict[str, Any] = {
                    "evidenceType": "git",
                    "evidenceSummary": f"Real code changes in the last 24 hours: {summary}",
                    "evidenceHash": digest,
                    "verifiedBy": "auto-git-v3",
                }
                if expected_submitted_at:
                    git_approve["expectedSubmittedAt"] = expected_submitted_at
                try:
                    request_json(
                        "POST",
                        base_url.rstrip("/") + f"/api/verifier/{item_type}/{item_id}/approve",
                        git_approve,
                        api_key=api_key,
                    )
                    result["action"] = "approved"
                except Exception as error:
                    result["action"] = "left_pending"
                    result["error"] = str(error)
            break
        results.append(result)
    return results


def _llm_config() -> tuple[str, str, str]:
    llm_url = os.environ.get("VERIFIER_LLM_URL", "").strip()
    llm_key = os.environ.get("VERIFIER_LLM_API_KEY", "").strip()
    llm_model = os.environ.get("VERIFIER_LLM_MODEL", "").strip()
    if llm_url or llm_key or llm_model:
        return llm_url, llm_key, llm_model
    return (
        os.environ.get("VISION_API_URL", "").strip(),
        os.environ.get("VISION_API_KEY", "").strip(),
        os.environ.get("VISION_MODEL", "").strip(),
    )


def fetch_evidence_photo(
    base_url: str,
    api_key: str,
    item_type: str,
    item_id: str,
) -> tuple[bytes, str] | None:
    try:
        image_bytes, content_type = request_bytes(
            base_url.rstrip("/") + f"/api/verifier/{item_type}/{item_id}/photo",
            api_key=api_key,
            timeout=30,
            max_bytes=MAX_EVIDENCE_PHOTO_BYTES,
            allowed_content_types=ALLOWED_EVIDENCE_CONTENT_TYPES,
        )
    except Exception:
        return None
    if not image_bytes:
        return None
    return image_bytes, content_type


def _build_referee_user_text(
    item: dict[str, Any],
    *,
    recent_git_commits: str,
    has_photo: bool,
) -> str:
    spec = item.get("spec") if isinstance(item.get("spec"), dict) else {}
    title = str(item.get("title") or "").strip()
    project_title = str(
        item.get("projectTitle") or item.get("project_title") or ""
    ).strip()
    done_criteria = str(
        spec.get("doneCriteria") or spec.get("done_criteria") or ""
    ).strip()
    raw_steps = spec.get("steps")
    if isinstance(raw_steps, list):
        steps_text = "；".join(str(step).strip() for step in raw_steps if str(step).strip())
    elif isinstance(raw_steps, str):
        steps_text = raw_steps.strip()
    else:
        steps_text = ""
    submission_note = str(
        item.get("submissionNote") or item.get("submission_note") or ""
    ).strip()
    evidence_url = _sanitize_public_http_url(
        item.get("evidenceUrl") or item.get("evidence_url") or ""
    )
    lines = [
        f"任务标题：{title or '未提供'}",
        f"所属项目：{project_title or '未提供'}",
        f"验收标准：{done_criteria or '未提供'}",
        f"执行步骤：{steps_text or '未提供'}",
        f"提交说明：{submission_note or '（空）'}",
        f"证据链接：{evidence_url or '（空）'}",
        f"最近72小时Git提交：{recent_git_commits or '无近72小时代码提交'}",
        f"是否附带截图：{'是' if has_photo else '否'}",
    ]
    return "\n".join(lines)


def _parse_adjudication(response: Any) -> dict[str, Any]:
    if not isinstance(response, dict):
        raise ValueError("adjudicator returned non-object response")
    choices = response.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        raise ValueError("adjudicator response missing choices")
    message = choices[0].get("message")
    content = message.get("content") if isinstance(message, dict) else None
    if not isinstance(content, str) or not content.strip():
        raise ValueError("adjudicator response missing content")
    result = _json_content(content)
    if not isinstance(result, dict):
        raise ValueError("adjudicator returned non-object JSON")
    verdict = result.get("verdict")
    confidence = result.get("confidence")
    reason = result.get("reason")
    if not isinstance(verdict, str) or verdict.strip().lower() not in ("approve", "reject", "hold"):
        raise ValueError("adjudicator verdict must be approve, reject, or hold")
    if isinstance(confidence, bool) or not isinstance(confidence, (int, float)):
        raise ValueError("adjudicator confidence must be a number")
    confidence_val = float(confidence)
    if not math.isfinite(confidence_val) or not (0.0 <= confidence_val <= 1.0):
        raise ValueError("adjudicator confidence must be in [0, 1]")
    if not isinstance(reason, str) or not reason.strip():
        raise ValueError("adjudicator reason must be a non-empty string")
    if verdict.strip().lower() == "approve":
        ev_type = result.get("evidence_type")
        if not isinstance(ev_type, str) or ev_type.strip().lower() not in ALLOWED_EVIDENCE_TYPES:
            raise ValueError("adjudicator approve verdict requires a valid evidence_type")
    return result


def adjudicate_with_llm(
    *,
    llm_url: str,
    llm_api_key: str,
    llm_model: str,
    item: dict[str, Any],
    recent_git_commits: str,
    photo: tuple[bytes, str] | None,
) -> dict[str, Any]:
    user_text = _build_referee_user_text(
        item,
        recent_git_commits=recent_git_commits,
        has_photo=photo is not None,
    )
    user_content: list[dict[str, Any]] = [{"type": "text", "text": user_text}]
    if photo is not None:
        image_bytes, content_type = photo
        data_url = (
            f"data:{content_type};base64,"
            f"{base64.b64encode(image_bytes).decode('ascii')}"
        )
        user_content.append({"type": "image_url", "image_url": {"url": data_url}})
    payload = {
        "model": llm_model,
        "messages": [
            {"role": "system", "content": REFEREE_SYSTEM_PROMPT},
            {"role": "user", "content": user_content},
        ],
        "temperature": 0,
        "response_format": {"type": "json_object"},
    }
    response = request_json(
        "POST",
        _vision_endpoint(llm_url),
        payload,
        api_key=llm_api_key or None,
        timeout=60,
    )
    return _parse_adjudication(response)


def verify_ai_items(
    base_url: str,
    api_key: str,
    items: list[dict[str, Any]],
    *,
    item_type: str,
    projects: list[dict[str, Any]],
    llm_url: str,
    llm_api_key: str,
    llm_model: str,
    sync_script: str,
) -> list[dict[str, Any]]:
    base = base_url.rstrip("/")
    results: list[dict[str, Any]] = []
    for item in items:
        item_id = str(item.get("id") or "")
        if not item_id:
            continue
        result: dict[str, Any] = {
            "id": item_id,
            "type": item_type,
            "action": "left_pending",
        }

        has_git = False
        git_summary = ""
        git_digest = ""
        for local_path in _linked_local_paths(item, projects):
            found, summary, digest = _git_evidence(local_path)
            if found:
                has_git = True
                git_summary = summary
                git_digest = digest
                break
        recent_git_commits = git_summary if has_git else "无近72小时代码提交"

        photo: tuple[bytes, str] | None = None
        if item.get("hasEvidencePhoto") is True:
            photo = fetch_evidence_photo(base_url, api_key, item_type, item_id)
        has_photo = photo is not None

        evidence_url = _sanitize_public_http_url(
            item.get("evidenceUrl") or item.get("evidence_url") or ""
        )
        expected_submitted_at = str(item.get("submittedAt") or item.get("submitted_at") or "").strip()

        available_evidence_types: set[str] = set()
        if has_git:
            available_evidence_types.add("git")
        if has_photo:
            available_evidence_types.add("screenshot")
        if evidence_url:
            available_evidence_types.add("url")

        try:
            adjudication = adjudicate_with_llm(
                llm_url=llm_url,
                llm_api_key=llm_api_key,
                llm_model=llm_model,
                item=item,
                recent_git_commits=recent_git_commits,
                photo=photo,
            )
        except Exception as error:
            result["error"] = str(error)
            results.append(result)
            continue

        verdict = str(adjudication.get("verdict") or "").strip().lower()
        confidence = float(adjudication["confidence"])
        reason = str(adjudication.get("reason") or "").strip()
        result["verdict"] = verdict
        result["confidence"] = confidence
        result["reason"] = reason

        if verdict == "approve" and confidence >= 0.8:
            if not available_evidence_types:
                guard_reason = "缺少可核验的提交记录、截图或公开链接，请补充截图或链接后再提交"
                result["reason"] = guard_reason
                result["guardBlocked"] = True
                reject_payload: dict[str, Any] = {
                    "reason": guard_reason,
                    "verifiedBy": "auto-ai-v4",
                }
                if expected_submitted_at:
                    reject_payload["expectedSubmittedAt"] = expected_submitted_at
                try:
                    request_json(
                        "POST",
                        base + f"/api/verifier/{item_type}/{item_id}/reject",
                        reject_payload,
                        api_key=api_key,
                    )
                    result["action"] = "rejected"
                except Exception as error:
                    result["action"] = "left_pending"
                    result["error"] = str(error)
                results.append(result)
                continue

            evidence_type = str(adjudication.get("evidence_type") or "").strip().lower()
            if evidence_type not in available_evidence_types:
                result["action"] = "left_pending"
                result["guardBlocked"] = True
                result["error"] = f"claimed evidence_type '{evidence_type}' not present"
                results.append(result)
                continue

            approve_payload: dict[str, Any] = {
                "evidenceType": evidence_type,
                "evidenceSummary": (reason or "AI 裁判核验通过")[:2000],
                "verifiedBy": "auto-ai-v4",
            }
            if expected_submitted_at:
                approve_payload["expectedSubmittedAt"] = expected_submitted_at
            if has_git and git_digest:
                approve_payload["evidenceHash"] = git_digest
            try:
                request_json(
                    "POST",
                    base + f"/api/verifier/{item_type}/{item_id}/approve",
                    approve_payload,
                    api_key=api_key,
                )
            except Exception as error:
                result["action"] = "left_pending"
                result["error"] = str(error)
                results.append(result)
                continue

            result["action"] = "approved"
            result["evidenceType"] = evidence_type
            if item_type == "focus-tasks" and sync_script:
                ref = _close_issue_ref(item)
                if ref:
                    try:
                        result["closedMulticaIssue"] = close_multica_issue(
                            sync_script, ref, reason
                        )
                    except Exception:
                        result["closedMulticaIssue"] = False
        elif verdict == "reject" and confidence >= 0.75:
            reject_reason = reason[:300]
            result["reason"] = reject_reason
            reject_payload = {
                "reason": reject_reason,
                "verifiedBy": "auto-ai-v4",
            }
            if expected_submitted_at:
                reject_payload["expectedSubmittedAt"] = expected_submitted_at
            try:
                request_json(
                    "POST",
                    base + f"/api/verifier/{item_type}/{item_id}/reject",
                    reject_payload,
                    api_key=api_key,
                )
                result["action"] = "rejected"
            except Exception as error:
                result["action"] = "left_pending"
                result["error"] = str(error)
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


def _pending_items(pending: dict[str, Any], key: str) -> list[dict[str, Any]]:
    raw = pending.get(key)
    if not isinstance(raw, list):
        return []
    return [item for item in raw if isinstance(item, dict)]


def run_once(base_url: str, api_key: str, *, auto_approve_git: bool) -> dict[str, Any]:
    pending = fetch_pending(base_url, api_key)
    logs = _pending_items(pending, "pendingWeightLogs")
    focus_items = _pending_items(pending, "pendingFocusTasks")
    milestone_items = _pending_items(pending, "pendingMilestones")
    notify_state_path = ROOT / ".local" / "notify_state.json"

    if not logs and not focus_items and not milestone_items:
        notifications = quiet_notifications(pending, notify_state_path)
        return {
            "ok": True,
            "weightLogs": [],
            "focusTasks": [],
            "milestones": [],
            "notifications": notifications,
            "at": datetime.now(timezone.utc).isoformat(),
        }

    weight_results: list[dict[str, Any]] = []
    vision_url = os.environ.get("VISION_API_URL", "").strip()
    vision_api_key = os.environ.get("VISION_API_KEY", "").strip()
    vision_model = os.environ.get("VISION_MODEL", "").strip()
    if logs and vision_url and vision_api_key and vision_model:
        weight_results = verify_weight_logs(
            base_url,
            api_key,
            logs,
            vision_url=vision_url,
            vision_api_key=vision_api_key,
            vision_model=vision_model,
        )

    focus_results: list[dict[str, Any]] = []
    milestone_results: list[dict[str, Any]] = []
    remaining_focus = focus_items
    remaining_milestones = milestone_items

    if focus_items:
        issues = load_multica_issues()
        multica_results, remaining_focus = verify_multica_done(
            base_url,
            api_key,
            focus_items,
            issues,
        )
        focus_results.extend(multica_results)

    if remaining_focus or remaining_milestones:
        project_records = _project_records() + _sync_project_records()
        llm_url, llm_api_key, llm_model = _llm_config()
        sync_script = os.environ.get("MULTICA_SYNC_SCRIPT", "").strip()
        if auto_approve_git and llm_url and llm_model:
            if remaining_focus:
                focus_results.extend(
                    verify_ai_items(
                        base_url,
                        api_key,
                        remaining_focus,
                        item_type="focus-tasks",
                        projects=project_records,
                        llm_url=llm_url,
                        llm_api_key=llm_api_key,
                        llm_model=llm_model,
                        sync_script=sync_script,
                    )
                )
            if remaining_milestones:
                milestone_results.extend(
                    verify_ai_items(
                        base_url,
                        api_key,
                        remaining_milestones,
                        item_type="milestones",
                        projects=project_records,
                        llm_url=llm_url,
                        llm_api_key=llm_api_key,
                        llm_model=llm_model,
                        sync_script=sync_script,
                    )
                )
        else:
            if remaining_focus:
                focus_results.extend(
                    verify_code_items(
                        base_url,
                        api_key,
                        remaining_focus,
                        item_type="focus-tasks",
                        auto_approve=auto_approve_git,
                        projects=project_records,
                    )
                )
            if remaining_milestones:
                milestone_results.extend(
                    verify_code_items(
                        base_url,
                        api_key,
                        remaining_milestones,
                        item_type="milestones",
                        auto_approve=auto_approve_git,
                        projects=project_records,
                    )
                )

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
    auto_approve = args.auto_approve_git or os.environ.get(
        "AUTO_APPROVE_CODE", ""
    ).strip().lower() in ("1", "true", "yes")
    while True:
        try:
            result = run_once(base_url, api_key, auto_approve_git=auto_approve)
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
