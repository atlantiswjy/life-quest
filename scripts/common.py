#!/usr/bin/env python3
"""Shared configuration, HTTP, state, and outbox helpers for Life Quest scripts."""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parent.parent
DEFAULT_LOCAL_DIR = ROOT / ".local"
DEFAULT_OUTBOX_PATH = DEFAULT_LOCAL_DIR / "outbox.json"
DEFAULT_TIMEOUT = 20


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


def no_window_kwargs() -> dict[str, Any]:
    if sys.platform == "win32":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)}
    return {}


def request_json(
    method: str,
    url: str,
    payload: dict[str, Any] | None = None,
    *,
    api_key: str | None = None,
    timeout: int = DEFAULT_TIMEOUT,
) -> Any:
    data = None
    headers = {
        "Accept": "application/json",
        "X-Requested-With": "fetch",
        "User-Agent": "life-quest-script/3.0",
    }
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        body = response.read()
        if not body:
            return {}
        return json.loads(body.decode("utf-8"))


def request_bytes(
    url: str,
    *,
    api_key: str | None = None,
    timeout: int = DEFAULT_TIMEOUT,
    max_bytes: int | None = None,
    allowed_content_types: tuple[str, ...] | None = None,
) -> tuple[bytes, str]:
    headers = {
        "Accept": "application/octet-stream",
        "User-Agent": "life-quest-script/3.0",
    }
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    request = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        content_type = str(response.headers.get_content_type() or "").split(";", 1)[0].strip().lower()
        if allowed_content_types is not None and content_type not in allowed_content_types:
            raise ValueError(f"disallowed content type: {content_type or 'unknown'}")
        if max_bytes is not None:
            raw_length = response.headers.get("Content-Length")
            if raw_length is not None:
                try:
                    if int(raw_length) > max_bytes:
                        raise ValueError(f"response exceeds max_bytes ({max_bytes})")
                except ValueError as error:
                    if "exceeds max_bytes" in str(error):
                        raise
            body = response.read(max_bytes + 1)
            if len(body) > max_bytes:
                raise ValueError(f"response exceeds max_bytes ({max_bytes})")
            return body, content_type
        return response.read(), content_type


def is_transient_error(error: BaseException) -> bool:
    if isinstance(error, urllib.error.HTTPError):
        return error.code in (408, 425, 429) or error.code >= 500
    if isinstance(error, (urllib.error.URLError, TimeoutError, socket.timeout, ConnectionError)):
        return True
    return isinstance(error.__cause__, (socket.timeout, ConnectionError))


def read_json(path: Path, default: Any) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default
    except (OSError, json.JSONDecodeError):
        return default


def write_json_atomic(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    temporary_path = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(value, handle, ensure_ascii=False, indent=2, sort_keys=True)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_path, path)
    finally:
        if temporary_path.exists():
            temporary_path.unlink()


def read_outbox(path: Path = DEFAULT_OUTBOX_PATH) -> dict[str, Any]:
    value = read_json(path, {})
    if not isinstance(value, dict):
        return {}
    return {
        "version": 3,
        "syncPayload": value.get("syncPayload"),
        "events": [event for event in value.get("events", []) if isinstance(event, dict)],
    }


def save_outbox(
    sync_payload: dict[str, Any] | None,
    events: list[dict[str, Any]] | None = None,
    path: Path = DEFAULT_OUTBOX_PATH,
) -> dict[str, Any]:
    current = read_outbox(path)
    merged_events = list(current.get("events", []))
    if events is not None:
        existing_keys = {
            json.dumps(event, ensure_ascii=False, sort_keys=True) for event in merged_events
        }
        for event in events:
            event_key = json.dumps(event, ensure_ascii=False, sort_keys=True)
            if event_key not in existing_keys:
                merged_events.append(event)
                existing_keys.add(event_key)
    outbox = {"version": 3, "syncPayload": sync_payload, "events": merged_events}
    if outbox["syncPayload"] is None and not outbox["events"]:
        path.unlink(missing_ok=True)
        return outbox
    write_json_atomic(path, outbox)
    return outbox


def flush_outbox(base_url: str, api_key: str, path: Path = DEFAULT_OUTBOX_PATH) -> dict[str, Any]:
    outbox = read_outbox(path)
    base = base_url.rstrip("/")
    remaining_events: list[dict[str, Any]] = []

    for event in outbox.get("events", []):
        endpoint = str(event.get("endpoint") or "").strip()
        payload = event.get("payload")
        if not endpoint.startswith("/") or not isinstance(payload, dict):
            continue
        try:
            request_json("POST", base + endpoint, payload, api_key=api_key)
        except Exception:
            remaining_events.append(event)

    sync_payload = outbox.get("syncPayload")
    sync_failed = False
    if isinstance(sync_payload, dict):
        try:
            request_json("POST", base + "/api/verifier/sync-projects", sync_payload, api_key=api_key)
            sync_payload = None
        except Exception:
            sync_failed = True

    if sync_payload is None and not remaining_events:
        path.unlink(missing_ok=True)
    else:
        write_json_atomic(path, {"version": 3, "syncPayload": sync_payload, "events": remaining_events})
    return {"syncFailed": sync_failed, "pendingEvents": remaining_events}
#!/usr/bin/env python3
