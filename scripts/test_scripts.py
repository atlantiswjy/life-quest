#!/usr/bin/env python3
"""Offline unit tests for the Life Quest v4 automation scripts."""

from __future__ import annotations

import json
import os
import socket
import sqlite3
import subprocess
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
import auto_verify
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
        issues = [
            {
                "id": "issue-client-1",
                "identifier": "GERE-44",
                "project_id": "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
                "project_title": "Client Portal",
                "title": "Follow up with client",
                "description": (
                    "## 下一步\n"
                    "1. Review the client reply\n"
                    "2. Send the confirmation\n\n"
                    "## 验收标准\n"
                    "- Client confirms the next step"
                ),
                "status": "blocked",
                "priority": "urgent",
                "assignee_type": "member",
                "updated_at": iso_days_ago(2),
                "url": "",
            }
        ]
        payload = silent_sync.build_payload(board, list_response, threads, issues)

        self.assertEqual(payload["replaceFocusTasks"], True)
        self.assertEqual(payload["syncSource"], "silent-sync-v4")
        project = payload["projects"][0]
        self.assertEqual(project["externalId"], "multica:0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0")
        self.assertEqual(project["agentTaskCount"], 0)
        self.assertEqual(project["humanTaskCount"], 1)
        self.assertEqual(project["needsClarificationCount"], 0)
        self.assertEqual(project["nextAction"], "Follow up with client")
        focus = payload["focusTasks"][0]
        self.assertEqual(focus["externalId"], "focus:issue:issue-client-1")
        self.assertEqual(focus["ownerType"], "human")
        self.assertEqual(focus["readiness"], "actionable")
        self.assertEqual(focus["spec"]["sourceRef"], "GERE-44")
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
        payload = silent_sync.build_payload(board, {"projects": []}, [], [])
        last_activity = datetime.fromisoformat(payload["projects"][0]["lastActivityAt"])
        age_days = (datetime.now(timezone.utc) - last_activity).total_seconds() / 86400
        self.assertGreaterEqual(age_days, 29)
        self.assertLess(age_days, 31)
        self.assertEqual(payload["focusTasks"], [])
        self.assertEqual(payload["projects"][0]["nextAction"], "")
        self.assertNotIn("15 分钟最小一步", payload["projects"][0]["nextAction"])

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
        self.assertEqual(project["agentTaskCount"], 0)
        self.assertEqual(project["humanTaskCount"], 0)
        self.assertEqual(project["needsClarificationCount"], 0)

    def test_member_issue_builds_concrete_v4_focus_task(self) -> None:
        list_response = {
            "projects": [
                {
                    "id": "proj-member",
                    "title": "Account Recovery",
                    "local_paths": [],
                }
            ]
        }
        board = {
            "projects": [
                {
                    "title": "Account Recovery",
                    "status": "active",
                    "local_paths": [],
                }
            ]
        }
        issues = [
            {
                "id": "issue-member-1",
                "identifier": "GERE-44",
                "project_id": "proj-member",
                "project_title": "Account Recovery",
                "title": "恢复账户访问",
                "description": (
                    "## 背景\n"
                    "账户被锁定。\n\n"
                    "## 下一步\n"
                    "1. 填入手机验证码\n"
                    "2. 核对账户余额\n"
                    "3. 重启客户端\n\n"
                    "## 验收标准\n"
                    "- 能正常登录\n"
                    "- 余额显示一致"
                ),
                "status": "blocked",
                "priority": "high",
                "assignee_type": "member",
                "updated_at": iso_days_ago(0),
                "url": "",
            }
        ]

        payload = silent_sync.build_payload(board, list_response, [], issues)

        self.assertEqual(len(payload["focusTasks"]), 1)
        focus = payload["focusTasks"][0]
        self.assertEqual(focus["externalId"], "focus:issue:issue-member-1")
        self.assertEqual(focus["ownerType"], "human")
        self.assertEqual(focus["readiness"], "actionable")
        self.assertEqual(focus["title"], "恢复账户访问")
        self.assertEqual(focus["spec"]["sourceRef"], "GERE-44")
        self.assertEqual(focus["spec"]["steps"], ["填入手机验证码", "核对账户余额", "重启客户端"])
        self.assertEqual(focus["spec"]["doneCriteria"], "能正常登录；余额显示一致")
        self.assertEqual(focus["spec"]["instruction"], "填入手机验证码")
        self.assertIsInstance(focus["spec"]["estimateMinutes"], int)
        self.assertIn(focus["spec"]["contextTag"], ("desk", "life", "any"))
        self.assertNotIn("sourceUrl", focus["spec"])
        project = payload["projects"][0]
        self.assertEqual(project["humanTaskCount"], 1)
        self.assertEqual(project["agentTaskCount"], 0)
        self.assertEqual(project["needsClarificationCount"], 0)
        self.assertEqual(project["nextAction"], "恢复账户访问")

    def test_agent_issue_never_becomes_focus_task(self) -> None:
        list_response = {
            "projects": [
                {
                    "id": "proj-agent",
                    "title": "Agent Pipeline",
                    "local_paths": [],
                }
            ]
        }
        board = {
            "projects": [
                {
                    "title": "Agent Pipeline",
                    "status": "active",
                    "local_paths": [],
                }
            ]
        }
        issues = [
            {
                "id": "issue-agent-1",
                "identifier": "GERE-50",
                "project_id": "proj-agent",
                "project_title": "Agent Pipeline",
                "title": "生成周报草稿",
                "description": "## 下一步\n- 汇总本周数据\n\n## 验收标准\n- 草稿已生成",
                "status": "in_progress",
                "priority": "high",
                "assignee_type": "agent",
                "updated_at": iso_days_ago(0),
                "url": "",
            }
        ]

        payload = silent_sync.build_payload(board, list_response, [], issues)

        self.assertEqual(payload["focusTasks"], [])
        project = payload["projects"][0]
        self.assertEqual(project["agentTaskCount"], 1)
        self.assertEqual(project["humanTaskCount"], 0)
        self.assertEqual(project["needsClarificationCount"], 0)
        self.assertEqual(project["nextAction"], "生成周报草稿")
        self.assertIn("Agent", project["summary"])

    def test_waiting_human_issue_sorts_after_actionable(self) -> None:
        list_response = {
            "projects": [
                {
                    "id": "proj-sort",
                    "title": "Launch Ops",
                    "local_paths": [],
                }
            ]
        }
        board = {
            "projects": [
                {
                    "title": "Launch Ops",
                    "status": "active",
                    "local_paths": [],
                }
            ]
        }
        issues = [
            {
                "id": "issue-wait-1",
                "identifier": "GERE-60",
                "project_id": "proj-sort",
                "project_title": "Launch Ops",
                "title": "取得银行授权",
                "description": "需要先取得银行授权，等待对方提供材料后再继续接入。",
                "status": "blocked",
                "priority": "urgent",
                "assignee_type": "member",
                "updated_at": iso_days_ago(0),
                "url": "",
            },
            {
                "id": "issue-action-1",
                "identifier": "GERE-61",
                "project_id": "proj-sort",
                "project_title": "Launch Ops",
                "title": "核对余额",
                "description": "## 下一步\n- 填入账户余额并核对账单\n\n## 验收标准\n- 余额与账单一致",
                "status": "blocked",
                "priority": "medium",
                "assignee_type": "member",
                "updated_at": iso_days_ago(2),
                "url": "",
            },
        ]

        payload = silent_sync.build_payload(board, list_response, [], issues)

        self.assertEqual(len(payload["focusTasks"]), 2)
        first, second = payload["focusTasks"]
        self.assertEqual(first["externalId"], "focus:issue:issue-action-1")
        self.assertEqual(first["readiness"], "actionable")
        self.assertEqual(second["externalId"], "focus:issue:issue-wait-1")
        self.assertEqual(second["readiness"], "waiting")
        self.assertTrue(second["spec"]["blockedReason"])
        self.assertIn("授权", second["spec"]["blockedReason"])
        self.assertGreater(first["priorityScore"], second["priorityScore"])

    def test_no_concrete_human_issues_produce_no_filler(self) -> None:
        list_response = {
            "projects": [
                {
                    "id": "proj-empty",
                    "title": "Quiet Project",
                    "local_paths": [],
                }
            ]
        }
        board = {
            "projects": [
                {
                    "title": "Quiet Project",
                    "status": "active",
                    "local_paths": [],
                    "by_status": {"backlog": 2},
                }
            ]
        }
        issues = [
            {
                "id": "issue-vague-1",
                "identifier": "GERE-70",
                "project_id": "proj-empty",
                "project_title": "Quiet Project",
                "title": "待定",
                "description": "",
                "status": "backlog",
                "priority": "medium",
                "assignee_type": "member",
                "updated_at": iso_days_ago(0),
                "url": "",
            }
        ]

        payload = silent_sync.build_payload(board, list_response, [], issues)

        self.assertEqual(payload["focusTasks"], [])
        project = payload["projects"][0]
        self.assertEqual(project["humanTaskCount"], 1)
        self.assertEqual(project["agentTaskCount"], 0)
        self.assertEqual(project["needsClarificationCount"], 1)
        self.assertEqual(project["nextAction"], "待定")
        self.assertNotIn("15 分钟最小一步", project["nextAction"])

    def test_list_issues_uses_open_only(self) -> None:
        with patch("silent_sync.run_sync_command", return_value=[]) as run_command:
            issues = silent_sync.load_open_issues("sync_board.py")

        self.assertEqual(issues, [])
        run_command.assert_called_once_with("sync_board.py", "list-issues", "--open-only")

    def test_list_issues_falls_back_when_command_is_unsupported(self) -> None:
        with patch("silent_sync.run_sync_command", side_effect=RuntimeError("unsupported")):
            issues, available = silent_sync.load_open_issues_status("sync_board.py")

        self.assertEqual(issues, [])
        self.assertFalse(available)
        payload = silent_sync.build_payload({"projects": []}, [], [], issues, issues_available=available)
        self.assertFalse(payload["replaceFocusTasks"])

    def test_private_and_credential_urls_are_stripped(self) -> None:
        self.assertEqual(silent_sync._http_url("http://localhost:3999/issues/1"), "")
        self.assertEqual(silent_sync._http_url("http://127.0.0.1:8080/a"), "")
        self.assertEqual(silent_sync._http_url("http://192.168.1.2/admin"), "")
        self.assertEqual(silent_sync._http_url("https://user:pass@example.com/a"), "")
        self.assertEqual(silent_sync._http_url("https://example.com/ok"), "https://example.com/ok")

    def test_long_issue_steps_and_instruction_are_bounded_for_api_schema(self) -> None:
        long_step = "步骤说明" * 60
        issue = {
            "id": "issue-long-1",
            "identifier": "GERE-99",
            "project_id": "proj-1",
            "project_title": "Ops",
            "title": "核对长任务详情",
            "description": f"- {long_step}\n- 第二步完成检查",
            "status": "blocked",
            "priority": "high",
            "assignee_type": "member",
            "updated_at": iso_days_ago(0),
            "url": "",
        }
        payload = silent_sync.build_payload(
            {"projects": [{"title": "Ops", "status": "active", "local_paths": []}]},
            [{"id": "proj-1", "title": "Ops", "local_paths": []}],
            [],
            [issue],
        )
        spec = payload["focusTasks"][0]["spec"]
        self.assertLessEqual(len(spec["instruction"]), 140)
        self.assertLessEqual(len(spec["doneCriteria"]), 240)
        for step in spec["steps"]:
            self.assertLessEqual(len(step), 100)

    def test_extract_steps_skips_background_prose_lines(self) -> None:
        bullet_steps = silent_sync._extract_steps(
            "- 背景：历史资料\n"
            "- 现状：当前进度\n"
            "- 说明：补充信息\n"
            "- 原因：延期原因\n"
            "- 联系客户确认时间\n"
            "- 核对账单并记录结果",
            "跟进事项",
        )
        self.assertEqual(bullet_steps, ["联系客户确认时间", "核对账单并记录结果"])

        prose_steps = silent_sync._extract_steps(
            "背景：需要整理旧资料\n"
            "现状：需要检查配置\n"
            "说明：需要更新文档\n"
            "原因：需要修复问题\n"
            "联系客户确认下一步",
            "跟进事项",
        )
        self.assertEqual(prose_steps, ["联系客户确认下一步"])

    def test_sync_dismissals_closes_pauses_and_acks_succeeded_ids(self) -> None:
        request_calls: list[tuple[str, str, object, str | None]] = []
        process_calls: list[tuple[list[str], dict[str, object]]] = []

        def fake_request_json(method, url, payload=None, *, api_key=None, timeout=20):
            request_calls.append((method, url, payload, api_key))
            if method == "GET":
                return {
                    "focusTasks": [
                        {
                            "id": "focus-1",
                            "externalId": "focus:issue:11111111-1111-1111-1111-111111111111",
                            "dismissReason": "重复任务",
                        },
                        {
                            "id": "focus-2",
                            "externalId": "legacy:focus:2",
                            "sourceRef": "GERE-7",
                            "dismissReason": "",
                        },
                    ],
                    "radarProjects": [
                        {
                            "id": "radar-1",
                            "externalId": "multica:22222222-2222-2222-2222-222222222222",
                            "title": "项目甲",
                        },
                        {
                            "id": "radar-2",
                            "externalId": "local:radar-2",
                            "title": "项目乙",
                        },
                    ],
                }
            return {"ok": True}

        def fake_run(command, **kwargs):
            process_calls.append((command, kwargs))
            return subprocess.CompletedProcess(command, 0)

        with (
            patch("silent_sync.request_json", side_effect=fake_request_json),
            patch("silent_sync.subprocess.run", side_effect=fake_run),
            patch("silent_sync.no_window_kwargs", return_value={"creationflags": 512}),
        ):
            result = silent_sync.sync_dismissals_to_board("", "unit-test-key", "sync_board.py")

        self.assertEqual(result, {"closedIssues": 2, "pausedProjects": 1})
        self.assertEqual(
            request_calls[0],
            ("GET", "/api/verifier/dismissals", None, "unit-test-key"),
        )
        self.assertEqual(
            request_calls[-1],
            (
                "POST",
                "/api/verifier/dismissals/ack",
                {
                    "focusTaskIds": ["focus-1", "focus-2"],
                    "radarProjectIds": ["radar-1"],
                },
                "unit-test-key",
            ),
        )
        self.assertEqual(
            [call[0][4:] for call in process_calls],
            [
                [
                    "close-issue",
                    "--ref",
                    "11111111-1111-1111-1111-111111111111",
                    "--status",
                    "cancelled",
                    "--comment",
                    "在人生赏金中标记弃用：重复任务",
                ],
                [
                    "close-issue",
                    "--ref",
                    "GERE-7",
                    "--status",
                    "cancelled",
                    "--comment",
                    "在人生赏金中标记弃用：已弃用",
                ],
                [
                    "update-project-status",
                    "--project",
                    "22222222-2222-2222-2222-222222222222",
                    "--status",
                    "paused",
                ],
            ],
        )
        for _, kwargs in process_calls:
            self.assertEqual(kwargs["timeout"], 30)
            self.assertEqual(kwargs["creationflags"], 512)
            self.assertTrue(kwargs["capture_output"])
            self.assertTrue(kwargs["text"])
            self.assertEqual(kwargs["encoding"], "utf-8")

    def test_sync_dismissals_does_not_ack_failed_cli_calls(self) -> None:
        ack_payloads: list[object] = []
        failed_refs = {"fail-issue", "fail-project"}

        def fake_request_json(method, url, payload=None, *, api_key=None, timeout=20):
            if method == "GET":
                return {
                    "focusTasks": [
                        {"id": "focus-fail", "externalId": "focus:issue:fail-issue"},
                        {"id": "focus-ok", "externalId": "focus:issue:ok-issue"},
                    ],
                    "radarProjects": [
                        {"id": "radar-fail", "externalId": "multica:fail-project"},
                        {"id": "radar-ok", "externalId": "multica:ok-project"},
                    ],
                }
            ack_payloads.append(payload)
            return {"ok": True}

        def fake_run(command, **kwargs):
            failed = any(ref in command for ref in failed_refs)
            return subprocess.CompletedProcess(command, 1 if failed else 0)

        with (
            patch("silent_sync.request_json", side_effect=fake_request_json),
            patch("silent_sync.subprocess.run", side_effect=fake_run),
            patch("silent_sync.no_window_kwargs", return_value={}),
        ):
            result = silent_sync.sync_dismissals_to_board("", "unit-test-key", "sync_board.py")

        self.assertEqual(result, {"closedIssues": 1, "pausedProjects": 1})
        self.assertEqual(
            ack_payloads,
            [{"focusTaskIds": ["focus-ok"], "radarProjectIds": ["radar-ok"]}],
        )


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
            common.save_outbox({"syncSource": "silent-sync-v4"}, [event], outbox_path)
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


VERIFY_ENV_KEYS = (
    "PROJECTS_JSON",
    "MULTICA_SYNC_SCRIPT",
    "VISION_API_URL",
    "VISION_API_KEY",
    "VISION_MODEL",
    "VERIFIER_LLM_URL",
    "VERIFIER_LLM_API_KEY",
    "VERIFIER_LLM_MODEL",
    "AUTO_APPROVE_CODE",
    "FEISHU_SETTINGS_PATH",
)


def clear_verify_env():
    return patch.dict(os.environ, {key: "" for key in VERIFY_ENV_KEYS})


def pending_payload(
    *,
    focus_tasks: list[dict[str, object]] | None = None,
    milestones: list[dict[str, object]] | None = None,
    weight_logs: list[dict[str, object]] | None = None,
) -> dict[str, object]:
    return {
        "pendingMilestones": milestones or [],
        "pendingWeightLogs": weight_logs or [],
        "pendingFocusTasks": focus_tasks or [],
        "unreleasedEscrow": [],
    }


def llm_reply(content: str) -> dict[str, object]:
    return {"choices": [{"message": {"content": content}}]}


class AutoVerifyTests(unittest.TestCase):
    def test_empty_pending_queue_fast_exits_without_subprocess_or_llm(self) -> None:
        with (
            clear_verify_env(),
            patch("auto_verify.fetch_pending", return_value=pending_payload()),
            patch("auto_verify.quiet_notifications", return_value=[]) as quiet,
            patch(
                "auto_verify.subprocess.run",
                side_effect=AssertionError("subprocess should not run"),
            ),
            patch(
                "auto_verify.request_json",
                side_effect=AssertionError("request_json should not run"),
            ),
            patch(
                "auto_verify.request_bytes",
                side_effect=AssertionError("request_bytes should not run"),
            ),
        ):
            result = auto_verify.run_once("http://life-quest.test", "test-key", auto_approve_git=True)

        self.assertTrue(result["ok"])
        self.assertEqual(result["focusTasks"], [])
        self.assertEqual(result["milestones"], [])
        self.assertEqual(result["weightLogs"], [])
        quiet.assert_called_once()

    def test_multica_done_issue_auto_approves_linked_focus_task(self) -> None:
        task = {
            "id": "focus-1",
            "title": "完成配置",
            "projectTitle": "Demo",
            "externalId": "focus:issue:11111111-1111-1111-1111-111111111111",
            "spec": {"sourceRef": "GERE-44", "instruction": "", "steps": [], "doneCriteria": ""},
            "submissionNote": "",
            "evidenceUrl": "",
            "hasEvidencePhoto": False,
        }
        issues = [
            {
                "id": "11111111-1111-1111-1111-111111111111",
                "identifier": "GERE-44",
                "status": "done",
            }
        ]
        requests: list[tuple[str, str, object]] = []

        def fake_request_json(method, url, payload=None, *, api_key=None, timeout=20):
            requests.append((method, url, payload))
            return {"ok": True}

        subprocess_calls: list[tuple[list[str], dict[str, object]]] = []

        def fake_run(command, **kwargs):
            subprocess_calls.append((command, kwargs))
            return subprocess.CompletedProcess(
                command, 0, stdout=json.dumps(issues, ensure_ascii=False), stderr=""
            )

        with tempfile.TemporaryDirectory() as temporary:
            script = Path(temporary) / "sync_board.py"
            script.write_text("", encoding="utf-8")
            with (
                clear_verify_env(),
                patch.dict(os.environ, {"MULTICA_SYNC_SCRIPT": str(script)}),
                patch("auto_verify.fetch_pending", return_value=pending_payload(focus_tasks=[task])),
                patch("auto_verify.quiet_notifications", return_value=[]),
                patch("auto_verify.request_json", side_effect=fake_request_json),
                patch("auto_verify.subprocess.run", side_effect=fake_run),
                patch("auto_verify.no_window_kwargs", return_value={"creationflags": 512}),
            ):
                result = auto_verify.run_once(
                    "http://life-quest.test", "test-key", auto_approve_git=True
                )

        self.assertEqual(result["focusTasks"][0]["action"], "approved")
        self.assertEqual(result["focusTasks"][0]["evidenceType"], "multica")
        self.assertEqual(len(subprocess_calls), 1)
        command, kwargs = subprocess_calls[0]
        self.assertEqual(command[4:], ["list-issues"])
        self.assertNotIn("--open-only", command)
        self.assertEqual(kwargs["creationflags"], 512)
        self.assertEqual(len(requests), 1)
        method, url, payload = requests[0]
        self.assertEqual(method, "POST")
        self.assertTrue(url.endswith("/api/verifier/focus-tasks/focus-1/approve"))
        self.assertEqual(
            payload,
            {
                "evidenceType": "multica",
                "evidenceSummary": "Multica 看板对应事项已结案完成",
                "verifiedBy": "auto-multica-v4",
            },
        )

    def test_ai_adjudicator_approves_with_screenshot_and_closes_multica_issue(self) -> None:
        task = {
            "id": "focus-2",
            "title": "完成部署",
            "projectTitle": "Demo",
            "externalId": "focus:issue:22222222-2222-2222-2222-222222222222",
            "spec": {
                "sourceRef": "GERE-45",
                "instruction": "部署",
                "steps": ["运行部署"],
                "doneCriteria": "页面可访问",
            },
            "submissionNote": "已完成部署并截图",
            "evidenceUrl": "",
            "hasEvidencePhoto": True,
        }
        requests: list[tuple[str, str, object, str | None]] = []
        llm_payloads: list[dict[str, object]] = []

        def fake_request_json(method, url, payload=None, *, api_key=None, timeout=20):
            requests.append((method, url, payload, api_key))
            if url.endswith("/chat/completions"):
                llm_payloads.append(payload)
                return llm_reply(
                    json.dumps(
                        {
                            "verdict": "approve",
                            "confidence": 0.92,
                            "evidence_type": "screenshot",
                            "reason": "截图显示部署页面已正常访问",
                        },
                        ensure_ascii=False,
                    )
                )
            return {"ok": True}

        subprocess_calls: list[tuple[list[str], dict[str, object]]] = []

        def fake_run(command, **kwargs):
            subprocess_calls.append((command, kwargs))
            return subprocess.CompletedProcess(command, 0, stdout="{}", stderr="")

        with tempfile.TemporaryDirectory() as temporary:
            script = Path(temporary) / "sync_board.py"
            script.write_text("", encoding="utf-8")
            with (
                clear_verify_env(),
                patch.dict(
                    os.environ,
                    {
                        "MULTICA_SYNC_SCRIPT": str(script),
                        "VERIFIER_LLM_URL": "http://llm.test/v1",
                        "VERIFIER_LLM_API_KEY": "llm-key",
                        "VERIFIER_LLM_MODEL": "judge-model",
                    },
                ),
                patch("auto_verify.fetch_pending", return_value=pending_payload(focus_tasks=[task])),
                patch("auto_verify.quiet_notifications", return_value=[]),
                patch("auto_verify.load_multica_issues", return_value=[]),
                patch("auto_verify._project_records", return_value=[]),
                patch("auto_verify._sync_project_records", return_value=[]),
                patch(
                    "auto_verify.request_bytes",
                    return_value=(b"fake-png-bytes", "image/png"),
                ) as request_bytes_mock,
                patch("auto_verify.request_json", side_effect=fake_request_json),
                patch("auto_verify.subprocess.run", side_effect=fake_run),
                patch("auto_verify.no_window_kwargs", return_value={"creationflags": 512}),
            ):
                result = auto_verify.run_once(
                    "http://life-quest.test", "test-key", auto_approve_git=True
                )

        self.assertEqual(result["focusTasks"][0]["action"], "approved")
        self.assertTrue(result["focusTasks"][0]["closedMulticaIssue"])
        request_bytes_mock.assert_called_once_with(
            "http://life-quest.test/api/verifier/focus-tasks/focus-2/photo",
            api_key="test-key",
            timeout=30,
            max_bytes=auto_verify.MAX_EVIDENCE_PHOTO_BYTES,
            allowed_content_types=auto_verify.ALLOWED_EVIDENCE_CONTENT_TYPES,
        )
        approve_calls = [call for call in requests if call[1].endswith("/approve")]
        self.assertEqual(len(approve_calls), 1)
        self.assertTrue(approve_calls[0][1].endswith("/api/verifier/focus-tasks/focus-2/approve"))
        self.assertEqual(approve_calls[0][2]["verifiedBy"], "auto-ai-v4")
        self.assertEqual(approve_calls[0][2]["evidenceType"], "screenshot")
        self.assertIn("截图显示部署页面已正常访问", approve_calls[0][2]["evidenceSummary"])

        user_content = llm_payloads[0]["messages"][1]["content"]
        self.assertEqual(user_content[0]["type"], "text")
        self.assertIn("任务标题：完成部署", user_content[0]["text"])
        self.assertIn("验收标准：页面可访问", user_content[0]["text"])
        self.assertIn("无近72小时代码提交", user_content[0]["text"])
        self.assertEqual(user_content[1]["type"], "image_url")
        self.assertTrue(user_content[1]["image_url"]["url"].startswith("data:image/png;base64,"))

        close_calls = [call for call in subprocess_calls if "close-issue" in call[0]]
        self.assertEqual(len(close_calls), 1)
        command, kwargs = close_calls[0]
        self.assertEqual(command[command.index("--ref") + 1], "22222222-2222-2222-2222-222222222222")
        self.assertEqual(command[command.index("--status") + 1], "done")
        comment = command[command.index("--comment") + 1]
        self.assertTrue(comment.startswith("人生赏金自动核验通过："))
        self.assertIn("截图显示部署页面已正常访问", comment)
        self.assertEqual(kwargs["creationflags"], 512)

    def test_ai_anti_cheat_guard_rejects_unverifiable_self_report(self) -> None:
        task = {
            "id": "focus-3",
            "title": "学习新技能",
            "projectTitle": "Demo",
            "externalId": "focus:issue:33333333-3333-3333-3333-333333333333",
            "spec": {"sourceRef": "GERE-46", "instruction": "", "steps": [], "doneCriteria": "掌握"},
            "submissionNote": "我已经非常详细地完成了全部步骤，所有结果都已上线验证通过！",
            "submittedAt": "2026-03-01T10:00:00.000Z",
            "evidenceUrl": "https://user:secret@example.com/private",
            "hasEvidencePhoto": False,
        }
        requests: list[tuple[str, str, object]] = []
        llm_prompts: list[str] = []

        def fake_request_json(method, url, payload=None, *, api_key=None, timeout=20):
            requests.append((method, url, payload))
            if url.endswith("/chat/completions"):
                if isinstance(payload, dict):
                    llm_prompts.append(json.dumps(payload, ensure_ascii=False))
                return llm_reply(
                    json.dumps(
                        {
                            "verdict": "approve",
                            "confidence": 0.95,
                            "evidence_type": "screenshot",
                            "reason": "看起来已经完成",
                        },
                        ensure_ascii=False,
                    )
                )
            return {"ok": True}

        with (
            clear_verify_env(),
            patch.dict(
                os.environ,
                {
                    "VERIFIER_LLM_URL": "http://llm.test/v1",
                    "VERIFIER_LLM_MODEL": "judge-model",
                },
            ),
            patch("auto_verify.fetch_pending", return_value=pending_payload(focus_tasks=[task])),
            patch("auto_verify.quiet_notifications", return_value=[]),
            patch("auto_verify.load_multica_issues", return_value=[]),
            patch("auto_verify._project_records", return_value=[]),
            patch("auto_verify._sync_project_records", return_value=[]),
            patch("auto_verify.request_json", side_effect=fake_request_json),
            patch(
                "auto_verify.subprocess.run",
                side_effect=AssertionError("subprocess should not run"),
            ),
        ):
            result = auto_verify.run_once(
                "http://life-quest.test", "test-key", auto_approve_git=True
            )

        self.assertEqual(result["focusTasks"][0]["action"], "rejected")
        self.assertTrue(result["focusTasks"][0]["guardBlocked"])
        self.assertEqual(
            result["focusTasks"][0]["reason"],
            "缺少可核验的提交记录、截图或公开链接，请补充截图或链接后再提交",
        )
        # Credential-bearing URL was sanitized out before reaching the LLM
        self.assertTrue(llm_prompts)
        self.assertNotIn("user:secret", llm_prompts[0])
        approve_calls = [call for call in requests if call[1].endswith("/approve")]
        reject_calls = [call for call in requests if call[1].endswith("/reject")]
        self.assertEqual(approve_calls, [])
        self.assertEqual(len(reject_calls), 1)
        self.assertEqual(
            reject_calls[0][2],
            {
                "reason": "缺少可核验的提交记录、截图或公开链接，请补充截图或链接后再提交",
                "verifiedBy": "auto-ai-v4",
                "expectedSubmittedAt": "2026-03-01T10:00:00.000Z",
            },
        )

    def test_ai_guard_blocks_mismatched_evidence_type_and_prose_wrapped_json(self) -> None:
        # 1. Model claims 'screenshot' when only a public URL exists -> blocked (left_pending)
        task = {
            "id": "focus-mismatch",
            "title": "发布链接",
            "projectTitle": "Demo",
            "spec": {"instruction": "", "steps": [], "doneCriteria": "公开可访问"},
            "submissionNote": "已发布",
            "submittedAt": "2026-03-01T11:00:00.000Z",
            "evidenceUrl": "https://example.com/release",
            "hasEvidencePhoto": False,
        }
        requests: list[tuple[str, str, object]] = []

        def fake_request_json(method, url, payload=None, *, api_key=None, timeout=20):
            requests.append((method, url, payload))
            if url.endswith("/chat/completions"):
                return llm_reply(
                    json.dumps(
                        {
                            "verdict": "approve",
                            "confidence": 0.95,
                            "evidence_type": "screenshot",
                            "reason": "截图清晰",
                        },
                        ensure_ascii=False,
                    )
                )
            return {"ok": True}

        with (
            clear_verify_env(),
            patch.dict(
                os.environ,
                {
                    "VERIFIER_LLM_URL": "http://llm.test/v1",
                    "VERIFIER_LLM_MODEL": "judge-model",
                },
            ),
            patch("auto_verify.fetch_pending", return_value=pending_payload(focus_tasks=[task])),
            patch("auto_verify.quiet_notifications", return_value=[]),
            patch("auto_verify.load_multica_issues", return_value=[]),
            patch("auto_verify._project_records", return_value=[]),
            patch("auto_verify._sync_project_records", return_value=[]),
            patch("auto_verify.request_json", side_effect=fake_request_json),
        ):
            result = auto_verify.run_once(
                "http://life-quest.test", "test-key", auto_approve_git=True
            )

        self.assertEqual(result["focusTasks"][0]["action"], "left_pending")
        self.assertTrue(result["focusTasks"][0]["guardBlocked"])
        self.assertEqual([c for c in requests if c[1].endswith("/approve")], [])

        # 2. Prose-wrapped JSON is strictly rejected by _json_content
        with self.assertRaises(json.JSONDecodeError):
            auto_verify._json_content(
                'Sure! Here is my verdict: {"verdict":"approve","confidence":0.95,"evidence_type":"url","reason":"ok"}'
            )

        # 3. Query/fragment credential-bearing URLs (including second '?') are stripped by _sanitize_public_http_url
        self.assertEqual(
            auto_verify._sanitize_public_http_url("https://example.com/doc?access_token=dummy&next=/view?page=2"),
            "",
        )
        self.assertEqual(
            auto_verify._sanitize_public_http_url("https://example.com/doc#access_token=dummy&next=/view?page=2"),
            "",
        )
        self.assertEqual(
            auto_verify._sanitize_public_http_url("https://example.com/doc#/route?access_token=dummy-123"),
            "",
        )
        self.assertEqual(
            auto_verify._sanitize_public_http_url("https://example.com/doc?page=2#section-1"),
            "https://example.com/doc?page=2#section-1",
        )

    def test_llm_config_is_atomic_and_never_mixes_vision_key(self) -> None:
        with (
            clear_verify_env(),
            patch.dict(
                os.environ,
                {
                    "VISION_API_URL": "http://vision.test/v1",
                    "VISION_API_KEY": "vision-secret-key",
                    "VISION_MODEL": "vision-model",
                    "VERIFIER_LLM_URL": "http://other-llm.test/v1",
                    "VERIFIER_LLM_MODEL": "other-model",
                },
            ),
        ):
            url, key, model = auto_verify._llm_config()
            self.assertEqual(url, "http://other-llm.test/v1")
            self.assertEqual(key, "")
            self.assertEqual(model, "other-model")

        with (
            clear_verify_env(),
            patch.dict(
                os.environ,
                {
                    "VISION_API_URL": "http://vision.test/v1",
                    "VISION_API_KEY": "vision-secret-key",
                    "VISION_MODEL": "vision-model",
                },
            ),
        ):
            url, key, model = auto_verify._llm_config()
            self.assertEqual((url, key, model), ("http://vision.test/v1", "vision-secret-key", "vision-model"))

    def test_request_bytes_enforces_mime_and_max_bytes_before_full_read(self) -> None:
        class FakeHeaders:
            def __init__(self, content_type: str, content_length: str | None = None):
                self._ct = content_type
                self._cl = content_length

            def get_content_type(self) -> str:
                return self._ct

            def get(self, key: str, default=None):
                if key.lower() == "content-length":
                    return self._cl
                return default

        class FakeResponse:
            def __init__(self, data: bytes, content_type: str, content_length: str | None = None):
                self._data = data
                self.headers = FakeHeaders(content_type, content_length)
                self.read_called = False

            def read(self, n: int = -1) -> bytes:
                self.read_called = True
                return self._data if n < 0 else self._data[:n]

            def __enter__(self):
                return self

            def __exit__(self, exc_type, exc, tb):
                return False

        bad_mime = FakeResponse(b"<html>nope</html>", "text/html")
        with patch("common.urllib.request.urlopen", return_value=bad_mime):
            with self.assertRaises(ValueError):
                auto_verify.request_bytes(
                    "http://life-quest.test/photo",
                    max_bytes=1024,
                    allowed_content_types=auto_verify.ALLOWED_EVIDENCE_CONTENT_TYPES,
                )
        self.assertFalse(bad_mime.read_called)

        oversize = FakeResponse(b"x" * 2048, "image/png", "2048")
        with patch("common.urllib.request.urlopen", return_value=oversize):
            with self.assertRaises(ValueError):
                auto_verify.request_bytes(
                    "http://life-quest.test/photo",
                    max_bytes=1024,
                    allowed_content_types=auto_verify.ALLOWED_EVIDENCE_CONTENT_TYPES,
                )
        self.assertFalse(oversize.read_called)

        stream_oversize = FakeResponse(b"x" * 2048, "image/png", None)
        with patch("common.urllib.request.urlopen", return_value=stream_oversize):
            with self.assertRaises(ValueError):
                auto_verify.request_bytes(
                    "http://life-quest.test/photo",
                    max_bytes=1024,
                    allowed_content_types=auto_verify.ALLOWED_EVIDENCE_CONTENT_TYPES,
                )

    def test_ai_adjudicator_auto_rejects_with_reason(self) -> None:
        task = {
            "id": "focus-4",
            "title": "整理发票",
            "projectTitle": "Demo",
            "externalId": "focus:issue:44444444-4444-4444-4444-444444444444",
            "spec": {"sourceRef": "GERE-47", "instruction": "", "steps": [], "doneCriteria": "发票齐全"},
            "submissionNote": "已整理完成",
            "evidenceUrl": "",
            "hasEvidencePhoto": False,
        }
        requests: list[tuple[str, str, object]] = []

        def fake_request_json(method, url, payload=None, *, api_key=None, timeout=20):
            requests.append((method, url, payload))
            if url.endswith("/chat/completions"):
                return llm_reply(
                    json.dumps(
                        {
                            "verdict": "reject",
                            "confidence": 0.85,
                            "evidence_type": "screenshot",
                            "reason": "截图未显示完成结果，请补充完成后的页面截图",
                        },
                        ensure_ascii=False,
                    )
                )
            return {"ok": True}

        with (
            clear_verify_env(),
            patch.dict(
                os.environ,
                {
                    "VERIFIER_LLM_URL": "http://llm.test/v1",
                    "VERIFIER_LLM_MODEL": "judge-model",
                },
            ),
            patch("auto_verify.fetch_pending", return_value=pending_payload(focus_tasks=[task])),
            patch("auto_verify.quiet_notifications", return_value=[]),
            patch("auto_verify.load_multica_issues", return_value=[]),
            patch("auto_verify._project_records", return_value=[]),
            patch("auto_verify._sync_project_records", return_value=[]),
            patch("auto_verify.request_json", side_effect=fake_request_json),
        ):
            result = auto_verify.run_once(
                "http://life-quest.test", "test-key", auto_approve_git=True
            )

        self.assertEqual(result["focusTasks"][0]["action"], "rejected")
        reject_calls = [call for call in requests if call[1].endswith("/reject")]
        self.assertEqual(len(reject_calls), 1)
        self.assertTrue(reject_calls[0][1].endswith("/api/verifier/focus-tasks/focus-4/reject"))
        self.assertEqual(
            reject_calls[0][2],
            {
                "reason": "截图未显示完成结果，请补充完成后的页面截图",
                "verifiedBy": "auto-ai-v4",
            },
        )

    def test_ai_adjudicator_rejects_boolean_confidence_and_malformed_json(self) -> None:
        invalid_contents = (
            json.dumps(
                {
                    "verdict": "approve",
                    "confidence": True,
                    "evidence_type": "screenshot",
                    "reason": "看起来完成",
                },
                ensure_ascii=False,
            ),
            "not-json-at-all",
            json.dumps(
                {
                    "verdict": "approve",
                    "confidence": 0.99,
                    "evidence_type": "screenshot",
                    "reason": "",
                },
                ensure_ascii=False,
            ),
        )
        for content in invalid_contents:
            with self.subTest(content=content):
                task = {
                    "id": "focus-5",
                    "title": "修复问题",
                    "projectTitle": "Demo",
                    "externalId": "focus:issue:55555555-5555-5555-5555-555555555555",
                    "spec": {
                        "sourceRef": "GERE-48",
                        "instruction": "",
                        "steps": [],
                        "doneCriteria": "问题修复",
                    },
                    "submissionNote": "这是一段足够长的具体完成说明用于测试",
                    "evidenceUrl": "",
                    "hasEvidencePhoto": False,
                }
                requests: list[tuple[str, str, object]] = []

                def fake_request_json(method, url, payload=None, *, api_key=None, timeout=20):
                    requests.append((method, url, payload))
                    if url.endswith("/chat/completions"):
                        return llm_reply(content)
                    return {"ok": True}

                with (
                    clear_verify_env(),
                    patch.dict(
                        os.environ,
                        {
                            "VERIFIER_LLM_URL": "http://llm.test/v1",
                            "VERIFIER_LLM_MODEL": "judge-model",
                        },
                    ),
                    patch(
                        "auto_verify.fetch_pending",
                        return_value=pending_payload(focus_tasks=[task]),
                    ),
                    patch("auto_verify.quiet_notifications", return_value=[]),
                    patch("auto_verify.load_multica_issues", return_value=[]),
                    patch("auto_verify._project_records", return_value=[]),
                    patch("auto_verify._sync_project_records", return_value=[]),
                    patch("auto_verify.request_json", side_effect=fake_request_json),
                ):
                    result = auto_verify.run_once(
                        "http://life-quest.test", "test-key", auto_approve_git=True
                    )

                self.assertEqual(result["focusTasks"][0]["action"], "left_pending")
                self.assertNotIn(
                    "/approve", " ".join(call[1] for call in requests)
                )
                self.assertNotIn(
                    "/reject", " ".join(call[1] for call in requests)
                )

    def test_weight_mismatch_auto_rejects_with_chinese_reason(self) -> None:
        log = {"id": "weight-1", "weightKg": 70.0}
        requests: list[tuple[str, str, object]] = []

        def fake_request_json(method, url, payload=None, *, api_key=None, timeout=20):
            requests.append((method, url, payload))
            if url.endswith("/chat/completions"):
                return llm_reply(
                    json.dumps(
                        {
                            "readable": True,
                            "weight_kg": 71.2,
                            "is_real_scale_photo": True,
                            "reason": "clear",
                        }
                    )
                )
            return {"ok": True}

        with (
            clear_verify_env(),
            patch.dict(
                os.environ,
                {
                    "VISION_API_URL": "http://vision.test/v1",
                    "VISION_API_KEY": "vision-key",
                    "VISION_MODEL": "vision-model",
                },
            ),
            patch(
                "auto_verify.fetch_pending",
                return_value=pending_payload(weight_logs=[log]),
            ),
            patch("auto_verify.quiet_notifications", return_value=[]),
            patch("auto_verify.request_bytes", return_value=(b"fake-jpeg", "image/jpeg")),
            patch("auto_verify.request_json", side_effect=fake_request_json),
            patch(
                "auto_verify.subprocess.run",
                side_effect=AssertionError("subprocess should not run"),
            ),
        ):
            result = auto_verify.run_once(
                "http://life-quest.test", "test-key", auto_approve_git=True
            )

        self.assertEqual(result["weightLogs"][0]["action"], "rejected")
        self.assertIn("0.3kg", result["weightLogs"][0]["reason"])
        reject_calls = [call for call in requests if call[1].endswith("/reject")]
        self.assertEqual(len(reject_calls), 1)
        self.assertTrue(reject_calls[0][1].endswith("/api/verifier/weight-logs/weight-1/reject"))
        self.assertEqual(reject_calls[0][2]["verifiedBy"], "auto-vision")

    def test_main_enables_auto_approve_from_env_or_cli_flag(self) -> None:
        cases = (
            ({"AUTO_APPROVE_CODE": "YES"}, ["auto_verify.py"]),
            ({"AUTO_APPROVE_CODE": ""}, ["auto_verify.py", "--auto-approve-git"]),
        )
        for env_values, argv in cases:
            with self.subTest(env_values=env_values, argv=argv):
                with (
                    clear_verify_env(),
                    patch.dict(
                        os.environ,
                        {
                            "LIFE_QUEST_URL": "http://life-quest.test",
                            "VERIFIER_API_KEY": "test-key",
                            **env_values,
                        },
                    ),
                    patch("auto_verify.load_env_file"),
                    patch.object(sys, "argv", argv),
                    patch("auto_verify.run_once", return_value={"ok": True}) as run_once,
                ):
                    code = auto_verify.main()

                self.assertEqual(code, 0)
                run_once.assert_called_once_with(
                    "http://life-quest.test", "test-key", auto_approve_git=True
                )


if __name__ == "__main__":
    unittest.main()
