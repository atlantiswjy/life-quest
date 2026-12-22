#!/usr/bin/env python3
"""Passive revenue and untracked-spend harvester for Life Quest v3."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shlex
import sqlite3
import sys
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

from common import (
    DEFAULT_OUTBOX_PATH,
    ROOT,
    is_transient_error,
    load_env_file,
    read_json,
    read_outbox,
    request_json,
    save_outbox,
    write_json_atomic,
)


INCOME_ACCOUNT = "Income:SideProject"
EXCLUDED_EXPENSE_ACCOUNTS = {
    "Housing",
    "Food",
    "Transport",
    "Medical",
    "Fees",
    "SideProject",
    "Utilities",
    "Uncategorized",
}
POSTING_PATTERN = re.compile(
    r"^\s+([A-Za-z][A-Za-z0-9:._-]*)\s+([+-]?\d[\d,]*(?:\.\d+)?)\s+([A-Za-z]{3,4})(?:\s|$)"
)


def parse_beancount_transactions(text: str) -> list[dict[str, Any]]:
    transactions: list[dict[str, Any]] = []
    current: list[str] = []

    def flush() -> None:
        nonlocal current
        if not current:
            return
        transaction = _parse_transaction(current)
        if transaction:
            transactions.append(transaction)
        current = []

    for raw_line in text.splitlines():
        if raw_line.strip() and not raw_line.lstrip().startswith((";", "#")):
            current.append(raw_line)
        else:
            flush()
    flush()
    return transactions


def _parse_transaction(lines: list[str]) -> dict[str, Any] | None:
    header = shlex.split(lines[0], comments=True)
    if not header or not re.match(r"^\d{4}-\d{2}-\d{2}$", header[0]):
        return None
    narration = " ".join(header[2:]).strip() or "Beancount transaction"
    postings: list[dict[str, Any]] = []
    for line in lines[1:]:
        match = POSTING_PATTERN.match(line)
        if not match:
            continue
        account, raw_amount, currency = match.groups()
        try:
            amount = Decimal(raw_amount.replace(",", ""))
        except Exception:
            continue
        postings.append({"account": account, "amount": amount, "currency": currency})
    if not postings:
        return None
    return {"date": header[0], "narration": narration, "postings": postings}


def parse_beancount_transactions_dir(directory: str | Path) -> list[dict[str, Any]]:
    root = Path(directory) / "transactions"
    files = sorted(root.glob("*.bean")) if root.is_dir() else []
    transactions: list[dict[str, Any]] = []
    for path in files:
        transactions.extend(parse_beancount_transactions(path.read_text(encoding="utf-8")))
    return transactions


def _amount_text(amount: Decimal) -> str:
    normalized = amount.normalize()
    return format(normalized, "f")


def _external_id(prefix: str, occurred_date: str, narration: str, amount: Decimal) -> str:
    digest = hashlib.sha256(
        f"{occurred_date}\0{narration}\0{_amount_text(amount)}".encode("utf-8")
    ).hexdigest()
    return f"{prefix}:{digest}"


def _parse_date(value: Any) -> date | None:
    try:
        return date.fromisoformat(str(value)[:10])
    except (TypeError, ValueError):
        return None


def _matches_redeemed_wish(
    amount: Decimal,
    occurred_date: date,
    wishes: list[dict[str, Any]],
) -> bool:
    for wish in wishes:
        price = wish.get("price") or wish.get("amount")
        redeemed_at = wish.get("redeemedAt") or wish.get("redeemed_at")
        status = str(wish.get("status") or "").casefold()
        redeemed_date = _parse_date(redeemed_at)
        try:
            wish_price = Decimal(str(price))
        except Exception:
            continue
        if status not in ("redeemed", "completed") or redeemed_date is None:
            continue
        price_delta = abs(wish_price - amount)
        tolerance = max(Decimal("10"), abs(wish_price) * Decimal("0.1"))
        date_delta = abs((occurred_date - redeemed_date).days)
        if price_delta <= tolerance and date_delta <= 3:
            return True
    return False


def harvest_beancount_events(
    transactions: list[dict[str, Any]],
    *,
    threshold: Decimal = Decimal("100"),
    today: date | None = None,
    redeemed_wishes: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    today = today or date.today()
    cutoff = today - timedelta(days=14)
    redeemed_wishes = redeemed_wishes or []
    events: list[dict[str, Any]] = []

    for transaction in transactions:
        occurred_date = _parse_date(transaction.get("date"))
        if occurred_date is None:
            continue
        narration = str(transaction.get("narration") or "Beancount transaction")
        postings = transaction.get("postings") or []
        income_amount = sum(
            (posting["amount"] for posting in postings if posting.get("account") == INCOME_ACCOUNT and posting.get("currency") == "CNY"),
            Decimal("0"),
        )
        if income_amount < 0:
            net_revenue = abs(income_amount)
            amount = int(net_revenue.to_integral_value(rounding="ROUND_HALF_UP"))
            events.append(
                {
                    "endpoint": "/api/verifier/revenue",
                    "externalId": _external_id("bean-inc", transaction["date"], narration, income_amount),
                    "source": "beancount",
                    "netRevenue": amount,
                    "commissionRate": 0.12,
                    "summary": narration,
                    "kind": "revenue",
                }
            )

        for posting in postings:
            account = str(posting.get("account") or "")
            if not account.startswith("Expenses:") or posting.get("currency") != "CNY":
                continue
            account_category = account.split(":", 1)[1].split(":", 1)[0].casefold()
            if account_category in {item.casefold() for item in EXCLUDED_EXPENSE_ACCOUNTS}:
                continue
            expense_amount = Decimal(str(posting.get("amount") or "0"))
            if expense_amount < threshold or occurred_date < cutoff:
                continue
            if _matches_redeemed_wish(expense_amount, occurred_date, redeemed_wishes):
                continue
            amount = int(expense_amount.to_integral_value(rounding="ROUND_HALF_UP"))
            events.append(
                {
                    "endpoint": "/api/verifier/audit/untracked-spend",
                    "externalId": _external_id("bean-exp", transaction["date"], narration, expense_amount),
                    "amount": amount,
                    "summary": narration,
                    "occurredDate": occurred_date.isoformat(),
                    "freezeHours": 72,
                    "kind": "untracked-spend",
                }
            )
    return events


def harvest_opportunity_events(database_path: str | Path) -> list[dict[str, Any]]:
    path = Path(database_path)
    if not path.is_file():
        raise FileNotFoundError(f"OPPORTUNITY_DB_PATH does not exist: {path}")
    uri = path.resolve().as_uri() + "?mode=ro"
    connection = sqlite3.connect(uri, uri=True)
    connection.row_factory = sqlite3.Row
    try:
        rows = connection.execute(
            """
            SELECT id, opportunity_id, reward_kind, description, actual_value_cny, settled_at, idempotency_key
            FROM settlements
            WHERE reward_kind = 'cash' AND actual_value_cny > 0
            ORDER BY settled_at, id
            """
        ).fetchall()
    finally:
        connection.close()
    events: list[dict[str, Any]] = []
    for row in rows:
        try:
            amount = int(Decimal(str(row["actual_value_cny"])).quantize(Decimal("1"), rounding="ROUND_HALF_UP"))
        except Exception:
            continue
        description = str(row["description"] or f"Opportunity settlement {row['id']}")
        events.append(
            {
                "endpoint": "/api/verifier/revenue",
                "externalId": f"opp:{row['id']}",
                "source": "opportunity-radar",
                "netRevenue": amount,
                "commissionRate": 0.12,
                "summary": description,
                "kind": "revenue",
            }
        )
    return events


def _state_key(event: dict[str, Any]) -> str:
    return f"{event.get('source', 'beancount')}:{event.get('externalId', '')}"


def _payload_state_key(payload: dict[str, Any]) -> str:
    source = payload.get("source") or "untracked-spend"
    return f"{source}:{payload.get('externalId', '')}"


def _event_payload(event: dict[str, Any]) -> dict[str, Any]:
    if event.get("kind") == "revenue":
        return {
            "externalId": event["externalId"],
            "source": event["source"],
            "netRevenue": event["netRevenue"],
            "commissionRate": event.get("commissionRate", 0.12),
            "summary": event.get("summary"),
            "verifiedBy": "auto-harvest-v3",
        }
    return {
        "externalId": event["externalId"],
        "amount": event["amount"],
        "summary": event.get("summary", ""),
        "occurredDate": event.get("occurredDate"),
        "freezeHours": int(event.get("freezeHours", 72)),
    }


def post_harvest_events(
    events: list[dict[str, Any]],
    *,
    base_url: str,
    api_key: str,
    state_path: Path,
    outbox_path: Path,
    dry_run: bool = False,
) -> dict[str, Any]:
    state = read_json(state_path, {"processed": {}})
    if not isinstance(state, dict) or not isinstance(state.get("processed"), dict):
        state = {"processed": {}}
    processed = state["processed"]
    queued: list[dict[str, Any]] = []
    posted = 0
    duplicates = 0
    revenue = 0

    if not dry_run:
        for pending_event in read_outbox(outbox_path).get("events", []):
            payload = pending_event.get("payload")
            if not isinstance(payload, dict) or not pending_event.get("endpoint"):
                continue
            try:
                response = request_json(
                    "POST",
                    base_url.rstrip("/") + str(pending_event["endpoint"]),
                    payload,
                    api_key=api_key,
                )
                processed[_payload_state_key(payload)] = datetime.now(timezone.utc).isoformat()
                posted += 1
                if response.get("duplicate"):
                    duplicates += 1
                if str(pending_event.get("endpoint")) == "/api/verifier/revenue":
                    revenue += int(payload.get("netRevenue") or 0)
            except Exception as error:
                if is_transient_error(error) and pending_event not in queued:
                    queued.append(pending_event)
                elif not is_transient_error(error):
                    print(f"queued harvest event failed: {error}", file=sys.stderr)

    for event in events:
        key = _state_key(event)
        if key in processed:
            duplicates += 1
            continue
        if dry_run:
            continue
        payload = _event_payload(event)
        try:
            response = request_json(
                "POST",
                base_url.rstrip("/") + str(event["endpoint"]),
                payload,
                api_key=api_key,
            )
            processed[key] = datetime.now(timezone.utc).isoformat()
            posted += 1
            if response.get("duplicate"):
                duplicates += 1
            if event.get("kind") == "revenue":
                revenue += int(event.get("netRevenue") or 0)
        except Exception as error:
            if is_transient_error(error):
                outbox_event = {"endpoint": event["endpoint"], "payload": payload}
                if outbox_event not in queued:
                    queued.append(outbox_event)
            else:
                print(f"harvest event failed: {error}", file=sys.stderr)

    if queued:
        save_outbox(None, queued, outbox_path)
    else:
        outbox_path.unlink(missing_ok=True)

    if not dry_run:
        state["processed"] = processed
        state["lastRunAt"] = datetime.now(timezone.utc).isoformat()
        state["newRevenue"] = revenue
        write_json_atomic(state_path, state)

    return {
        "events": events,
        "posted": posted,
        "duplicates": duplicates,
        "queued": len(queued),
        "newRevenue": revenue,
    }


def _load_wishes(path_value: str) -> list[dict[str, Any]]:
    if not path_value:
        return []
    value = read_json(Path(path_value), [])
    if isinstance(value, list):
        return [item for item in value if isinstance(item, dict)]
    if isinstance(value, dict):
        raw = value.get("wishes", value.get("redeemedWishes", []))
        return [item for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []
    return []


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="print events without posting")
    parser.add_argument("--state-path", default=str(ROOT / ".local" / "harvest_state.json"))
    parser.add_argument("--outbox-path", default=str(DEFAULT_OUTBOX_PATH))
    args = parser.parse_args()
    load_env_file(ROOT / ".local" / "sync.env")

    base_url = os.environ.get("LIFE_QUEST_URL", "").strip()
    api_key = os.environ.get("VERIFIER_API_KEY", "").strip()
    opportunity_db = os.environ.get("OPPORTUNITY_DB_PATH", "").strip()
    beancount_dir = os.environ.get("BEANCOUNT_DIR", "").strip()
    threshold = Decimal(os.environ.get("UNTRACKED_SPEND_THRESHOLD", "100"))
    state_path = Path(args.state_path)
    outbox_path = Path(args.outbox_path)
    events: list[dict[str, Any]] = []
    errors: list[str] = []

    if opportunity_db:
        try:
            events.extend(harvest_opportunity_events(opportunity_db))
        except Exception as error:
            errors.append(str(error))
    if beancount_dir:
        try:
            transactions = parse_beancount_transactions_dir(beancount_dir)
            events.extend(
                harvest_beancount_events(
                    transactions,
                    threshold=threshold,
                    redeemed_wishes=_load_wishes(os.environ.get("WISHES_JSON", "")),
                )
            )
        except Exception as error:
            errors.append(str(error))
    if not events and errors:
        print(json.dumps({"ok": False, "errors": errors}, ensure_ascii=False), file=sys.stderr)
        return 1
    if not args.dry_run and (not base_url or not api_key):
        print("LIFE_QUEST_URL and VERIFIER_API_KEY are required", file=sys.stderr)
        return 2

    result = post_harvest_events(
        events,
        base_url=base_url,
        api_key=api_key,
        state_path=state_path,
        outbox_path=outbox_path,
        dry_run=args.dry_run,
    )
    result["ok"] = not errors
    result["errors"] = errors
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if not errors else 1


if __name__ == "__main__":
    raise SystemExit(main())
