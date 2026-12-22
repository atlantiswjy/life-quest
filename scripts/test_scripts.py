#!/usr/bin/env python3
"""Offline unit tests for the Life Quest v3 automation scripts."""

from __future__ import annotations

import os
import socket
import sqlite3
import sys
import tempfile
import urllib.error
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch


SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import auto_harvest
import common
import quick_wish
import silent_sync


def iso_days_ago(days: int) -> str:
    return (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()


class SilentSyncTests(unittest.TestCase):
    def test_stable_ids_replace_focus_and_t3_boost(self) -> None:
        list_response = {
            "projects": [
                {
                    "id": "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
                    "title": "Client Portal",
                    "updated_at": iso_days_ago(2),
                    "local_paths": [],
                }
            ]
        }
        board = {
            "projects": [
                {
                    "title": "Client Portal",
                    "status": "active",
                    "local_paths": [],
                    "by_status": {"in_progress": 1},
                }
            ]
        }
        threads = [{"title": "Client Portal urgent follow-up", "status": "active", "urgent": True}]
        payload = silent_sync.build_payload(board, list_response, threads)

        self.assertEqual(payload["replaceFocusTasks"], True)
        self.assertEqual(payload["syncSource"], "silent-sync-v3")
        project = payload["projects"][0]
        self.assertEqual(project["externalId"], "multica:0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0")
        focus = payload["focusTasks"][0]
        self.assertEqual(focus["externalId"], "focus:multica:0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0")
        self.assertGreaterEqual(focus["priorityScore"], 95)
        self.assertTrue(focus["isUrgent"])

    def test_last_activity_falls_back_to_thirty_days(self) -> None:
        board = {
            "projects": [
                {
                    "title": "Quiet Dev",
                    "status": "active",
                    "local_paths": [],
                    "by_status": {"backlog": 2},
                }
            ]
        }
        payload = silent_sync.build_payload(board, {"projects": []}, [])
        last_activity = datetime.fromisoformat(payload["projects"][0]["lastActivityAt"])
        age_days = (datetime.now(timezone.utc) - last_activity).total_seconds() / 86400
        self.assertGreaterEqual(age_days, 29)
        self.assertLess(age_days, 31)

    def test_list_projects_top_level_array_and_local_repo_activity(self) -> None:
        list_response = [
            {
                "id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
                "title": "Sample Repo",
                "status": "in_progress",
                "local_paths": [],
            }
        ]
        board = {
            "projects": [
                {
                    "title": "Sample Repo",
                    "status": "in_progress",
                    "local_paths": [],
                    "by_status": {"in_progress": 1},
                }
            ]
        }
        recent_iso = iso_days_ago(1)
        with patch("silent_sync.latest_repo_activity_iso", return_value=recent_iso):
            payload = silent_sync.build_payload(board, list_response, [])

        project = payload["projects"][0]
        self.assertEqual(project["externalId"], "multica:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
        self.assertEqual(project["lastActivityAt"], recent_iso)


class OutboxTests(unittest.TestCase):
    def test_flush_outbox_posts_sync_and_events(self) -> None:
        calls: list[tuple[str, str, object]] = []

        def fake_request_json(method: str, url: str, payload=None, *, api_key=None, timeout=20):
            calls.append((method, url, payload))
            return {"ok": True}

        with tempfile.TemporaryDirectory() as temporary:
            outbox_path = Path(temporary) / "outbox.json"
            event = {
                "endpoint": "/api/verifier/revenue",
                "payload": {"externalId": "opp:1", "source": "opportunity-radar", "netRevenue": 12},
            }
            common.save_outbox({"syncSource": "silent-sync-v3"}, [event], outbox_path)
            with patch("common.request_json", side_effect=fake_request_json):
                result = common.flush_outbox("", "", outbox_path)

            self.assertFalse(result["syncFailed"])
            self.assertFalse(outbox_path.exists())
            self.assertEqual(calls[0][1], "/api/verifier/revenue")
            self.assertEqual(calls[1][1], "/api/verifier/sync-projects")

    def test_transient_harvest_failure_is_retried(self) -> None:
        event = {
            "endpoint": "/api/verifier/revenue",
            "externalId": "opp:retry",
            "source": "opportunity-radar",
            "netRevenue": 25,
            "commissionRate": 0.12,
            "summary": "Retry settlement",
            "kind": "revenue",
        }
        with tempfile.TemporaryDirectory() as temporary:
            state_path = Path(temporary) / "state.json"
            outbox_path = Path(temporary) / "outbox.json"
            transient = urllib.error.URLError(socket.timeout())
            with patch("auto_harvest.request_json", side_effect=transient):
                result = auto_harvest.post_harvest_events(
                    [event],
                    base_url="",
                    api_key="",
                    state_path=state_path,
                    outbox_path=outbox_path,
                )
            self.assertEqual(result["queued"], 1)
            self.assertTrue(outbox_path.is_file())

            with patch("auto_harvest.request_json", return_value={"ok": True}):
                result = auto_harvest.post_harvest_events(
                    [],
                    base_url="",
                    api_key="",
                    state_path=state_path,
                    outbox_path=outbox_path,
                )
            self.assertEqual(result["posted"], 1)
            self.assertFalse(outbox_path.exists())
            state = common.read_json(state_path, {})
            self.assertIn("opportunity-radar:opp:retry", state["processed"])


class AutoHarvestTests(unittest.TestCase):
    def test_beancount_income_and_discretionary_expenses(self) -> None:
        ledger = """
2026-12-22 * "Side project income"
  Assets:Bank  100 CNY
  Income:SideProject  -100 CNY

2026-12-22 * "Matched hobby purchase"
  Expenses:Hobby  150 CNY
  Assets:Bank  -150 CNY

2026-12-22 * "Unmatched entertainment"
  Expenses:Entertainment  120 CNY
  Assets:Bank  -120 CNY

2026-12-01 * "Old discretionary purchase"
  Expenses:Hobby  200 CNY
  Assets:Bank  -200 CNY

2026-12-22 * "Groceries"
  Expenses:Food  180 CNY
  Assets:Bank  -180 CNY
"""
        transactions = auto_harvest.parse_beancount_transactions(ledger)
        self.assertEqual(len(transactions), 5)
        events = auto_harvest.harvest_beancount_events(
            transactions,
            threshold=auto_harvest.Decimal("100"),
            today=date(2026, 12, 23),
            redeemed_wishes=[
                {"status": "redeemed", "price": 150, "redeemedAt": "2026-12-22T12:00:00+08:00"}
            ],
        )
        revenue = [event for event in events if event["kind"] == "revenue"]
        spending = [event for event in events if event["kind"] == "untracked-spend"]
        self.assertEqual(len(revenue), 1)
        self.assertEqual(revenue[0]["netRevenue"], 100)
        self.assertEqual(revenue[0]["source"], "beancount")
        self.assertEqual(len(spending), 1)
        self.assertEqual(spending[0]["amount"], 120)
        self.assertEqual(spending[0]["freezeHours"], 72)
        self.assertTrue(spending[0]["externalId"].startswith("bean-exp:"))

    def test_opportunity_sqlite_is_read_and_idempotent(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            database_path = Path(temporary) / "opportunity.db"
            connection = sqlite3.connect(database_path)
            connection.execute(
                """
                CREATE TABLE settlements (
                    id TEXT PRIMARY KEY,
                    opportunity_id TEXT,
                    reward_kind TEXT,
                    description TEXT,
                    actual_value_cny REAL,
                    settled_at TEXT,
                    idempotency_key TEXT
                )
                """
            )
            connection.executemany(
                "INSERT INTO settlements VALUES (?, ?, ?, ?, ?, ?, ?)",
                [
                    ("cash-1", "opp-1", "cash", "Settlement", 123.6, "2026-12-22T10:00:00Z", "idem-1"),
                    ("cash-2", "opp-2", "points", "Points", 500, "2026-12-22T10:00:00Z", "idem-2"),
                ],
            )
            connection.commit()
            connection.close()
            events = auto_harvest.harvest_opportunity_events(database_path)

        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["externalId"], "opp:cash-1")
        self.assertEqual(events[0]["source"], "opportunity-radar")
        self.assertEqual(events[0]["netRevenue"], 124)
        self.assertEqual(events[0]["commissionRate"], 0.12)


class QuickWishTests(unittest.TestCase):
    def test_offline_payload_and_post(self) -> None:
        calls: list[dict[str, object]] = []

        def fake_request_json(method: str, url: str, payload, *, api_key=None, timeout=20):
            calls.append({"method": method, "url": url, "payload": payload, "api_key": api_key})
            return {"wish": {"id": "wish-1"}}

        payload = quick_wish.build_wish_payload("Local wish text", price=299, wish_type="experience")
        with patch("quick_wish.request_json", side_effect=fake_request_json):
            response = quick_wish.post_wish("", "", payload)

        self.assertEqual(response["wish"]["id"], "wish-1")
        self.assertEqual(calls[0]["method"], "POST")
        self.assertEqual(calls[0]["url"], "/api/verifier/wishes")
        self.assertEqual(calls[0]["payload"], payload)
        self.assertEqual(payload["textOrUrl"], "Local wish text")
        self.assertEqual(payload["price"], 299)
        self.assertEqual(payload["wishType"], "experience")


if __name__ == "__main__":
    unittest.main()
