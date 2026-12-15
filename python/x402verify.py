"""x402verify: ask x402 Verify before your agent pays.

An x402 seller answers 402 with a payment requirement: pay this amount to this address.
If something between the seller and your agent rewrites that answer, the agent pays a stranger.
x402 Verify keeps what four independent observers on four clouds were asked to pay by the same
endpoint. This module sends the requirement your agent received and tells you whether it is the
one the observers see.

    from x402verify import check_before_paying, DoNotPay

    response = client.post(url, json=body)       # the seller answers 402
    if response.status_code == 402:
        answer = check_before_paying(response)   # raises DoNotPay when the address is not the one on record
        payment = build_payment(...)             # your x402 client picks a requirement and signs it
        confirm_payment(answer, payment)         # raises DoNotPay unless it pays what was checked
        ...                                      # send the payment

confirm_payment closes the gap between checking and signing: if your payer fetched a fresh 402 after
the check, or picked an option that was never checked, the payment is refused before it leaves.

What happens for each answer of the service

    match            same requirement as the observers' record                -> pay
    differs          only your agent was shown this requirement               -> DoNotPay
                     (also when the seller's DNS record does not list the payment address)
    changed          the seller changed it for everyone within the last hour
                       address changed                                        -> DoNotPay
                       only the price or other terms changed                  -> pay  (allow_changed_price=False to stop)
    unverifiable, no_reference, unknown_target
                     the service has no record to compare with                -> pay, answer.verified is False
    (service unreachable, or it could not read the requirement)               -> pay, answer.verified is False

Pass strict=True to raise DoNotPay whenever the requirement could not be verified.

What is sent: the endpoint URL, its method and the payment requirement. Nothing about your agent,
your wallet or the request body. The service is in a test stage and makes no uptime promise, which
is why an unreachable service does not stop a payment unless you ask for strict=True.

No dependencies. Python 3.8+. Works with httpx, requests and aiohttp response objects.
"""

import asyncio
import base64
import binascii
import json
import socket
import urllib.error
import urllib.request
from urllib.parse import urlsplit

__version__ = "0.2.1"
__all__ = ["check", "check_before_paying", "acheck_before_paying", "confirm_payment", "Answer", "DoNotPay",
           "DEFAULT_SERVICE", "__version__"]

DEFAULT_SERVICE = "https://verify.micropay.kr"
DEFAULT_TIMEOUT = 20          # seconds. A second look by the observers can take up to about 10.
_USER_AGENT = "x402verify/%s (+%s)" % (__version__, DEFAULT_SERVICE)
_LOCAL_HOSTS = ("127.0.0.1", "localhost", "::1")
_MAX_ANSWER_BYTES = 2000000
_NO_RECORD = ("unverifiable", "no_reference", "unknown_target")


class DoNotPay(Exception):
    """The payment requirement should not be paid. The full answer is in .answer."""

    def __init__(self, answer):
        super().__init__(answer.reason)
        self.answer = answer


class Answer:
    """What the service said about one payment requirement, and what this module advises.

    verdict      match, differs, changed, unverifiable, no_reference, unknown_target, or not_checked
    pay          True when this module advises paying, with the options you passed
    verified     True only when the observers' record backs the requirement
    reason       one sentence you can log
    differences  what differs or changed: "pay_to", "price", "combination", "outcome", "other"
    caution      True when the payment address changed for everyone within the last hour
    check_id     the service's number for this check, if it answered
    raw          the service's whole answer as a dict (empty when it did not answer)
    offers       the payment options that were checked, read from what you passed
                 [{"pay_to", "amount", "asset", "network", "scheme"}]; confirm_payment compares against these
    """

    __slots__ = ("verdict", "pay", "verified", "reason", "differences", "caution", "check_id", "raw", "offers")

    def __init__(self, verdict, pay, verified, reason, differences=(), caution=False, check_id=None, raw=None,
                 offers=()):
        self.verdict = verdict
        self.pay = pay
        self.verified = verified
        self.reason = reason
        self.differences = tuple(differences or ())
        self.caution = caution
        self.check_id = check_id
        self.raw = raw or {}
        self.offers = list(offers or ())

    def __repr__(self):
        return "Answer(verdict=%r, pay=%r, verified=%r, reason=%r)" % (
            self.verdict, self.pay, self.verified, self.reason)


class _NotChecked(Exception):
    """The service did not give a verdict. The text says why."""


# ---------------------------------------------------------------- talking to the service

def _service_url(service):
    parts = urlsplit(service)
    local = parts.hostname in _LOCAL_HOSTS
    if parts.scheme != "https" and not (parts.scheme == "http" and local):
        raise ValueError("service must be an https URL")
    if not parts.hostname:
        raise ValueError("service must be a URL such as %s" % DEFAULT_SERVICE)
    return service.rstrip("/") + "/v1/x402/check"


def _ask(service, payload, timeout):
    request = urllib.request.Request(
        _service_url(service), data=json.dumps(payload).encode("utf-8"), method="POST",
        headers={"Content-Type": "application/json", "Accept": "application/json", "User-Agent": _USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as reply:
            body = reply.read(_MAX_ANSWER_BYTES + 1)
    except urllib.error.HTTPError as error:
        detail = ""
        try:
            detail = str(json.loads(error.read(20000)).get("detail", ""))[:200]
        except (ValueError, AttributeError, OSError):
            pass
        if error.code == 400:
            raise _NotChecked("the service could not read this requirement (%s)" % (detail or "bad request"))
        if error.code == 429:
            raise _NotChecked("the service is limiting requests from this address")
        raise _NotChecked("the service answered HTTP %d" % error.code)
    except (urllib.error.URLError, socket.timeout, TimeoutError, OSError) as error:
        raise _NotChecked("the service could not be reached (%s)" % error.__class__.__name__)
    if len(body) > _MAX_ANSWER_BYTES:
        raise _NotChecked("the service sent an answer that is too large")
    try:
        answer = json.loads(body)
    except ValueError:
        answer = None
    if not isinstance(answer, dict) or not isinstance(answer.get("verdict"), str):
        raise _NotChecked("the service sent an answer this module does not understand")
    return answer


# ---------------------------------------------------------------- deciding

def _named(differences):
    names = {"pay_to": "payment address", "price": "price", "combination": "address and price together",
             "outcome": "whether payment is asked for at all", "other": "other terms"}
    return ", ".join(names.get(item, item) for item in differences) or "the requirement"


def _decide(raw, allow_changed_price, strict):
    verdict = raw["verdict"]
    differences = [str(item) for item in raw.get("differences") or []]
    recheck = raw.get("recheck") if isinstance(raw.get("recheck"), dict) else {}
    caution = bool(recheck.get("caution"))
    common = dict(differences=differences, caution=caution, check_id=raw.get("check_id"), raw=raw)

    if verdict == "match":
        return Answer(verdict, True, True, "The observers were given the same payment requirement.", **common)
    if verdict == "differs":
        if "dns_payto" in differences:
            return Answer(verdict, False, False,
                          "This payment address is not in the seller's DNS payout record.", **common)
        if "dns_payto_held" in differences:
            return Answer(verdict, False, False, "This payment address was added to the seller's DNS payout "
                          "record less than 72 hours ago.", **common)
        if recheck.get("status") in ("inconclusive", "skipped"):
            reason = ("This requirement differs from the observers' record (%s), and they could not take a "
                      "second look just now." % _named(differences))
        else:
            reason = ("The observers were given a different requirement (%s). Only this client was shown "
                      "this one." % _named(differences))
        return Answer(verdict, False, False, reason, **common)
    if verdict == "changed":
        if caution:
            return Answer(verdict, False, False,
                          "The payment address changed for everyone within the last hour. Confirm it with the "
                          "seller before paying.", **common)
        reason = ("The seller changed %s for everyone within the last hour. The payment address is the one "
                  "on record." % _named(differences))
        return Answer(verdict, bool(allow_changed_price), True, reason, **common)
    if verdict in _NO_RECORD:
        reasons = {
            "unverifiable": "The observers did not agree on this endpoint in the last hour, so there is nothing "
                            "to compare with.",
            "no_reference": "The service watches this endpoint but has no record of it yet.",
            "unknown_target": "The service does not watch this endpoint.",
        }
        return Answer(verdict, not strict, False, reasons[verdict], **common)
    return Answer(verdict, not strict, False, "The service gave an answer this module does not know: %s." % verdict,
                  **common)


# ---------------------------------------------------------------- what exactly was checked, and what is paid

# x402 version 1 names networks; version 2 uses CAIP-2 ids. Both spellings compare equal.
_NETWORKS = {"base": "eip155:8453", "base-sepolia": "eip155:84532", "ethereum": "eip155:1", "polygon": "eip155:137",
             "polygon-amoy": "eip155:80002", "avalanche": "eip155:43114", "avalanche-fuji": "eip155:43113",
             "arbitrum": "eip155:42161", "optimism": "eip155:10"}


def _network(value):
    text = str(value).strip().lower()
    return _NETWORKS.get(text, text)


def _decode(text):
    """A base64 (or base64url) JSON header value as a dict, or None."""
    if not isinstance(text, (str, bytes)):
        return None
    raw = text.encode("ascii", "ignore") if isinstance(text, str) else text
    raw = raw.strip()
    for decoder in (base64.b64decode, base64.urlsafe_b64decode):
        try:
            data = json.loads(decoder(raw + b"=" * (-len(raw) % 4)))
        except (binascii.Error, ValueError):
            continue
        if isinstance(data, dict):
            return data
    return None


def _terms(entry):
    """One payment option in a common shape, or None when it has no address or amount."""
    if not isinstance(entry, dict):
        return None
    pay_to = entry.get("payTo", entry.get("pay_to"))
    amount = entry.get("amount", entry.get("maxAmountRequired"))
    if not pay_to or amount is None:
        return None
    asset, network, scheme = entry.get("asset"), entry.get("network"), entry.get("scheme")
    return {"pay_to": str(pay_to).strip().lower(), "amount": str(amount).strip(),
            "asset": str(asset).strip().lower() if asset else None,
            "network": _network(network) if network else None,
            "scheme": str(scheme).strip().lower() if scheme else None}


def _offers_of(header=None, body=None, offer=None):
    data = _decode(header) if header else (body if isinstance(body, dict) else None)
    entries = data.get("accepts") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        entries = offer if isinstance(offer, list) else ([offer] if offer is not None else [])
    return [terms for terms in (_terms(entry) for entry in entries) if terms]


def _payment_terms(payment):
    """What a payment pays, from a signed x402 payment (dict or header value) or the chosen requirement."""
    if isinstance(payment, (str, bytes)):
        payment = _decode(payment)
    if not isinstance(payment, dict):
        return None
    inner = payment.get("payload") if isinstance(payment.get("payload"), dict) else {}
    auth = inner.get("authorization") if isinstance(inner.get("authorization"), dict) else None
    if isinstance(payment.get("accepted"), dict):               # x402 version 2 payment
        terms = _terms(payment["accepted"])
    elif auth is not None:                                      # x402 version 1 payment
        terms = _terms({"payTo": auth.get("to"), "amount": auth.get("value"),
                        "network": payment.get("network"), "scheme": payment.get("scheme")})
    else:                                                       # the requirement you are about to sign
        terms = _terms(payment)
    if terms is not None and auth is not None:
        terms["auth_to"] = str(auth.get("to") or "").strip().lower()
        terms["auth_value"] = str(auth.get("value") or "").strip()
    return terms


def _pays(offer, terms):
    if offer["pay_to"] != terms["pay_to"] or offer["amount"] != terms["amount"]:
        return False
    for field in ("asset", "network", "scheme"):
        if offer[field] and terms[field] and offer[field] != terms[field]:
            return False
    if "auth_to" in terms:                      # the signed transfer itself must go to the same place
        if terms["auth_to"] != offer["pay_to"]:
            return False
        try:
            value, limit = int(terms["auth_value"]), int(offer["amount"])
        except ValueError:
            return False
        exact = (offer["scheme"] or terms["scheme"] or "exact") == "exact"
        if (value != limit) if exact else not (0 < value <= limit):
            return False
    return True


def confirm_payment(answer, payment):
    """Call right before your agent sends a payment. Returns the checked option it pays, or raises DoNotPay.

    answer   what check_before_paying (or check) returned for this 402
    payment  the signed x402 payment (dict, or the PAYMENT-SIGNATURE / X-PAYMENT header value),
             or the payment requirement you are about to sign

    Refuses when the check advised not to pay, or when the payment does not pay exactly one of the
    options that were checked: a different address, amount, asset or network, or a transfer signed
    to somewhere else. This is what keeps a fresh 402 fetched after the check from being paid unseen.
    """
    if not isinstance(answer, Answer):
        raise TypeError("answer must be what check_before_paying or check returned")
    if not answer.pay:
        raise DoNotPay(answer)
    terms = _payment_terms(payment)
    if terms is not None:
        for offer in answer.offers:
            if _pays(offer, terms):
                return dict(offer)
    reason = ("This payment is not one that was checked: it pays a different address, amount, asset or network "
              "than the requirement x402 Verify looked at." if terms is not None
              else "This payment could not be read, so it cannot be matched to what was checked.")
    raise DoNotPay(Answer("not_matching", False, False, reason, check_id=answer.check_id, raw=answer.raw,
                          offers=answer.offers))


def check(url, method="GET", payment_required_header=None, payment_required=None, offer=None,
          service=DEFAULT_SERVICE, timeout=DEFAULT_TIMEOUT, allow_changed_price=True, strict=False):
    """Ask the service about one payment requirement and return an Answer. Never raises DoNotPay.

    url, method               the endpoint your agent called
    payment_required_header   the PAYMENT-REQUIRED header value, as received
    payment_required          or the 402 JSON body, as a dict
    offer                     or just the option you are about to pay:
                              {"pay_to": ..., "amount": ..., "asset": ..., "network": ...}
    """
    if not isinstance(url, str) or not url:
        raise ValueError("url is required")
    payload = {"url": url, "method": str(method or "GET").upper()}
    if payment_required_header:
        payload["payment_required_header"] = str(payment_required_header)
    elif isinstance(payment_required, dict):
        payload["payment_required"] = payment_required
    elif offer is not None:
        payload["offer"] = offer
    else:
        raise ValueError("pass payment_required_header, payment_required or offer")
    _service_url(service)
    offers = _offers_of(payment_required_header, payment_required, offer)
    try:
        raw = _ask(service, payload, timeout)
    except _NotChecked as problem:
        return Answer("not_checked", not strict, False, "Not checked: %s." % problem, offers=offers)
    answer = _decide(raw, allow_changed_price, strict)
    answer.offers = offers
    return answer


def _read_response(response):
    """Pull the URL, method and payment requirement out of an httpx, requests or aiohttp response."""
    status = getattr(response, "status_code", None)
    if status is None:
        status = getattr(response, "status", None)
    request = getattr(response, "request", None)
    method = getattr(request, "method", None) or getattr(response, "method", None) or "GET"
    headers = getattr(response, "headers", None) or {}
    header = headers.get("PAYMENT-REQUIRED") or headers.get("payment-required")
    body = None
    if not header and callable(getattr(response, "json", None)):
        try:
            body = response.json()
        except Exception:        # not JSON: there is simply no body to send
            body = None
        if asyncio.iscoroutine(body):      # aiohttp: pass payment_required=await response.json() yourself
            body.close()
            body = None
        if not (isinstance(body, dict) and isinstance(body.get("accepts"), list)):
            body = None
    return status, str(getattr(response, "url", "") or ""), str(method), header, body


def check_before_paying(response=None, url=None, method=None, payment_required_header=None,
                        payment_required=None, offer=None, service=DEFAULT_SERVICE, timeout=DEFAULT_TIMEOUT,
                        allow_changed_price=True, strict=False):
    """Check a 402 response before paying it. Returns an Answer, or raises DoNotPay.

    Pass the 402 response your HTTP client returned. Or pass url, method and one of
    payment_required_header, payment_required, offer yourself.

    allow_changed_price   False: also stop when the seller changed only the price or other terms
    strict                True: also stop when the requirement could not be verified at all
                          (endpoint not watched, no record yet, service unreachable)

    Returns None when the response is not a 402: there is nothing to pay.
    """
    if response is not None:
        status, seen_url, seen_method, header, body = _read_response(response)
        if status is not None and status != 402:
            return None
        url = url or seen_url
        method = method or seen_method
        if not (payment_required_header or payment_required or offer):
            payment_required_header, payment_required = header, body
    if not (payment_required_header or payment_required or offer):
        answer = Answer("not_checked", not strict, False,
                        "Not checked: no payment requirement was found in the response.")
    else:
        answer = check(url, method or "GET", payment_required_header, payment_required, offer,
                       service, timeout, allow_changed_price, strict)
    if not answer.pay:
        raise DoNotPay(answer)
    return answer


async def acheck_before_paying(*args, **kwargs):
    """check_before_paying for async code. The call to the service runs in a worker thread."""
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(None, lambda: check_before_paying(*args, **kwargs))


def _main(argv=None):
    import argparse
    parser = argparse.ArgumentParser(
        prog="x402verify", description="Ask x402 Verify about a payment requirement.")
    parser.add_argument("url", help="the endpoint that answered 402")
    parser.add_argument("header", help="the PAYMENT-REQUIRED header value it sent")
    parser.add_argument("--method", default="GET")
    parser.add_argument("--service", default=DEFAULT_SERVICE)
    args = parser.parse_args(argv)
    answer = check(args.url, args.method, payment_required_header=args.header, service=args.service)
    print("%s: %s" % (answer.verdict, answer.reason))
    print("pay" if answer.pay else "do not pay")
    return 0 if answer.pay else 1


if __name__ == "__main__":
    raise SystemExit(_main())
