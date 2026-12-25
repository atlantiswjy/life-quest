#!/usr/bin/env python3
"""Silent read-only workspace and project radar sync for Life Quest v4."""

from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import os
import re
import subprocess
import sys
import urllib.error
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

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


SYNC_SOURCE = "silent-sync-v4"
DEFAULT_HEARTBEAT_DAYS = 30

READINESS_SCORES = {"actionable": 60, "waiting": 0}
PRIORITY_SCORES = {"urgent": 30, "high": 20, "medium": 10, "low": 0}

SECTION_HEADING_RE = re.compile(r"^\s{0,3}#{1,6}\s*(.+?)\s*#*\s*$")
BOLD_HEADING_RE = re.compile(r"^\s*(?:\*\*|__)(.+?)(?:\*\*|__)\s*[:：]?\s*$")
LIST_ITEM_RE = re.compile(
    r"^\s*(?:[-*+•·]|[（(]\d+[）)]|\d+[.)、]|第\s*\d+\s*步\s*[:：、.]?)\s*(.+?)\s*$"
)

UNINFORMATIVE_TERMS = (
    "无",
    "暂无",
    "没有",
    "待补充",
    "待完善",
    "待定",
    "待明确",
    "无描述",
    "暂无描述",
    "略",
    "同上",
    "todo",
    "tbd",
    "n/a",
    "none",
)
UNINFORMATIVE_PREFIXES = ("待补充", "待完善", "待定", "待明确", "暂无", "没有", "无描述", "暂无描述")
VAGUE_TITLE_PHRASES = (
    "待定",
    "待补充",
    "待明确",
    "待处理",
    "未定",
    "未命名",
    "新任务",
    "新事项",
    "项目进展",
    "处理一下",
    "看一下",
    "跟进一下",
    "优化一下",
    "搞一下",
    "弄一下",
    "todo",
    "tbd",
)
BARE_GENERIC_TITLES = {"处理", "修复", "优化", "更新", "检查", "跟进", "整理", "看看", "等待", "取得"}
ACTION_HINTS = (
    "修复",
    "实现",
    "填写",
    "填入",
    "核对",
    "恢复",
    "确认",
    "选择",
    "补填",
    "双击",
    "重启",
    "实名认证",
    "配置",
    "安装",
    "更新",
    "整理",
    "检查",
    "联系",
    "购买",
    "提交",
    "上传",
    "下载",
    "部署",
    "测试",
    "验证",
    "开通",
    "申请",
    "完成",
    "处理",
    "准备",
    "查看",
    "阅读",
    "发送",
    "支付",
    "注册",
    "绑定",
    "设置",
    "登录",
    "取得",
    "等待",
    "授权",
    "比较",
    "对比",
    "导出",
    "导入",
    "清理",
    "备份",
    "升级",
    "写",
    "update",
    "fill",
    "check",
    "restart",
    "verify",
    "confirm",
    "select",
    "install",
    "configure",
    "fix",
    "complete",
    "send",
    "upload",
    "download",
    "review",
    "submit",
    "contact",
    "buy",
    "pay",
    "register",
    "bind",
    "login",
    "authorize",
)
EXTERNAL_WAIT_PATTERNS = (
    re.compile(r"取得[^。！？\n]{0,24}(?:授权|许可|批准|审批|认证|资质|材料|凭证|有权使用|实拍底片|实拍视频|扫描网格)"),
    re.compile(r"提供[^。！？\n]{0,24}(?:有权使用|实拍底片|实拍视频|授权网格)"),
    re.compile(r"等待[^。！？\n]{0,24}提供"),
    re.compile(r"等待对方"),
    re.compile(r"等待第三方"),
    re.compile(r"外部依赖"),
    re.compile(r"第三方[^。！？\n]{0,24}(?:交付|提供|回复|确认|审核|审批|发货|授权)"),
    re.compile(r"待(?:对方|第三方|供应商|客户|外部)[^。！？\n]{0,24}(?:提供|交付|回复|确认|审批|审核|授权|发货|反馈)"),
    re.compile(r"等待[^。！？\n]{0,24}(?:交付|授权|审批|审核|发货|回复|材料|文件|资料|结果|密钥|账号|权限|付款|打款)"),
    re.compile(r"(?:材料|文件|授权|物料|设备|密钥|权限)[^。！？\n]{0,12}(?:未到位|未提供|未取得|未交付)"),
)


def run_sync_command(script: str, command: str, *args: str) -> Any:
    process = subprocess.run(
        [sys.executable, "-X", "utf8", script, command, *args],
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


def issue_list(response: Any) -> list[dict[str, Any]]:
    if isinstance(response, list):
        raw = response
    elif isinstance(response, dict):
        raw = response.get("issues", response.get("data", []))
    else:
        raw = []
    return [item for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []


def load_open_issues_status(sync_script: str) -> tuple[list[dict[str, Any]], bool]:
    try:
        return issue_list(run_sync_command(sync_script, "list-issues", "--open-only")), True
    except (OSError, subprocess.SubprocessError, RuntimeError):
        return [], False


def load_open_issues(sync_script: str) -> list[dict[str, Any]]:
    issues, _available = load_open_issues_status(sync_script)
    return issues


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


def _clean_inline(value: Any) -> str:
    text = str(value or "")
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"[*_`~]+", "", text)
    text = re.sub(
        r"^\s*(?:[-+•·]|[（(]\d+[）)]|\d+[.)、]|第\s*\d+\s*步\s*[:：、.]?)\s*(?:\[[ xX]\]\s*)?",
        "",
        text,
    )
    text = re.sub(r"^\s*\[[ xX]\]\s*", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text.strip(" \t\r\n-—:：;；。")


def _compact_text(value: Any) -> str:
    return re.sub(r"[\s\W_]+", "", str(value or "").casefold(), flags=re.UNICODE)


def _is_uninformative_compact(compact: str) -> bool:
    if not compact:
        return True
    if compact in UNINFORMATIVE_TERMS:
        return True
    return any(
        compact.startswith(prefix) and len(compact) <= len(prefix) + 6
        for prefix in UNINFORMATIVE_PREFIXES
    )


def _is_uninformative_text(value: Any) -> bool:
    cleaned = _clean_inline(value)
    compact = _compact_text(cleaned)
    return _is_uninformative_compact(compact)


def _is_uninformative_description(description: Any) -> bool:
    raw = str(description or "").replace("\r\n", "\n").replace("\r", "\n")
    meaningful_lines: list[str] = []
    for line in raw.split("\n"):
        if SECTION_HEADING_RE.match(line):
            continue
        bold_match = BOLD_HEADING_RE.match(line)
        if bold_match:
            continue
        cleaned = _clean_inline(line)
        if cleaned:
            meaningful_lines.append(cleaned)
    if not meaningful_lines:
        return True
    compact = _compact_text("".join(meaningful_lines))
    return _is_uninformative_compact(compact)


def _section_kind(heading: str) -> str:
    normalized = heading.casefold()
    if any(
        keyword in normalized
        for keyword in ("验收标准", "验收条件", "完成标准", "完成条件", "definition of done", "acceptance criteria", "验收")
    ):
        return "done"
    if any(
        keyword in normalized
        for keyword in ("下一步", "后续步骤", "执行步骤", "操作步骤", "行动步骤", "待办", "步骤", "需要本人", "next step", "next steps", "todo")
    ):
        return "next"
    if any(
        keyword in normalized
        for keyword in ("上次进展", "已完成", "历史进展", "本次完成", "背景", "现状", "previous progress", "completed")
    ):
        return "history"
    return ""


def _description_sections(description: str) -> list[tuple[str, list[str]]]:
    sections: list[tuple[str, list[str]]] = []
    heading = ""
    lines: list[str] = []
    for raw_line in description.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        heading_match = SECTION_HEADING_RE.match(raw_line)
        bold_match = BOLD_HEADING_RE.match(raw_line) if not heading_match else None
        if heading_match or (bold_match and _section_kind(_clean_inline(bold_match.group(1)))):
            if heading or any(line.strip() for line in lines):
                sections.append((heading, lines))
            heading = _clean_inline((heading_match or bold_match).group(1))
            lines = []
        else:
            lines.append(raw_line)
    if heading or any(line.strip() for line in lines):
        sections.append((heading, lines))
    return sections


def _section_lines(lines: list[str]) -> list[str]:
    cleaned_lines: list[str] = []
    for raw_line in lines:
        if SECTION_HEADING_RE.match(raw_line):
            continue
        bold_match = BOLD_HEADING_RE.match(raw_line)
        if bold_match and _section_kind(_clean_inline(bold_match.group(1))):
            continue
        cleaned = _clean_inline(raw_line)
        if cleaned and not _is_uninformative_text(cleaned):
            cleaned_lines.append(cleaned)
    return cleaned_lines


def _dedupe_items(items: list[str], limit: int = 3) -> list[str]:
    result: list[str] = []
    seen: set[str] = set()
    for item in items:
        cleaned = _clean_inline(item)
        if not cleaned or _is_uninformative_text(cleaned):
            continue
        key = normalize_title(cleaned)
        if key in seen:
            continue
        seen.add(key)
        result.append(cleaned[:180].rstrip())
        if len(result) >= limit:
            break
    return result


def _list_items(lines: list[str]) -> list[str]:
    items: list[str] = []
    for raw_line in lines:
        if SECTION_HEADING_RE.match(raw_line):
            continue
        bold_match = BOLD_HEADING_RE.match(raw_line)
        if bold_match and _section_kind(_clean_inline(bold_match.group(1))):
            continue
        match = LIST_ITEM_RE.match(raw_line)
        if match:
            cleaned = _clean_inline(match.group(1))
            if cleaned and not _is_uninformative_text(cleaned):
                items.append(cleaned)
    return items


def _has_action_hint(value: str) -> bool:
    lower = value.casefold()
    return any(hint in lower for hint in ACTION_HINTS)


def _sentences(lines: list[str]) -> list[str]:
    sentences: list[str] = []
    for raw_line in lines:
        if SECTION_HEADING_RE.match(raw_line) or LIST_ITEM_RE.match(raw_line):
            continue
        bold_match = BOLD_HEADING_RE.match(raw_line)
        if bold_match and _section_kind(_clean_inline(bold_match.group(1))):
            continue
        for part in re.split(r"[。！？!?；;]", raw_line):
            cleaned = _clean_inline(part)
            if cleaned and not _is_uninformative_text(cleaned):
                sentences.append(cleaned)
    return sentences


def _is_past_progress_line(text: str) -> bool:
    stripped = _clean_inline(text)
    return bool(
        re.match(
            r"^(?:已完成|已找到|已核实|已通过|已上线|已修复|已同步|本次完成|背景\s*[:：]|现状\s*[:：]|说明\s*[:：]|原因\s*[:：])",
            stripped,
        )
    )


def _extract_steps(description: str, title: str) -> list[str]:
    sections = _description_sections(description)
    next_lines: list[str] = []
    done_lines: list[str] = []
    non_done_lines: list[str] = []
    for heading, lines in sections:
        kind = _section_kind(heading)
        if kind == "history":
            continue
        cleaned_lines = _section_lines(lines)
        if kind == "next":
            next_lines.extend(cleaned_lines)
        elif kind == "done":
            done_lines.extend(cleaned_lines)
        else:
            non_done_lines.extend(lines)

    steps = _dedupe_items([line for line in next_lines if not _is_past_progress_line(line)], limit=3)
    if not steps:
        for item in _list_items(non_done_lines):
            if _is_past_progress_line(item):
                continue
            if normalize_title(item) not in {normalize_title(step) for step in steps}:
                steps.append(item)
            if len(steps) >= 3:
                break
    if not steps:
        sentence_candidates = [s for s in _sentences(non_done_lines) if not _is_past_progress_line(s)]
        actionable_sentences = [sentence for sentence in sentence_candidates if _has_action_hint(sentence)]
        for sentence in actionable_sentences + sentence_candidates:
            if normalize_title(sentence) not in {normalize_title(step) for step in steps}:
                steps.append(sentence)
            if len(steps) >= 3:
                break
    if not steps:
        steps = _dedupe_items([line for line in done_lines if not _is_past_progress_line(line)], limit=3)
    steps = _dedupe_items(steps, limit=3)
    if steps:
        return steps
    return _dedupe_items([title], limit=1)


def _extract_done_criteria(description: str, title: str) -> str:
    sections = _description_sections(description)
    done_parts: list[str] = []
    for heading, lines in sections:
        if _section_kind(heading) == "done":
            done_parts.extend(_section_lines(lines))
    if not done_parts:
        for raw_line in description.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
            match = re.match(r"^\s*(?:验收标准|验收条件|完成标准|完成条件)\s*[:：]\s*(.+)$", raw_line)
            if match:
                cleaned = _clean_inline(match.group(1))
                if cleaned and not _is_uninformative_text(cleaned):
                    done_parts.append(cleaned)
    if done_parts:
        return "；".join(_dedupe_items(done_parts, limit=5))[:500].rstrip()

    sentences = _sentences(description.replace("\r\n", "\n").replace("\r", "\n").split("\n"))
    for sentence in sentences:
        if normalize_title(sentence) != normalize_title(title):
            return f"完成「{title}」：{sentence}"[:500].rstrip()
    return f"完成「{title}」并确认结果生效"[:500].rstrip()


def _external_block_reason(title: str, description: str) -> str:
    text = f"{title}\n{description}"
    for pattern in EXTERNAL_WAIT_PATTERNS:
        match = pattern.search(text)
        if not match:
            continue
        line_start = text.rfind("\n", 0, match.start()) + 1
        line_end = text.find("\n", match.end())
        if line_end < 0:
            line_end = len(text)
        line = text[line_start:line_end]
        fragment = match.group(0)
        for part in re.split(r"[。！？!?；;]", line):
            if fragment in part:
                cleaned = _clean_inline(part)
                if cleaned:
                    return cleaned[:240].rstrip()
        cleaned = _clean_inline(line) or _clean_inline(fragment)
        if cleaned:
            return cleaned[:240].rstrip()
    return ""


def _is_vague_issue(title: str, description: str) -> bool:
    if not _is_uninformative_description(description):
        return False
    clean_title = _clean_inline(title)
    lower = clean_title.casefold()
    if not clean_title:
        return True
    if any(phrase in lower for phrase in VAGUE_TITLE_PHRASES):
        return True
    if clean_title in BARE_GENERIC_TITLES:
        return True
    if len(clean_title) <= 3 and not _has_action_hint(clean_title):
        return True
    return False


def _issue_readiness(title: str, description: str) -> tuple[str, str]:
    blocked_reason = _external_block_reason(title, description)
    if blocked_reason:
        return "waiting", blocked_reason
    if _is_vague_issue(title, description):
        return "needs_clarification", ""
    return "actionable", ""


def _issue_priority(issue: dict[str, Any]) -> str:
    raw = str(issue.get("priority") or "medium").strip().casefold()
    return raw if raw in PRIORITY_SCORES else "medium"


def _recency_bonus(issue: dict[str, Any], now: datetime) -> int:
    updated_at = _safe_datetime(issue.get("updated_at") or issue.get("updatedAt"))
    if updated_at is None:
        return 0
    age_days = max(0, int((now - updated_at).total_seconds() // 86400))
    if age_days <= 1:
        return 2
    if age_days <= 7:
        return 1
    return 0


def _issue_updated_timestamp(issue: dict[str, Any]) -> float:
    updated_at = _safe_datetime(issue.get("updated_at") or issue.get("updatedAt"))
    return updated_at.timestamp() if updated_at else 0.0


def _http_url(value: Any) -> str:
    url = str(value or "").strip()
    if not url:
        return ""
    parsed = urlparse(url)
    if parsed.scheme.casefold() not in ("http", "https") or not parsed.netloc:
        return ""
    if parsed.username or parsed.password:
        return ""
    host = (parsed.hostname or "").strip().casefold()
    if not host or host == "localhost" or host.endswith((".localhost", ".local", ".internal", ".lan", ".home.arpa")):
        return ""
    try:
        ip_obj = ipaddress.ip_address(host)
        if not ip_obj.is_global:
            return ""
    except ValueError:
        pass
    return url


def _context_tag(category: str, title: str, description: str) -> str:
    text = f"{title}\n{description}".casefold()
    life_terms = (
        "生活",
        "家庭",
        "体重",
        "健康",
        "医院",
        "药",
        "买菜",
        "购物",
        "缴费",
        "水电",
        "燃气",
        "房租",
        "做饭",
        "运动",
        "睡眠",
        "家务",
        "账单",
        "银行",
        "保险",
        "快递",
        "理财",
        "预算",
    )
    if category == "life" or any(term in text for term in life_terms):
        return "life"
    if category in ("dev", "ops", "creative"):
        return "desk"
    return "any"


def _project_issue_list(
    project: dict[str, Any],
    matched: dict[str, Any] | None,
    issues: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    project_id = ""
    if matched:
        project_id = str(matched.get("id") or matched.get("project_id") or "").strip()
    if not project_id:
        project_id = str(project.get("id") or project.get("project_id") or "").strip()
    title = normalize_title(project.get("title") or project.get("name"))
    result: list[dict[str, Any]] = []
    for issue in issues:
        issue_project_id = str(issue.get("project_id") or "").strip()
        issue_project_title = normalize_title(issue.get("project_title"))
        if project_id and issue_project_id:
            if issue_project_id == project_id:
                result.append(issue)
            continue
        if title and issue_project_title and issue_project_title == title:
            result.append(issue)
    return result


def _build_focus_task(
    issue: dict[str, Any],
    *,
    project_title: str,
    project_external_id: str,
    category: str,
    thread_boost: int,
    thread_matched: bool,
    now: datetime,
) -> dict[str, Any] | None:
    issue_id = str(issue.get("id") or issue.get("identifier") or "").strip()
    identifier = str(issue.get("identifier") or "").strip()
    if not issue_id:
        return None
    raw_title = str(issue.get("title") or "").strip()
    clean_title = _clean_inline(raw_title) or identifier or issue_id
    description = str(issue.get("description") or "")
    readiness, blocked_reason = _issue_readiness(raw_title, description)
    if readiness == "needs_clarification":
        return None

    priority = _issue_priority(issue)
    def _cap(text: str, limit: int) -> str:
        cleaned = text.strip()
        if len(cleaned) <= limit:
            return cleaned
        return cleaned[: max(1, limit - 1)].rstrip() + "…"

    steps = [_cap(step, 96) for step in _extract_steps(description, clean_title) if step.strip()][:3]
    done_criteria = _cap(_extract_done_criteria(description, clean_title), 236)
    instruction = _cap(steps[0] if steps else clean_title, 136)
    source_url = _http_url(issue.get("url"))
    spec: dict[str, Any] = {
        "instruction": instruction,
        "steps": steps,
        "doneCriteria": done_criteria,
        "estimateMinutes": min(90, max(10, len(steps) * 10)),
        "proofHint": _cap(
            f"提交时附上 {identifier} 的结果说明或截图"
            if identifier
            else "提交时附上结果说明或截图",
            196,
        ),
        "contextTag": _context_tag(category, clean_title, description),
    }
    if identifier:
        spec["sourceRef"] = _cap(identifier, 196)
    if source_url:
        spec["sourceUrl"] = source_url
    if readiness == "waiting":
        spec["blockedReason"] = _cap(blocked_reason or clean_title, 490)

    priority_score = (
        READINESS_SCORES[readiness]
        + PRIORITY_SCORES[priority]
        + max(0, min(35, int(thread_boost))) // 5
        + _recency_bonus(issue, now)
    )
    is_urgent = readiness == "actionable" and priority == "urgent"
    base_reward = 80 if category == "ops" or priority == "urgent" else 60
    starter_bonus = 15 if is_urgent else 0
    due_at = _safe_datetime(issue.get("due_date"))
    if readiness == "waiting":
        reason = f"外部依赖待解除：{spec['blockedReason']}"
    else:
        reason = "当前可立即执行的人工事项"
    if thread_matched:
        reason = f"近期有活跃会话关联；{reason}"

    return {
        "externalId": f"focus:issue:{issue_id}",
        "projectExternalId": project_external_id,
        "projectTitle": project_title,
        "title": clean_title,
        "priorityScore": priority_score,
        "isUrgent": is_urgent,
        "dueAt": due_at.isoformat() if due_at else None,
        "baseRewardAmount": base_reward,
        "starterBonusAmount": starter_bonus,
        "rewardShards": 1 if base_reward >= 80 else 0,
        "bucketId": "tech" if category in ("ops", "dev") else "general",
        "source": SYNC_SOURCE,
        "reason": reason,
        "ownerType": "human",
        "readiness": readiness,
        "spec": spec,
    }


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


def build_payload(
    board: Any,
    list_response: Any,
    threads: list[dict[str, Any]] | None = None,
    issues: Any = None,
    *,
    issues_available: bool = True,
) -> dict[str, Any]:
    threads = threads or []
    now = datetime.now(timezone.utc)
    fallback_activity = (now - timedelta(days=30)).isoformat()
    lookup = _project_lookup(project_list(list_response))
    issue_items = issue_list(issues)
    radar_projects: list[dict[str, Any]] = []
    focus_entries: list[tuple[int, float, dict[str, Any]]] = []

    for project in board_project_list(board):
        title = str(project.get("title") or project.get("name") or "").strip()
        if not title:
            continue
        matched = _match_project(project, lookup)
        local_paths = [str(path) for path in (project.get("local_paths") or project.get("localPaths") or []) if str(path).strip()]
        category, heartbeat = classify_project(title)
        status = map_status(str(project.get("status") or "active"))

        local_activity = latest_repo_activity_iso(local_paths)
        updated_at = matched.get("updated_at") or matched.get("updatedAt") if matched else None
        updated_at = project.get("updated_at") or project.get("updatedAt") or updated_at
        last_activity = local_activity or (str(updated_at) if updated_at else None)
        last_activity = last_activity or fallback_activity
        last_activity_dt = _safe_datetime(last_activity)
        if last_activity_dt is None:
            last_activity_dt = now - timedelta(days=30)
            last_activity = last_activity_dt.isoformat()

        external_id = _stable_external_id(project, matched)
        thread_boost, _thread_urgent, thread_matched = _thread_boost(project, threads)
        project_issues = _project_issue_list(project, matched, issue_items)
        human_issues: list[dict[str, Any]] = []
        agent_issues: list[dict[str, Any]] = []
        other_issues: list[dict[str, Any]] = []
        for issue in project_issues:
            assignee_type = str(issue.get("assignee_type") or "").strip().casefold()
            if assignee_type == "member":
                human_issues.append(issue)
            elif assignee_type == "agent":
                agent_issues.append(issue)
            else:
                other_issues.append(issue)

        needs_clarification_count = 0
        concrete_entries: list[tuple[int, float, str]] = []
        clarification_entries: list[tuple[int, float, str]] = []
        agent_entries: list[tuple[int, float, str]] = []
        other_entries: list[tuple[int, float, str]] = []

        for issue in human_issues:
            raw_title = str(issue.get("title") or "").strip()
            clean_title = _clean_inline(raw_title) or str(issue.get("identifier") or issue.get("id") or "").strip()
            description = str(issue.get("description") or "")
            readiness, _blocked_reason = _issue_readiness(raw_title, description)
            priority = _issue_priority(issue)
            base_score = PRIORITY_SCORES[priority] + thread_boost // 5 + _recency_bonus(issue, now)
            if readiness == "needs_clarification":
                needs_clarification_count += 1
                clarification_entries.append((base_score, _issue_updated_timestamp(issue), clean_title))
                continue
            candidate = _build_focus_task(
                issue,
                project_title=title,
                project_external_id=external_id,
                category=category,
                thread_boost=thread_boost,
                thread_matched=thread_matched,
                now=now,
            )
            if candidate is None:
                continue
            focus_entries.append((candidate["priorityScore"], _issue_updated_timestamp(issue), candidate))
            concrete_entries.append(
                (candidate["priorityScore"], _issue_updated_timestamp(issue), candidate["title"])
            )

        for issue in agent_issues:
            clean_title = _clean_inline(issue.get("title")) or str(issue.get("identifier") or issue.get("id") or "").strip()
            if not clean_title:
                continue
            priority = _issue_priority(issue)
            score = PRIORITY_SCORES[priority] + thread_boost // 5 + _recency_bonus(issue, now)
            agent_entries.append((score, _issue_updated_timestamp(issue), clean_title))

        for issue in other_issues:
            clean_title = _clean_inline(issue.get("title")) or str(issue.get("identifier") or issue.get("id") or "").strip()
            if not clean_title:
                continue
            priority = _issue_priority(issue)
            score = PRIORITY_SCORES[priority] + thread_boost // 5 + _recency_bonus(issue, now)
            other_entries.append((score, _issue_updated_timestamp(issue), clean_title))

        top_title = ""
        for entries in (concrete_entries, clarification_entries, agent_entries, other_entries):
            if entries:
                top_title = max(entries, key=lambda entry: (entry[0], entry[1]))[2]
                break

        summary_parts: list[str] = []
        if human_issues:
            summary_parts.append(f"{len(human_issues)} 项人工待办")
        if agent_issues:
            summary_parts.append(f"{len(agent_issues)} 项 Agent 处理中")
        if needs_clarification_count:
            summary_parts.append(f"{needs_clarification_count} 项待澄清")
        summary = " · ".join(summary_parts) if summary_parts else "暂无开放事项"

        radar_projects.append(
            {
                "externalId": external_id,
                "title": title,
                "category": category,
                "status": status,
                "heartbeatDays": heartbeat,
                "lastActivityAt": last_activity,
                "summary": summary,
                "nextAction": top_title,
                "sourceUrl": _http_url(
                    project.get("sourceUrl")
                    or project.get("source_url")
                    or (matched.get("sourceUrl") if matched else "")
                    or ""
                ),
                "agentTaskCount": len(agent_issues),
                "humanTaskCount": len(human_issues),
                "needsClarificationCount": needs_clarification_count,
            }
        )

    focus_entries.sort(key=lambda entry: (-entry[0], -entry[1], entry[2]["title"].casefold()))
    return {
        "projects": radar_projects,
        "focusTasks": [entry[2] for entry in focus_entries[:6]],
        "replaceFocusTasks": bool(issues_available),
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


def _dismissal_reason(item: dict[str, Any]) -> str:
    reason = str(item.get("dismissReason") or item.get("dismiss_reason") or "").strip()
    return reason or "已弃用"


def _run_sync_board_mutation(sync_script: str, args: list[str]) -> bool:
    try:
        process = subprocess.run(
            [sys.executable, "-X", "utf8", sync_script, *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            **no_window_kwargs(),
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return process.returncode == 0


def sync_dismissals_to_board(base_url: str, api_key: str, sync_script: str) -> dict[str, int]:
    counts = {"closedIssues": 0, "pausedProjects": 0}
    try:
        response = request_json(
            "GET",
            base_url.rstrip("/") + "/api/verifier/dismissals",
            api_key=api_key,
        )
    except Exception:
        return counts

    if not isinstance(response, dict):
        return counts

    focus_tasks = response.get("focusTasks")
    radar_projects = response.get("radarProjects")
    focus_items = (
        [item for item in focus_tasks if isinstance(item, dict)]
        if isinstance(focus_tasks, list)
        else []
    )
    radar_items = (
        [item for item in radar_projects if isinstance(item, dict)]
        if isinstance(radar_projects, list)
        else []
    )

    acked_focus_ids: list[str] = []
    acked_project_ids: list[str] = []

    for task in focus_items:
        external_id = str(task.get("externalId") or "").strip()
        if external_id.startswith("focus:issue:"):
            ref = external_id[len("focus:issue:") :].strip()
        else:
            ref = str(task.get("sourceRef") or "").strip()
        if not ref:
            continue
        comment = f"在人生赏金中标记弃用：{_dismissal_reason(task)}"
        if not _run_sync_board_mutation(
            sync_script,
            ["close-issue", "--ref", ref, "--status", "cancelled", "--comment", comment],
        ):
            continue
        counts["closedIssues"] += 1
        task_id = str(task.get("id") or "").strip()
        if task_id and task_id not in acked_focus_ids:
            acked_focus_ids.append(task_id)

    for project in radar_items:
        external_id = str(project.get("externalId") or "").strip()
        if not external_id.startswith("multica:"):
            continue
        ref = external_id[len("multica:") :].strip()
        if not ref:
            continue
        if not _run_sync_board_mutation(
            sync_script,
            ["update-project-status", "--project", ref, "--status", "paused"],
        ):
            continue
        counts["pausedProjects"] += 1
        project_id = str(project.get("id") or "").strip()
        if project_id and project_id not in acked_project_ids:
            acked_project_ids.append(project_id)

    chunk_size = 500
    for start in range(0, max(len(acked_focus_ids), len(acked_project_ids)), chunk_size):
        focus_chunk = acked_focus_ids[start : start + chunk_size]
        project_chunk = acked_project_ids[start : start + chunk_size]
        if not focus_chunk and not project_chunk:
            continue
        try:
            request_json(
                "POST",
                base_url.rstrip("/") + "/api/verifier/dismissals/ack",
                {
                    "focusTaskIds": focus_chunk,
                    "radarProjectIds": project_chunk,
                },
                api_key=api_key,
            )
        except Exception as error:
            print(f"warning: failed to ack synced dismissals: {error}", file=sys.stderr)

    return counts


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
        dismissals = sync_dismissals_to_board(base_url, api_key, sync_script)
    except Exception:
        dismissals = {"closedIssues": 0, "pausedProjects": 0}

    try:
        list_response = run_sync_command(sync_script, "list-projects")
        board = run_sync_command(sync_script, "board-summary")
        issues, issues_available = load_open_issues_status(sync_script)
        threads = read_t3_threads(
            threads_dir=os.environ.get("T3_THREADS_DIR"),
            state_json=os.environ.get("T3_STATE_JSON"),
        )
        payload = build_payload(
            board,
            list_response,
            threads,
            issues,
            issues_available=issues_available,
        )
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
                "closedDismissedIssues": dismissals.get("closedIssues", 0),
                "pausedDismissedProjects": dismissals.get("pausedProjects", 0),
                "at": datetime.now(timezone.utc).isoformat(),
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
