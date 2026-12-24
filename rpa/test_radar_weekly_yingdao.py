import secrets
import unittest
from unittest.mock import patch

import radar_weekly_yingdao as bridge


class WeeklyBridgeTests(unittest.TestCase):
    def setUp(self):
        self.task = dict(runId="fixture", trackId=1, weekStart="2026-01-05",
                         leaseId="lease", site="US", expected=1,
                         url="https://example.invalid/list")
        self.row = {"title": " Sample ", "goods_id": 123}
        self.token = secrets.token_hex(32)

    def test_normalization(self):
        rows = bridge.normalize_temu_items([
            {"title": "  Item ", "url": "/item-g-123.html", "price": "$12.49", "listPrice": 10,
             "sold": "1.2K+ sold", "image": "javascript:bad", "rating": "4.5"},
            self.row,
            {"title": "2", "link": "/demo?goods_id=456", "salesTip": "100K+ sold", "page": 9},
            {"title": "3", "externalId": "789", "sold": "348 sold", "page": 9},
            {"title": "4", "goodsId": 999, "page": 10},
        ], 3, "https://example.invalid")
        self.assertEqual([r["externalId"] for r in rows], ["123", "456", "789"])
        self.assertEqual([r["sold"]["value"] for r in rows], [1200, 100000, 348])
        self.assertEqual(rows[0]["sold"]["precision"], "approx")
        self.assertTrue(rows[1]["sold"]["capped"])
        self.assertEqual(rows[2]["sold"]["precision"], "exact")
        self.assertEqual(rows[0]["price"], {"currency": "USD", "amount": 12.49})
        self.assertIsNone(rows[0]["listPrice"])
        self.assertIsNone(rows[0]["image"])
        self.assertEqual(rows[0]["title"], "Item")
        self.assertEqual(rows[2]["position"], {"page": 2, "index": 1})

    def test_missing_or_invalid_identity(self):
        self.assertFalse(bridge.normalize_temu_items([
            {"title": " ", "goods_id": 1}, {"title": "missing"},
            {"externalId": "x" * 65, "title": "too long"}], 2))
        rows = bridge.normalize_temu_items([dict(self.row, url="https://a@market.invalid/item")], 1)
        self.assertEqual(rows[0]["url"], "https://market.invalid/item")

    def test_plain_http_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "configuration"):
            bridge.claim_temu_task("http://example.invalid", self.token)

    def test_one_identical_replay_on_read_timeout(self):
        responses = [{"expiresAt": "later"}, bridge._ReadTimeout(), {"ok": True}]
        with patch.object(bridge, "_post", side_effect=responses) as send:
            result = bridge.submit_temu_task("unused", self.token, self.task, [self.row])
            self.assertTrue(result["ok"])
            self.assertEqual(send.call_count, 3)
            self.assertTrue(send.call_args_list[1] == send.call_args_list[2])

    def test_no_http_error_replay(self):
        with patch.object(bridge, "_post", side_effect=[{"expiresAt": "later"}, RuntimeError("HTTP 409")]) as send:
            with self.assertRaises(RuntimeError):
                bridge.submit_temu_task("unused", self.token, self.task, [self.row])
            self.assertEqual(send.call_count, 2)

    def test_expired_heartbeat_fences_submit(self):
        with patch.object(bridge, "_post", side_effect=RuntimeError("HTTP 409")) as send:
            with self.assertRaises(RuntimeError):
                bridge.heartbeat_temu_task("unused", self.token, self.task)
            with self.assertRaises(RuntimeError):
                bridge.submit_temu_task("unused", self.token, self.task, [self.row])
            self.assertTrue(self.task["invalid"])
            self.assertEqual(send.call_count, 1)

    def test_short_list_requires_end_and_minimum(self):
        self.task["expected"] = 30
        for size, ended, accepted in [(5, True, False), (22, False, False), (22, True, True)]:
            rows = [dict(self.row, goods_id=str(i)) for i in range(size)]
            with patch.object(bridge, "_post", side_effect=[{"expiresAt": "later"}, {"ok": True}]) as send:
                result = bridge.submit_temu_task("unused", self.token, self.task, rows, list_exhausted=ended)
                self.assertEqual(result["ok"], accepted)
                self.assertEqual(send.call_args.args[2], "ingest" if accepted else "fail")
                if accepted:
                    self.assertTrue(send.call_args.args[3]["exhausted"])
