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
        self.assertIn("DNS payout record", str(stop.exception))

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


# ---------------------------------------------------------------- MPP (WWW-Authenticate: Payment ...)

import base64  # noqa: E402

from x402verify import check_mpp  # noqa: E402

RECIPIENT = "0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00"
TOKEN = "0x20c000000000000000000000B9537d11c60E8b50"


def b64url(value):
    return base64.urlsafe_b64encode(json.dumps(value, separators=(",", ":"), sort_keys=True).encode()).decode().rstrip("=")


def tempo_request(recipient=RECIPIENT, amount="1000", **details):
    return {"amount": amount, "currency": TOKEN, "recipient": recipient,
            "methodDetails": dict({"chainId": 4217, "feePayer": True}, **details)}


def challenge(request=None, method="tempo", intent="charge", cid="ch1"):
    return 'Payment id="%s", realm="api.example.com", method="%s", intent="%s", expires="2026-12-16T01:00:00Z", request="%s"' % (
        cid, method, intent, b64url(request or tempo_request()))


def credential(request=None, method="tempo", intent="charge", cid="ch1"):
    return {"challenge": {"id": cid, "realm": "api.example.com", "method": method, "intent": intent,
                          "request": b64url(request or tempo_request())},
            "source": "did:pkh:eip155:4217:0xabc", "payload": {"type": "transaction", "signature": "0x02"}}


class Lines(dict):
    """Looks like httpx.Headers: one entry per header line."""

    def get_list(self, name):
        return list(dict.get(self, name.lower(), []))

    def get(self, name, default=None):
        value = dict.get(self, name.lower(), default)
        return ", ".join(value) if isinstance(value, list) else value


class Mpp(Base):
    def mpp_response(self, *challenges, **extra):
        return Response(headers=dict({"WWW-Authenticate": ", ".join(challenges or (challenge(),))}, **extra))

    def test_a_402_with_payment_challenges_is_checked_as_mpp(self):
        self.reply({"verdict": "match", "check_id": 3, "protocol": "mpp", "scope": "endpoint", "price": "same"})
        answer = check_before_paying(self.mpp_response(), service=self.service)
        path, _headers, sent = FakeService.seen[0]
        self.assertEqual(path, "/v1/mpp/check")
        self.assertEqual(sent, {"url": "https://api.example.com/search", "method": "POST", "www_authenticate": [challenge()]})
        self.assertTrue(answer.pay and answer.verified)
        self.assertEqual((answer.protocol, answer.price, answer.scope, answer.check_id), ("mpp", "same", "endpoint", 3))
        self.assertEqual(answer.offers, [{"pay_to": RECIPIENT.lower(), "amount": "1000", "asset": TOKEN.lower(),
                                          "network": "eip155:4217", "scheme": "tempo/charge", "escrow": None, "splits": [],
                                          "roles": []}])
        self.assertIn("same payment address", answer.reason)

    def test_header_lines_are_sent_as_a_list(self):
        self.reply({"verdict": "match", "scope": "endpoint", "price": "same"})
        stripe = challenge({"amount": "500", "currency": "USD", "methodDetails": {"networkId": "profile_1Mq"}}, method="stripe", cid="s1")
        response = Response(headers=Lines({"www-authenticate": ['Bearer realm="x"', challenge(), stripe]}))
        answer = check_before_paying(response, service=self.service)
        self.assertEqual(FakeService.seen[0][2]["www_authenticate"], ['Bearer realm="x"', challenge(), stripe])
        self.assertEqual([offer["scheme"] for offer in answer.offers], ["tempo/charge", "stripe/charge"])
        self.assertEqual(answer.offers[1]["pay_to"], "profile_1Mq")
        self.assertEqual(answer.offers[1]["asset"], "usd")

    def test_price_difference_pays_unless_told_otherwise(self):
        self.reply({"verdict": "match", "scope": "endpoint", "price": "differs"})
        answer = check_before_paying(self.mpp_response(), service=self.service)
        self.assertTrue(answer.pay and answer.verified)
        self.assertEqual(answer.price, "differs")
        self.assertIn("price differs", answer.reason)
        with self.assertRaises(DoNotPay) as stop:
            check_before_paying(self.mpp_response(), service=self.service, allow_price_difference=False)
        self.assertEqual(stop.exception.answer.verdict, "match")

    def test_answer_from_the_same_service(self):
        self.reply({"verdict": "match", "scope": "service", "price": "not_compared", "service": {"status": "known_address"}})
        answer = check_before_paying(self.mpp_response(), service=self.service)
        self.assertTrue(answer.pay and answer.verified)
        self.assertEqual(answer.scope, "service")
        self.assertIn("other endpoints of the same service", answer.reason)

    def test_address_never_seen_on_the_service(self):
        self.reply({"verdict": "unknown_target", "scope": "service", "service": {"status": "new_address"}})
        answer = check_before_paying(self.mpp_response(), service=self.service)
        self.assertTrue(answer.pay)
        self.assertFalse(answer.verified)
        self.assertIn("has not been seen", answer.reason)
        with self.assertRaises(DoNotPay):
            check_before_paying(self.mpp_response(), service=self.service, strict=True)

    def test_differs_and_changed_address_stop(self):
        self.reply({"verdict": "differs", "differences": ["pay_to"], "recheck": {"status": "confirmed"}})
        with self.assertRaises(DoNotPay) as stop:
            check_before_paying(self.mpp_response(), service=self.service)
        self.assertEqual(stop.exception.answer.protocol, "mpp")
        self.assertIn("payment address", str(stop.exception))
        self.reply({"verdict": "differs", "differences": ["pay_to", "dns_payto"]})
        with self.assertRaises(DoNotPay) as stop:
            check_before_paying(self.mpp_response(), service=self.service)
        self.assertIn("DNS payout record", str(stop.exception))
        self.reply({"verdict": "changed", "differences": ["pay_to"], "recheck": {"status": "matches_live", "caution": True}})
        with self.assertRaises(DoNotPay):
            check_before_paying(self.mpp_response(), service=self.service)

    def test_no_record_uses_what_the_service_says(self):
        self.reply({"verdict": "unverifiable", "note": "This payment method does not name a fixed payee."})
        answer = check_before_paying(self.mpp_response(), service=self.service)
        self.assertTrue(answer.pay and not answer.verified)
        self.assertEqual(answer.reason, "This payment method does not name a fixed payee.")
        self.reply({"verdict": "unknown_target"})
        self.assertIn("does not watch", check_before_paying(self.mpp_response(), service=self.service).reason)

    def test_both_protocols_in_one_response(self):
        self.reply({"verdict": "match"})
        both = Response(headers={"PAYMENT-REQUIRED": HEADER, "WWW-Authenticate": challenge()})
        self.assertEqual(check_before_paying(both, service=self.service).protocol, "x402")
        self.assertEqual(FakeService.seen[-1][0], "/v1/x402/check")
        self.assertEqual(check_before_paying(both, service=self.service, protocol="mpp").protocol, "mpp")
        self.assertEqual(FakeService.seen[-1][0], "/v1/mpp/check")
        with self.assertRaises(ValueError):
            check_before_paying(both, service=self.service, protocol="l402")
        answer = check_before_paying(self.mpp_response(), service=self.service, protocol="x402")
        self.assertEqual((answer.verdict, answer.protocol), ("not_checked", "x402"))

    def test_other_schemes_are_not_payment_challenges(self):
        calls = len(FakeService.seen)
        answer = check_before_paying(Response(headers={"WWW-Authenticate": 'Bearer realm="api", L402 macaroon="abc", invoice="lnbc1"'}),
                                     service=self.service)
        self.assertEqual(answer.verdict, "not_checked")
        self.assertEqual(len(FakeService.seen), calls)

    def test_a_challenge_with_a_repeated_parameter_is_not_read(self):
        twice = challenge() + ', request="%s"' % b64url(tempo_request(recipient="0x" + "9" * 40))
        self.assertEqual(x402verify._mpp_offers_of(twice), [])
        self.assertEqual(len(x402verify._mpp_offers_of([twice, challenge(cid="ok")])), 1)
        # the service is still asked about a response whose only challenge cannot be read, and its answer decides
        self.reply({"verdict": "differs", "differences": ["unreadable"], "submitted": {"offers": [], "unread": ["tempo/charge"]}})
        with self.assertRaises(DoNotPay) as stop:
            check_before_paying(Response(headers={"WWW-Authenticate": twice}), service=self.service)
        self.assertEqual(FakeService.seen[-1][2]["www_authenticate"], [twice])
        self.assertEqual(stop.exception.answer.offers, [])
        self.reply({"verdict": "unknown_target", "submitted": {"offers": [], "unread": ["tempo/charge"]}})
        answer = check_before_paying(Response(headers={"WWW-Authenticate": twice}), service=self.service)
        self.assertTrue(answer.pay and not answer.verified)
        with self.assertRaises(DoNotPay):
            confirm_payment(answer, credential(tempo_request(recipient="0x" + "9" * 40)))   # nothing readable was checked
        with self.assertRaises(DoNotPay):
            check_before_paying(Response(headers={"WWW-Authenticate": twice}), service=self.service, strict=True)

    def test_check_mpp_by_hand(self):
        self.reply({"verdict": "match", "scope": "endpoint", "price": "same"})
        answer = check_mpp("https://api.example.com/x", www_authenticate=challenge(), service=self.service)
        self.assertEqual(FakeService.seen[-1][2], {"url": "https://api.example.com/x", "method": "GET", "www_authenticate": challenge()})
        self.assertTrue(answer.pay)
        offer = {"method": "tempo", "pay_to": RECIPIENT, "asset": TOKEN, "network": "eip155:4217", "amount": 1000}
        answer = check_mpp("https://api.example.com/x", "post", offer=offer, service=self.service)
        self.assertEqual(FakeService.seen[-1][2], {"url": "https://api.example.com/x", "method": "POST", "offer": offer})
        self.assertEqual(answer.offers[0]["pay_to"], RECIPIENT.lower())
        self.assertTrue(confirm_payment(answer, credential()))
        with self.assertRaises(ValueError):
            check_mpp("https://api.example.com/x", service=self.service)
        with self.assertRaises(ValueError):
            check_mpp("", www_authenticate=challenge(), service=self.service)

    def test_service_trouble_is_not_a_verdict(self):
        answer = check_mpp("https://api.example.com/x", www_authenticate=challenge(), service="http://127.0.0.1:9")
        self.assertEqual((answer.verdict, answer.protocol, answer.pay, answer.verified), ("not_checked", "mpp", True, False))
        self.assertTrue(confirm_payment(answer, credential()))               # still bound to what the agent saw
        self.reply({"detail": "no readable Payment challenge in the request"}, status=400)
        answer = check_mpp("https://api.example.com/x", www_authenticate=challenge(), service=self.service, strict=True)
        self.assertFalse(answer.pay)
        self.assertIn("could not read", answer.reason)

    def checked(self, *challenges):
        self.reply({"verdict": "match", "scope": "endpoint", "price": "same"})
        return check_before_paying(self.mpp_response(*challenges), service=self.service)

    def test_confirm_payment_matches_the_echoed_challenge(self):
        answer = self.checked()
        self.assertEqual(confirm_payment(answer, credential())["pay_to"], RECIPIENT.lower())
        as_text = b64url(credential())
        self.assertTrue(confirm_payment(answer, as_text))
        self.assertTrue(confirm_payment(answer, "Payment " + as_text))
        self.assertTrue(confirm_payment(answer, ("payment  " + as_text).encode()))
        # a fresh challenge with the same terms (new id, new order number) is the same payment
        fresh = dict(tempo_request(), externalId="order-2", description="again")
        self.assertTrue(confirm_payment(answer, credential(fresh, cid="ch2")))

    def test_confirm_payment_refuses_another_destination(self):
        answer = self.checked()
        for other in (tempo_request(recipient="0x" + "9" * 40), tempo_request(amount="1001"), tempo_request(chainId=1),
                      dict(tempo_request(), currency="0x" + "5" * 40), tempo_request(splits=[{"amount": "1", "recipient": "0x" + "9" * 40}])):
            with self.assertRaises(DoNotPay) as stop:
                confirm_payment(answer, credential(other))
            self.assertEqual((stop.exception.answer.verdict, stop.exception.answer.protocol), ("not_matching", "mpp"))
        with self.assertRaises(DoNotPay):
            confirm_payment(answer, credential(intent="session"))
        with self.assertRaises(DoNotPay):
            confirm_payment(answer, credential(method="evm"))
        for unreadable in (None, "Payment !!!", {"challenge": {"method": "tempo"}}, 7, {"payload": {}}):
            with self.assertRaises(DoNotPay):
                confirm_payment(answer, unreadable)

    def test_confirm_payment_with_sessions_and_splits(self):
        session = dict(tempo_request(amount="25"), methodDetails={"chainId": 4217, "escrowContract": "0x" + "E" * 40})
        split = tempo_request(splits=[{"amount": "50", "recipient": "0x" + "A" * 40, "memo": "fee"}])
        answer = self.checked(challenge(session, intent="session", cid="s"), challenge(split, cid="p"))
        self.assertEqual(answer.offers[0]["escrow"], "0x" + "e" * 40)
        self.assertEqual(answer.offers[1]["splits"], [["0x" + "a" * 40, "50"]])
        self.assertTrue(confirm_payment(answer, credential(session, intent="session")))
        self.assertTrue(confirm_payment(answer, credential(split)))
        with self.assertRaises(DoNotPay):
            confirm_payment(answer, credential(dict(session, methodDetails={"chainId": 4217, "escrowContract": "0x" + "6" * 40}), intent="session"))
        with self.assertRaises(DoNotPay):
            confirm_payment(answer, credential())                            # the same payment without the split

    def test_an_x402_answer_does_not_confirm_an_mpp_credential(self):
        self.reply({"verdict": "match"})
        answer = check_before_paying(Response(headers={"PAYMENT-REQUIRED": header_of({"accepts": [REQ]})}), service=self.service)
        with self.assertRaises(DoNotPay):
            confirm_payment(answer, credential())

    def test_command_line(self):
        self.reply({"verdict": "match", "scope": "endpoint", "price": "same"})
        self.assertEqual(x402verify._main(["https://api.example.com/x", challenge(), "--mpp", "--service", self.service]), 0)
        self.assertEqual(FakeService.seen[-1][0], "/v1/mpp/check")
        self.reply({"verdict": "differs", "differences": ["pay_to"]})
        self.assertEqual(x402verify._main(["https://api.example.com/x", challenge(), "--mpp", "--service", self.service]), 1)

    def test_addresses_that_get_a_say_over_the_money_are_part_of_the_option(self):
        permit2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3"
        evm = {"amount": "5", "currency": TOKEN, "recipient": RECIPIENT, "methodDetails": {"chainId": 8453, "permit2Address": permit2}}
        session = dict(tempo_request(amount="25"), methodDetails={"chainId": 4217, "escrowContract": "0x" + "E" * 40,
                                                                  "operator": "0x" + "C" * 40})
        answer = self.checked(challenge(evm, method="evm", cid="e"), challenge(session, intent="session", cid="s"))
        self.assertEqual(answer.offers[0]["roles"], [["permit2", permit2.lower()]])
        self.assertEqual(answer.offers[1]["roles"], [["operator", "0x" + "c" * 40]])
        self.assertTrue(confirm_payment(answer, credential(evm, method="evm")))
        other = dict(evm, methodDetails={"chainId": 8453, "permit2Address": "0x" + "9" * 40})
        with self.assertRaises(DoNotPay):
            confirm_payment(answer, credential(other, method="evm"))        # another contract would get the approval
        with self.assertRaises(DoNotPay):
            confirm_payment(answer, credential(dict(evm, methodDetails={"chainId": 8453}), method="evm"))
        swapped = dict(session, methodDetails=dict(session["methodDetails"], operator="0x" + "9" * 40))
        with self.assertRaises(DoNotPay):
            confirm_payment(answer, credential(swapped, intent="session"))
        unset = dict(session, methodDetails=dict(session["methodDetails"], operator="0x" + "0" * 40))
        self.assertEqual(x402verify._mpp_offers_of(challenge(unset, intent="session"))[0]["roles"], [])   # zero address: none
        shares = {"amount": "1", "currency": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "recipient": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
                  "methodDetails": {"network": "mainnet", "channelProgram": "Chan1111111111111111111111111111111111111111",
                                    "distributionSplits": [{"recipient": "Fee11111111111111111111111111111111111111111", "shareBps": 2500}]}}
        read = x402verify._mpp_offers_of(challenge(shares, method="solana", intent="session"))[0]
        self.assertEqual((read["network"], read["escrow"], read["splits"]),
                         ("solana:mainnet", "Chan1111111111111111111111111111111111111111", [["Fee11111111111111111111111111111111111111111", ""]]))

    def test_reads_what_the_service_reads_and_nothing_else(self):
        read = x402verify._mpp_offers_of
        stripe = {"amount": "500", "currency": "USD", "methodDetails": {"networkId": "profile_1Mq", "livemode": False}}
        self.assertEqual(read(challenge(stripe, method="stripe"))[0]["network"], "stripe:test")
        usdc = {"amount": "7", "currency": TOKEN, "recipient": RECIPIENT, "methodDetails": {"type": "evm", "evm": {"chainId": 8453}}}
        self.assertEqual(read(challenge(usdc, method="usdc"))[0]["network"], "eip155:8453")
        lightning = {"amount": "100", "currency": "sat", "recipient": "x", "methodDetails": {"invoice": "lnbc1", "network": "mainnet"}}
        self.assertEqual([(o["pay_to"], o["network"]) for o in read(challenge(lightning, method="lightning"))], [(None, "lightning:mainnet")])
        self.assertEqual(read(challenge(dict(tempo_request(), amount="001.50")))[0]["amount"], "1.5")
        self.assertEqual(read(challenge(dict(tempo_request(), amount=1000)))[0]["amount"], "1000")
        self.assertEqual(read(challenge({"amount": "1", "currency": TOKEN, "recipient": RECIPIENT}))[0]["network"], "tempo")   # no chain named: none assumed
        twice = base64.urlsafe_b64encode(b'{"amount":"1","currency":"%s","recipient":"0x%s","recipient":"%s"}'
                                         % (TOKEN.encode(), b"9" * 40, RECIPIENT.encode())).decode().rstrip("=")
        unreadable = {
            "method in capitals": challenge(method="Tempo"),
            "no id": challenge().replace('id="ch1", ', ""),
            "no realm": challenge().replace('realm="api.example.com", ', ""),
            "details not an object": challenge(dict(tempo_request(), methodDetails=[1])),
            "amount with an exponent": challenge(dict(tempo_request(), amount="1e3")),
            "negative amount": challenge(dict(tempo_request(), amount=-5)),
            "no currency": challenge({"amount": "1", "recipient": RECIPIENT}),
            "empty splits": challenge(tempo_request(splits=[])),
            "split without an amount": challenge(tempo_request(splits=[{"recipient": RECIPIENT}])),
            "operator that is not text": challenge(tempo_request(operator=["0x" + "9" * 40])),
            "escrow that is not text": challenge(dict(tempo_request(), methodDetails={"escrowContract": 5}), intent="session"),
            "a key named twice": 'Payment id="a", realm="r", method="tempo", intent="charge", request="%s"' % twice,
            "not base64": 'Payment id="a", realm="r", method="tempo", intent="charge", request="e30$"',
            "NaN": 'Payment id="a", realm="r", method="tempo", intent="charge", request="%s"'
                   % base64.urlsafe_b64encode(b'{"amount":"1","currency":"x","n":NaN}').decode().rstrip("="),
            "nested too deep": 'Payment id="a", realm="r", method="tempo", intent="charge", request="%s"'
                               % base64.urlsafe_b64encode(b"[" * 9000).decode().rstrip("="),
        }
        for name, header in unreadable.items():
            self.assertEqual(read(header), [], name)
        self.assertEqual(len(read([challenge(), challenge(cid="again")])), 1)          # the same option twice is one option
        simple = read(None, [{"method": "stripe", "pay_to": "profile_1Mq", "asset": "USD", "network": "stripe:live"},
                             {"method": "Tempo", "pay_to": RECIPIENT, "asset": TOKEN, "network": "eip155:4217"},
                             {"method": "tempo", "pay_to": RECIPIENT, "asset": TOKEN}, "x"])
        self.assertEqual([(o["scheme"], o["asset"], o["amount"]) for o in simple], [("stripe/charge", "usd", None)])
        deep = base64.b64encode(b"[" * 30000).decode()
        answer = check_before_paying(Response(headers={"PAYMENT-REQUIRED": deep}), service="http://127.0.0.1:9")
        self.assertEqual(answer.verdict, "not_checked")                                # and no crash

    def test_strict_confirms_only_what_the_service_vouched_for(self):
        card = {"amount": "4999", "currency": "usd", "methodDetails": {"acceptedNetworks": ["visa"], "merchantName": "Acme"}}
        mine = {"method": "tempo", "intent": "charge", "network": "eip155:4217", "asset": TOKEN.lower(),
                "pay_to": RECIPIENT.lower(), "amount": "1000", "escrow": None, "splits": [], "roles": []}
        theirs = {"method": "card", "intent": "charge", "network": "card", "asset": "usd", "pay_to": None,
                  "amount": "4999", "escrow": None, "splits": [], "roles": []}
        body = {"verdict": "match", "scope": "endpoint", "price": "same",
                "submitted": {"offers": [theirs, mine], "unreadable_challenges": False, "not_compared": ["card/charge"]}}
        response = self.mpp_response(challenge(), challenge(card, method="card", cid="c"))
        self.reply(body)
        loose = check_before_paying(response, service=self.service)
        self.assertEqual([o["scheme"] for o in loose.offers], ["tempo/charge", "card/charge"])
        self.assertTrue(confirm_payment(loose, credential(card, method="card")))      # seen by the agent, not verified
        strict = check_before_paying(response, service=self.service, strict=True)
        self.assertEqual([o["scheme"] for o in strict.offers], ["tempo/charge"])
        self.assertTrue(confirm_payment(strict, credential()))
        with self.assertRaises(DoNotPay):
            confirm_payment(strict, credential(card, method="card"))
        # an option the service did not read at all is not confirmed either
        self.reply(dict(body, submitted={"offers": [mine], "unreadable_challenges": True, "not_compared": []}))
        extra = tempo_request(recipient="0x" + "9" * 40)
        strict = check_before_paying(self.mpp_response(challenge(), challenge(extra, cid="x")), service=self.service, strict=True)
        self.assertEqual([o["pay_to"] for o in strict.offers], [RECIPIENT.lower()])
        with self.assertRaises(DoNotPay):
            confirm_payment(strict, credential(extra))
        # a service answer without the list changes nothing
        self.reply({"verdict": "match", "scope": "endpoint", "price": "same"})
        self.assertEqual(len(check_before_paying(response, service=self.service, strict=True).offers), 2)

    def test_a_challenge_the_service_cannot_read_stops_the_payment(self):
        self.reply({"verdict": "differs", "differences": ["unreadable"], "recheck": {"status": "confirmed"},
                    "submitted": {"offers": [], "unread": ["tempo/charge"]}})
        with self.assertRaises(DoNotPay) as stop:
            check_before_paying(self.mpp_response(), service=self.service)
        self.assertIn("a Payment challenge the service cannot read", str(stop.exception))
        self.reply({"verdict": "changed", "differences": ["unreadable"], "recheck": {"status": "matches_live", "caution": True}})
        with self.assertRaises(DoNotPay) as stop:
            check_before_paying(self.mpp_response(), service=self.service)
        self.assertIn("began sending everyone a Payment challenge the service cannot read", str(stop.exception))
        self.reply({"verdict": "unverifiable", "note": "The Payment challenge you were given cannot be read by this service (tempo/charge), so there is nothing to compare."})
        answer = check_before_paying(self.mpp_response(), service=self.service)
        self.assertTrue(answer.pay and not answer.verified)
        self.assertIn("cannot be read by this service", answer.reason)

