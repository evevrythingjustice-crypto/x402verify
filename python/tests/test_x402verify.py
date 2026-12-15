"""Tests for x402verify. They use a small local stand-in for the service; nothing leaves this machine.

    python -m unittest discover -s tests
"""

import asyncio
import json
import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import x402verify  # noqa: E402
from x402verify import DoNotPay, check, check_before_paying  # noqa: E402

HEADER = "eyJ4NDAyVmVyc2lvbiI6Mn0="


class FakeService(BaseHTTPRequestHandler):
    reply = (200, {"verdict": "match"})
    seen = []

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        FakeService.seen.append((self.path, dict(self.headers), json.loads(self.rfile.read(length))))
        status, body = FakeService.reply
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


class Response:
    """Looks like an httpx or requests response."""

    def __init__(self, status=402, headers=None, body=None, url="https://api.example.com/search", method="POST"):
        self.status_code = status
        self.headers = headers if headers is not None else {"PAYMENT-REQUIRED": HEADER}
        self.url = url
        self.request = type("Request", (), {"method": method})()
        self._body = body

    def json(self):
        if self._body is None:
            raise ValueError("no json")
        return self._body


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), FakeService)
        cls.service = "http://127.0.0.1:%d" % cls.server.server_port
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        FakeService.seen = []

    def reply(self, body, status=200):
        FakeService.reply = (status, body)


class Verdicts(Base):
    def test_match_pays(self):
        self.reply({"verdict": "match", "check_id": 7, "differences": []})
        answer = check_before_paying(Response(), service=self.service)
        self.assertTrue(answer.pay and answer.verified)
        self.assertEqual((answer.verdict, answer.check_id), ("match", 7))

    def test_differs_stops(self):
        self.reply({"verdict": "differs", "differences": ["pay_to"], "recheck": {"status": "confirmed"}})
        with self.assertRaises(DoNotPay) as stop:
            check_before_paying(Response(), service=self.service)
        answer = stop.exception.answer
        self.assertFalse(answer.pay or answer.verified)
        self.assertEqual(answer.differences, ("pay_to",))
        self.assertIn("payment address", answer.reason)
        self.assertIn("Only this client", str(stop.exception))

    def test_dns_declaration_mismatch_stops(self):
        self.reply({"verdict": "differs", "differences": ["dns_payto"], "dns": {"status": "mismatch"}})
        with self.assertRaises(DoNotPay) as stop:
            check_before_paying(Response(), service=self.service)
        self.assertIn("signed DNS declaration", str(stop.exception))

    def test_differs_without_a_second_look_still_stops(self):
        for status in ("inconclusive", "skipped"):
            self.reply({"verdict": "differs", "differences": None, "recheck": {"status": status}})
            with self.assertRaises(DoNotPay) as stop:
                check_before_paying(Response(), service=self.service)
            self.assertIn("could not take a second look", stop.exception.answer.reason)

    def test_changed_address_stops(self):
        self.reply({"verdict": "changed", "differences": ["pay_to"], "recheck": {"status": "matches_live", "caution": True}})
        with self.assertRaises(DoNotPay) as stop:
            check_before_paying(Response(), service=self.service)
        self.assertTrue(stop.exception.answer.caution)

    def test_changed_price_pays_unless_told_otherwise(self):
        self.reply({"verdict": "changed", "differences": ["price"], "recheck": {"status": "matches_live", "caution": False}})
        answer = check_before_paying(Response(), service=self.service)
        self.assertTrue(answer.pay and answer.verified and not answer.caution)
        self.assertIn("price", answer.reason)
        with self.assertRaises(DoNotPay):
            check_before_paying(Response(), service=self.service, allow_changed_price=False)

    def test_no_record_pays_unverified_unless_strict(self):
        for verdict in ("unverifiable", "no_reference", "unknown_target"):
            self.reply({"verdict": verdict})
            answer = check_before_paying(Response(), service=self.service)
            self.assertTrue(answer.pay)
            self.assertFalse(answer.verified)
            with self.assertRaises(DoNotPay):
                check_before_paying(Response(), service=self.service, strict=True)

    def test_a_verdict_from_the_future_is_not_trusted(self):
        self.reply({"verdict": "something_new"})
        self.assertFalse(check_before_paying(Response(), service=self.service).verified)
        with self.assertRaises(DoNotPay):
            check_before_paying(Response(), service=self.service, strict=True)

    def test_check_never_raises_do_not_pay(self):
        self.reply({"verdict": "differs", "differences": ["price"]})
        answer = check("https://api.example.com/x", "get", payment_required_header=HEADER, service=self.service)
        self.assertFalse(answer.pay)
        self.assertEqual(FakeService.seen[0][2]["method"], "GET")


class WhenTheServiceIsNoHelp(Base):
    def assert_not_checked(self, words, **options):
        answer = check_before_paying(Response(), service=options.pop("service", self.service), **options)
        self.assertEqual(answer.verdict, "not_checked")
        self.assertTrue(answer.pay)
        self.assertFalse(answer.verified)
        self.assertIn(words, answer.reason)

    def test_errors_do_not_stop_a_payment_unless_strict(self):
        for status, body, words in ((500, {"detail": "x"}, "HTTP 500"), (503, b"down", "HTTP 503"),
                                    (429, {"detail": "slow"}, "limiting requests"),
                                    (400, {"detail": "no readable payment option in the request"}, "no readable payment option"),
                                    (200, b"<html>", "does not understand"), (200, {"hello": 1}, "does not understand"),
                                    (200, [1, 2], "does not understand")):
            self.reply(body, status)
            self.assert_not_checked(words)
            with self.assertRaises(DoNotPay):
                check_before_paying(Response(), service=self.service, strict=True)

    def test_unreachable(self):
        self.assert_not_checked("could not be reached", service="http://127.0.0.1:9", timeout=2)
        with self.assertRaises(DoNotPay):
            check_before_paying(Response(), service="http://127.0.0.1:9", timeout=2, strict=True)

    def test_slow_service_times_out(self):
        slow = HTTPServer(("127.0.0.1", 0), type("Slow", (BaseHTTPRequestHandler,), {
            "do_POST": lambda handler: __import__("time").sleep(3), "log_message": lambda *a: None}))
        threading.Thread(target=slow.serve_forever, daemon=True).start()
        try:
            self.assert_not_checked("could not be reached", service="http://127.0.0.1:%d" % slow.server_port, timeout=0.5)
        finally:
            slow.shutdown()
            slow.server_close()


class WhatIsSent(Base):
    def test_header_from_the_response(self):
        self.reply({"verdict": "match"})
        check_before_paying(Response(headers={"payment-required": HEADER}), service=self.service)
        path, headers, body = FakeService.seen[0]
        self.assertEqual(path, "/v1/x402/check")
        self.assertEqual(body, {"url": "https://api.example.com/search", "method": "POST", "payment_required_header": HEADER})
        self.assertTrue(headers["User-Agent"].startswith("x402verify/"))

    def test_json_body_when_there_is_no_header(self):
        self.reply({"verdict": "match"})
        requirement = {"x402Version": 1, "accepts": [{"payTo": "0xabc", "maxAmountRequired": "1000"}]}
        check_before_paying(Response(headers={}, body=requirement, method="GET"), service=self.service)
        self.assertEqual(FakeService.seen[0][2], {"url": "https://api.example.com/search", "method": "GET", "payment_required": requirement})

    def test_your_own_values_win(self):
        self.reply({"verdict": "match"})
        offer = {"pay_to": "0xabc", "amount": "1000", "asset": "0xdef", "network": "eip155:8453"}
        check_before_paying(url="https://api.example.com/a", method="post", offer=offer, service=self.service)
        self.assertEqual(FakeService.seen[0][2], {"url": "https://api.example.com/a", "method": "POST", "offer": offer})

    def test_aiohttp_style_response(self):
        self.reply({"verdict": "match"})

        class Aio:
            status, method, url = 402, "POST", "https://api.example.com/aio"
            headers = {"PAYMENT-REQUIRED": HEADER}

            async def json(self):
                return {}
        check_before_paying(Aio(), service=self.service)
        self.assertEqual(FakeService.seen[0][2]["url"], "https://api.example.com/aio")

    def test_not_a_402_is_left_alone(self):
        self.assertIsNone(check_before_paying(Response(status=200), service=self.service))
        self.assertEqual(FakeService.seen, [])

    def test_402_without_a_requirement(self):
        answer = check_before_paying(Response(headers={}, body={"error": "pay"}), service=self.service)
        self.assertEqual((answer.verdict, answer.pay, answer.verified), ("not_checked", True, False))
        with self.assertRaises(DoNotPay):
            check_before_paying(Response(headers={}), service=self.service, strict=True)
        self.assertEqual(FakeService.seen, [])

    def test_bad_arguments(self):
        with self.assertRaises(ValueError):
            check("https://api.example.com/x", service=self.service)
        with self.assertRaises(ValueError):
            check("", payment_required_header=HEADER, service=self.service)
        for service in ("http://example.com", "ftp://example.com", "verify.micropay.kr", "https://"):
            with self.assertRaises(ValueError):
                check("https://api.example.com/x", payment_required_header=HEADER, service=service)
        self.assertEqual(FakeService.seen, [])

    def test_async(self):
        self.reply({"verdict": "differs", "differences": ["pay_to"]})

        async def go():
            await x402verify.acheck_before_paying(Response(), service=self.service)
        with self.assertRaises(DoNotPay):
            asyncio.run(go())

    def test_command_line(self):
        self.reply({"verdict": "match"})
        self.assertEqual(x402verify._main(["https://api.example.com/x", HEADER, "--service", self.service]), 0)
        self.reply({"verdict": "differs"})
        self.assertEqual(x402verify._main(["https://api.example.com/x", HEADER, "--service", self.service]), 1)


if __name__ == "__main__":
    unittest.main()


# ---------------------------------------------------------------- confirm_payment: what is paid must be what was checked

import base64 as _b64  # noqa: E402
from x402verify import confirm_payment  # noqa: E402

PAY_TO = "0x4afb9dA520f940f468705247cc4B88b3B87bC52b"
USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
REQ = {"scheme": "exact", "network": "eip155:8453", "amount": "50000", "asset": USDC, "payTo": PAY_TO,
       "maxTimeoutSeconds": 60}


def header_of(obj):
    return _b64.b64encode(json.dumps(obj).encode()).decode()


def v2_payment(req=REQ, to=None, value=None):
    return {"x402Version": 2, "accepted": dict(req), "payload": {
        "signature": "0x" + "ab" * 65,
        "authorization": {"from": "0x" + "11" * 20, "to": to or req["payTo"], "value": value or req["amount"],
                          "validAfter": "0", "validBefore": "9999999999", "nonce": "0x" + "22" * 32}}}


class ConfirmPayment(Base):
    def checked(self, verdict="match", accepts=(REQ,), **kw):
        self.reply({"verdict": verdict, "differences": []})
        header = header_of({"x402Version": 2, "accepts": list(accepts)})
        return check_before_paying(Response(headers={"PAYMENT-REQUIRED": header}), service=self.service, **kw)

    def test_the_checked_payment_goes_through(self):
        answer = self.checked()
        self.assertEqual(answer.offers[0]["pay_to"], PAY_TO.lower())
        self.assertEqual(confirm_payment(answer, v2_payment())["amount"], "50000")
        self.assertEqual(confirm_payment(answer, header_of(v2_payment()))["pay_to"], PAY_TO.lower())  # header form
        self.assertTrue(confirm_payment(answer, REQ))                       # the requirement itself, before signing

    def test_a_fresh_402_with_another_address_is_refused(self):
        answer = self.checked()
        other = dict(REQ, payTo="0x" + "9" * 40)
        with self.assertRaises(DoNotPay) as stop:
            confirm_payment(answer, v2_payment(other))
        self.assertEqual(stop.exception.answer.verdict, "not_matching")
        self.assertIn("not one that was checked", stop.exception.answer.reason)

    def test_amount_asset_network_must_match(self):
        answer = self.checked()
        for change in ({"amount": "50001"}, {"asset": "0x" + "c" * 40}, {"network": "eip155:84532"}):
            with self.assertRaises(DoNotPay):
                confirm_payment(answer, v2_payment(dict(REQ, **change)))

    def test_signed_transfer_must_go_where_the_requirement_says(self):
        answer = self.checked()
        with self.assertRaises(DoNotPay):
            confirm_payment(answer, v2_payment(to="0x" + "9" * 40))       # accepted looks right, transfer does not
        with self.assertRaises(DoNotPay):
            confirm_payment(answer, v2_payment(value="50001"))

    def test_version_1_payment_and_network_names(self):
        v1_req = {"scheme": "exact", "network": "base", "maxAmountRequired": "50000", "asset": USDC, "payTo": PAY_TO}
        self.reply({"verdict": "match"})
        answer = check_before_paying(Response(headers={}, body={"x402Version": 1, "accepts": [v1_req]}),
                                     service=self.service)
        v1_payment = {"x402Version": 1, "scheme": "exact", "network": "base",
                      "payload": {"authorization": {"to": PAY_TO, "value": "50000"}}}
        self.assertTrue(confirm_payment(answer, v1_payment))
        self.assertTrue(confirm_payment(answer, v2_payment()))             # eip155:8453 is base
        with self.assertRaises(DoNotPay):
            confirm_payment(answer, dict(v1_payment, network="base-sepolia"))

    def test_one_of_several_checked_options(self):
        second = dict(REQ, network="eip155:84532", amount="1")
        answer = self.checked(accepts=(REQ, second))
        self.assertEqual(confirm_payment(answer, v2_payment(second))["network"], "eip155:84532")

    def test_refuses_when_the_check_said_no_or_nothing_readable(self):
        self.reply({"verdict": "differs", "differences": ["pay_to"]})
        answer = check(Response().url, payment_required_header=header_of({"accepts": [REQ]}), service=self.service)
        with self.assertRaises(DoNotPay):
            confirm_payment(answer, v2_payment())
        answer = self.checked()
        for unreadable in (None, "not base64 !!", {"x402Version": 2}, 5):
            with self.assertRaises(DoNotPay):
                confirm_payment(answer, unreadable)
        with self.assertRaises(TypeError):
            confirm_payment({"verdict": "match"}, v2_payment())

    def test_works_when_the_service_is_unreachable(self):
        answer = check_before_paying(Response(headers={"PAYMENT-REQUIRED": header_of({"accepts": [REQ]})}),
                                     service="http://127.0.0.1:9")
        self.assertEqual(answer.verdict, "not_checked")
        self.assertTrue(confirm_payment(answer, v2_payment()))             # still bound to what the agent saw
        with self.assertRaises(DoNotPay):
            confirm_payment(answer, v2_payment(dict(REQ, payTo="0x" + "9" * 40)))
