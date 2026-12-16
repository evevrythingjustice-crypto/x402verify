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

MPP (Machine Payments Protocol) works the same way. An MPP seller answers 402 with
"WWW-Authenticate: Payment ..." challenges; check_before_paying reads them from the response, and
check_mpp takes the header value yourself. For MPP the verdict is about where the money goes: the payment
address, currency and network, the escrow contract of a session, split recipients, and any other address
the challenge gives a say over the money (a channel operator, the Permit2 contract your wallet approves).
Prices often depend on the request, so the price is reported apart in answer.price ("same", "differs" or
"not_compared") and does not stop a payment unless you pass allow_price_difference=False.
The service vouches for tempo, evm and stripe challenges. Other payment methods are still compared with
the record, so one the observers are never offered is "differs"; one that matches is not a confirmation.

What is sent: the endpoint URL, its method and the payment requirement. Nothing about your agent,
your wallet or the request body. The service is in a test stage and makes no uptime promise, which
is why an unreachable service does not stop a payment unless you ask for strict=True.

No dependencies. Python 3.8+. Works with httpx, requests and aiohttp response objects.
"""

import asyncio
import base64
import binascii
import json
import re
import socket
import urllib.error
import urllib.request
from urllib.parse import urlsplit

__version__ = "0.3.0"
__all__ = ["check", "check_mpp", "check_before_paying", "acheck_before_paying", "confirm_payment", "Answer",
           "DoNotPay", "DEFAULT_SERVICE", "__version__"]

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
    differences  what differs or changed: "pay_to", "price", "combination", "outcome", "other",
                 "unreadable" (MPP: a Payment challenge the service cannot read, which the observers are not given)
    caution      True when the payment address changed for everyone within the last hour
    check_id     the service's number for this check, if it answered
    raw          the service's whole answer as a dict (empty when it did not answer)
    offers       the payment options that were checked, read from what you passed
                 [{"pay_to", "amount", "asset", "network", "scheme"}]; confirm_payment compares against these.
                 MPP options also carry "escrow", "splits" and "roles", and with strict=True only the options
                 the service vouched for are listed
    protocol     "x402" or "mpp"
    price        MPP only: "same", "differs" or "not_compared" against the observers' record (None for x402,
                 where the price is part of the verdict)
    scope        MPP only: "endpoint" when this exact endpoint is on record, "service" when the answer rests on
                 other endpoints of the same service
    """

    __slots__ = ("verdict", "pay", "verified", "reason", "differences", "caution", "check_id", "raw", "offers",
                 "protocol", "price", "scope")

    def __init__(self, verdict, pay, verified, reason, differences=(), caution=False, check_id=None, raw=None,
                 offers=(), protocol="x402", price=None, scope=None):
        self.verdict = verdict
        self.pay = pay
        self.verified = verified
        self.reason = reason
        self.differences = tuple(differences or ())
        self.caution = caution
        self.check_id = check_id
        self.raw = raw or {}
        self.offers = list(offers or ())
        self.protocol = protocol
        self.price = price
        self.scope = scope

    def __repr__(self):
        return "Answer(verdict=%r, pay=%r, verified=%r, reason=%r)" % (
            self.verdict, self.pay, self.verified, self.reason)


class _NotChecked(Exception):
    """The service did not give a verdict. The text says why."""


# ---------------------------------------------------------------- talking to the service

def _service_url(service, protocol="x402"):
    parts = urlsplit(service)
    local = parts.hostname in _LOCAL_HOSTS
    if parts.scheme != "https" and not (parts.scheme == "http" and local):
        raise ValueError("service must be an https URL")
    if not parts.hostname:
        raise ValueError("service must be a URL such as %s" % DEFAULT_SERVICE)
    return service.rstrip("/") + "/v1/%s/check" % protocol


def _ask(service, payload, timeout, protocol="x402"):
    request = urllib.request.Request(
        _service_url(service, protocol), data=json.dumps(payload).encode("utf-8"), method="POST",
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
             "outcome": "whether payment is asked for at all", "other": "other terms",
             "unreadable": "a Payment challenge the service cannot read"}
    return ", ".join(names.get(item, item) for item in differences) or "the requirement"


def _decide(raw, allow_changed_price, strict, mpp=False, allow_price_difference=True):
    verdict = raw["verdict"]
    differences = [str(item) for item in raw.get("differences") or []]
    recheck = raw.get("recheck") if isinstance(raw.get("recheck"), dict) else {}
    caution = bool(recheck.get("caution"))
    common = dict(differences=differences, caution=caution, check_id=raw.get("check_id"), raw=raw)
    if mpp:
        price = raw.get("price") if raw.get("price") in ("same", "differs", "not_compared") else None
        scope = raw.get("scope") if raw.get("scope") in ("endpoint", "service") else None
        common.update(protocol="mpp", price=price, scope=scope)
        if verdict == "match":
            if scope == "service":
                reason = ("This endpoint is not watched, but the payment address is the one the observers are "
                          "given on other endpoints of the same service.")
            else:
                reason = "The observers were given the same payment address, currency and network."
            if price == "differs":
                reason += " The price differs from the one they were quoted."
            return Answer(verdict, price != "differs" or bool(allow_price_difference), True, reason, **common)
        service = raw.get("service") if isinstance(raw.get("service"), dict) else {}
        if verdict == "unknown_target" and service.get("status") == "new_address":
            return Answer(verdict, not strict, False,
                          "The service does not watch this endpoint, and this payment address has not been seen on "
                          "the endpoints it watches for the same service.", **common)
        if verdict == "unverifiable" and isinstance(raw.get("note"), str) and raw["note"]:
            return Answer(verdict, not strict, False, raw["note"][:300], **common)

    if verdict == "match":
        return Answer(verdict, True, True, "The observers were given the same payment requirement.", **common)
    if verdict == "differs":
        if "dns_payto" in differences:
            return Answer(verdict, False, False,
                          "This payment address is not in the seller's DNS payout record.", **common)
        if "dns_payto_held" in differences:
            return Answer(verdict, False, False, "This payment address is in the seller's DNS payout record, "
                          "but the seller has not approved it yet.", **common)
        if recheck.get("status") in ("inconclusive", "skipped"):
            reason = ("This requirement differs from the observers' record (%s), and they could not take a "
                      "second look just now." % _named(differences))
        else:
            reason = ("The observers were given a different requirement (%s). Only this client was shown "
                      "this one." % _named(differences))
        return Answer(verdict, False, False, reason, **common)
    if verdict == "changed":
        if caution and "unreadable" in differences and "pay_to" not in differences:
            return Answer(verdict, False, False,
                          "Within the last hour the seller began sending everyone a Payment challenge the service "
                          "cannot read. Confirm it with the seller before paying.", **common)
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
        except (binascii.Error, ValueError, RecursionError):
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


# ---------------------------------------------------------------- MPP: reading challenges and credentials

_MPP_TOKEN = r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+"
_MPP_START = re.compile(r"^(" + _MPP_TOKEN + r")(?:[ \t]+([^=\s].*))?$", re.S)
_MPP_PARAM = re.compile(r"^(" + _MPP_TOKEN + r")[ \t]*=[ \t]*(.*)$", re.S)
_HEX_ADDRESS = re.compile(r"^0x[0-9a-fA-F]{40}$")


def _split_commas(value):
    parts, buffer, quoted, escaped = [], [], False, False
    for ch in value:
        if quoted:
            buffer.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                quoted = False
        elif ch == '"':
            quoted = True
            buffer.append(ch)
        elif ch == ",":
            parts.append("".join(buffer))
            buffer = []
        else:
            buffer.append(ch)
    parts.append("".join(buffer))
    return [part.strip(" \t\r\n") for part in parts]


def _param_value(text):
    text = text.strip(" \t")
    if not text.startswith('"'):
        return text if text and not any(ch in text for ch in ' \t"') else None
    result, escaped = [], False
    for index in range(1, len(text)):
        ch = text[index]
        if escaped:
            result.append(ch)
            escaped = False
        elif ch == "\\":
            escaped = True
        elif ch == '"':
            return "".join(result) if not text[index + 1:].strip(" \t") else None
        else:
            result.append(ch)
    return None


def _payment_challenges(values, every=False):
    """The Payment challenges in WWW-Authenticate value(s), as {parameter: value} dicts.

    Several header lines read the same as one line joined with commas. A challenge with a repeated or
    broken parameter is left out: programs disagree on which copy to use, so it is not read either way.
    (every=True keeps those too, marked "malformed": the service is still asked about a response that has one.)
    """
    if isinstance(values, (bytes, str)):
        values = [values]
    challenges, current = [], None
    for value in values or []:
        if isinstance(value, bytes):
            value = value.decode("utf-8", "replace")
        if not isinstance(value, str):
            continue
        for part in _split_commas(value):
            if not part:
                continue
            param = _MPP_PARAM.match(part)
            start = None if param else _MPP_START.match(part)
            if start is not None:
                current = {} if start.group(1).lower() == "payment" else None
                if current is not None:
                    challenges.append(current)
                param = _MPP_PARAM.match(start.group(2)) if start.group(2) else None
            if current is None or param is None:
                continue
            name, text = param.group(1).lower(), _param_value(param.group(2))
            if text is None or name in current:
                current["malformed"] = True
            else:
                current[name] = text
    return challenges if every else [c for c in challenges if not c.get("malformed")]


_MPP_METHOD = re.compile(r"^[a-z]{1,32}$")
_MPP_INTENT = re.compile(r"^[A-Za-z0-9-]{1,32}$")
_MPP_AMOUNT = re.compile(r"^[0-9]{1,78}(\.[0-9]{1,30})?$")
_MPP_NETWORK_NAME = re.compile(r"^[A-Za-z0-9_-]{1,48}$")
_MPP_CAIP2 = re.compile(r"^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,48}$")
_MPP_BASE64 = re.compile(r"^[A-Za-z0-9_\-+/]*={0,2}$")
_MPP_ROLE = re.compile(r"^[a-z0-9]{1,16}$")
_MPP_ROLE_FIELDS = (("operator", "operator"), ("permit2Address", "permit2"))   # request field -> role name
_ZERO_ADDRESS = "0x" + "0" * 40


def _no_repeated_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("repeated key")
        result[key] = value
    return result


def _no_special_numbers(name):
    raise ValueError("not a JSON number: %s" % name)


def _decode_request(text, limit=16384):
    """A base64url JSON value (an MPP request or credential) as a dict, or None.

    Not read: text that is not base64, JSON that names a key twice, and numbers JSON does not have (NaN).
    Programs disagree on how to read those, and a payment address could hide in the disagreement.
    """
    if not isinstance(text, str) or not text or len(text) > limit:
        return None
    raw = text.strip()
    if not _MPP_BASE64.match(raw):
        return None
    raw = raw.rstrip("=")
    try:
        data = json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)).decode("utf-8"),
                          object_pairs_hook=_no_repeated_keys, parse_constant=_no_special_numbers)
    except (binascii.Error, ValueError, UnicodeDecodeError, RecursionError):
        return None
    return data if isinstance(data, dict) else None


def _text(value, limit=128):
    if not isinstance(value, str):
        return None
    value = value.strip()
    if not value or len(value) > limit or any(ord(ch) < 0x20 for ch in value):
        return None
    return value


def _address(value):
    text = _text(value)
    return text.lower() if text is not None and _HEX_ADDRESS.match(text) else text


def _whole(value):
    """A JSON number that every reader takes for the same whole number, as an int. Otherwise None.
    (4217.0 is 4217 to a JavaScript reader; above 2**53 the last digits change there.)"""
    if isinstance(value, bool):
        return None
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    return value if isinstance(value, int) and abs(value) <= 2 ** 53 - 1 else None


def _amount(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = _whole(value)
        if number is None or number < 0:
            return None
        value = str(number)
    text = _text(value, 110)
    if text is None or not _MPP_AMOUNT.match(text):
        return None
    if "." in text:
        whole, fraction = text.split(".", 1)
        fraction = fraction.rstrip("0")
        return (whole.lstrip("0") or "0") + ("." + fraction if fraction else "")
    return text.lstrip("0") or "0"


def _chain(value):
    number = _whole(value)
    return number if number is not None and 0 < number < 10 ** 12 else None


def _mpp_network(method, request, details):
    """Which network a request names. Nothing is filled in when it names none."""
    if method == "stripe":
        live = details.get("livemode")
        return "stripe" + (":live" if live is True else ":test" if live is False else "")
    if method == "usdc":
        profile = details.get("type")
        inner = details.get(profile) if isinstance(profile, str) and isinstance(details.get(profile), dict) else {}
        if profile == "gateway":
            destination = _text(inner.get("destinationNetwork"), 64)
            return destination if destination and _MPP_CAIP2.match(destination) else "usdc"
        chain = _chain(inner.get("chainId"))
        if profile == "evm" and chain:
            return "eip155:%d" % chain
        name = _text(inner.get("network"), 48)
        if profile in ("solana", "stacks") and name and _MPP_NETWORK_NAME.match(name):
            return "%s:%s" % (profile, name.lower())
        return "usdc"
    chain = _chain(details.get("chainId"))
    if method in ("tempo", "evm"):
        return "eip155:%d" % chain if chain else method
    name = _text(details.get("network", request.get("network")), 64)
    if name and _MPP_CAIP2.match(name):
        return name
    if name and _MPP_NETWORK_NAME.match(name):
        return "%s:%s" % (method, name.lower())
    return "%s:%d" % (method, chain) if chain else method


def _mpp_terms(method, intent, request):
    """Where an MPP payment request sends the money, in the shape of Answer.offers. None when it cannot be read.

    These are the reading rules of the service, so an option read here is one the service reads the same way.
    A field that is present but unreadable makes the whole option unreadable; it is never treated as absent.
    """
    if not isinstance(request, dict) or not isinstance(method, str) or not isinstance(intent, str):
        return None
    if not _MPP_METHOD.match(method) or not _MPP_INTENT.match(intent):
        return None
    intent = intent.lower()
    details = request.get("methodDetails")
    if details is None:
        details = {}
    if not isinstance(details, dict):
        return None
    asset, amount = _address(request.get("currency")), _amount(request.get("amount"))
    if asset is None or amount is None:
        return None
    if method in ("stripe", "card"):
        asset = asset.lower()
    splits = []
    listed = details.get("splits")
    if listed is not None:
        if not isinstance(listed, list) or not listed or len(listed) > 10:
            return None
        for entry in listed:
            to = _address(entry.get("recipient")) if isinstance(entry, dict) else None
            part = _amount(entry.get("amount")) if isinstance(entry, dict) else None
            if to is None or part is None:
                return None
            splits.append([to, part])
    shares = details.get("distributionSplits")             # by share, not by amount: only the addresses are kept
    if shares is not None:
        if not isinstance(shares, list) or len(shares) > 32:
            return None
        for entry in shares:
            to = _address(entry.get("recipient")) if isinstance(entry, dict) else None
            if to is None:
                return None
            splits.append([to, ""])
    roles = []
    for field, role in _MPP_ROLE_FIELDS:
        if details.get(field) is not None:
            address = _address(details[field])
            if address is None:
                return None
            if address != _ZERO_ADDRESS:
                roles.append([role, address])
    escrow = None
    if intent == "session":
        named = details.get("escrowContract", details.get("channelProgram"))
        if named is not None:
            escrow = _address(named)
            if escrow is None:
                return None
    pay_to = None
    if method != "lightning":                               # a Lightning invoice names no fixed payee
        pay_to = (_text(details.get("networkId")) if method == "stripe" else None) or _address(request.get("recipient"))
    return {"pay_to": pay_to, "amount": amount, "asset": asset, "network": _mpp_network(method, request, details),
            "scheme": "%s/%s" % (method, intent), "escrow": escrow, "splits": sorted(splits), "roles": sorted(roles)}


def _mpp_simple(entry):
    """One option given by hand ({"method", "pay_to", "asset", "network", ...}) in the shape of Answer.offers."""
    if not isinstance(entry, dict):
        return None
    method, intent = _text(entry.get("method"), 32), _text(entry.get("intent", "charge"), 32)
    network, asset = _text(entry.get("network"), 64), _address(entry.get("asset", entry.get("currency")))
    if not (method and intent and network and asset and _MPP_METHOD.match(method) and _MPP_INTENT.match(intent)):
        return None
    if method in ("stripe", "card"):
        asset = asset.lower()
    amount = entry.get("amount")
    splits, roles = [], []
    for split in (entry.get("splits") if isinstance(entry.get("splits"), list) else [])[:10]:
        to = _address(split.get("pay_to", split.get("recipient"))) if isinstance(split, dict) else None
        if to:
            part = split.get("amount")
            splits.append([to, (None if part is None else _amount(part)) or ""])
    for role in (entry.get("roles") if isinstance(entry.get("roles"), list) else [])[:4]:
        name = _text(role.get("role"), 16) if isinstance(role, dict) else None
        address = _address(role.get("address")) if isinstance(role, dict) else None
        if name and address and _MPP_ROLE.match(name) and [name, address] not in roles:
            roles.append([name, address])
    return {"pay_to": _address(entry.get("pay_to", entry.get("recipient"))),
            "amount": None if amount is None else _amount(amount), "asset": asset, "network": network,
            "scheme": "%s/%s" % (method, intent.lower()), "escrow": _address(entry.get("escrow")),
            "splits": sorted(splits), "roles": sorted(roles)}


def _mpp_offers_of(www_authenticate=None, offer=None):
    offers = []
    if www_authenticate:
        for item in _payment_challenges(www_authenticate):
            if not item.get("id") or "realm" not in item:       # the service does not read these either
                continue
            terms = _mpp_terms(item.get("method"), item.get("intent"), _decode_request(item.get("request")))
            if terms and terms not in offers:
                offers.append(terms)
        return offers
    for entry in (offer if isinstance(offer, list) else [offer])[:20]:
        terms = _mpp_simple(entry)
        if terms and terms not in offers:
            offers.append(terms)
    return offers


def _mpp_place(scheme, network, asset, pay_to, escrow, split_recipients, roles):
    return (scheme, network, asset, pay_to or None, escrow or None, tuple(sorted(r or "" for r in split_recipients)),
            tuple(sorted((str(r[0]), str(r[1])) for r in roles)))


def _mpp_vouched(offers, raw):
    """Of the options read here, the ones the service read as well and can vouch for.

    The service lists what it read in submitted.offers, and the payment methods it does not vouch for in
    submitted.not_compared. With strict=True only the options left here can be confirmed by confirm_payment.
    """
    submitted = raw.get("submitted") if isinstance(raw.get("submitted"), dict) else {}
    if not isinstance(submitted.get("offers"), list):
        return offers
    skipped = submitted.get("not_compared") if isinstance(submitted.get("not_compared"), list) else []
    read = set()
    for item in submitted["offers"]:
        if not isinstance(item, dict) or not item.get("pay_to"):
            continue
        scheme = "%s/%s" % (item.get("method"), item.get("intent"))
        if scheme in skipped:
            continue
        splits = [s.get("pay_to") for s in item.get("splits") or [] if isinstance(s, dict)]
        roles = [(r.get("role"), r.get("address")) for r in item.get("roles") or [] if isinstance(r, dict)]
        read.add(_mpp_place(scheme, item.get("network"), item.get("asset"), item.get("pay_to"), item.get("escrow"),
                            splits, roles))
    return [o for o in offers
            if _mpp_place(o["scheme"], o["network"], o["asset"], o["pay_to"], o["escrow"],
                          [s[0] for s in o["splits"]], o["roles"]) in read]


def _mpp_payment_terms(payment):
    """What an MPP credential pays: read from the challenge it echoes.

    payment: the credential as a dict, its base64url text, or the Authorization header value ("Payment ...").
    """
    if isinstance(payment, bytes):
        payment = payment.decode("ascii", "ignore")
    if isinstance(payment, str):
        text = payment.strip()
        if text[:7].lower() == "payment" and text[7:8] in (" ", "\t"):
            text = text[8:].strip()
        payment = _decode_request(text, 262144)
    if not isinstance(payment, dict):
        return None
    echoed = payment.get("challenge") if isinstance(payment.get("challenge"), dict) else payment
    request = echoed.get("request")
    return _mpp_terms(echoed.get("method"), echoed.get("intent"),
                      _decode_request(request) if isinstance(request, str) else request)


def _mpp_pays(offer, terms):
    """True when a credential pays this checked option: same place, same asset, same amount."""
    for field in ("pay_to", "asset", "network", "scheme", "escrow"):
        if offer.get(field) != terms.get(field):
            return False
    if (offer.get("roles") or []) != (terms.get("roles") or []):
        return False
    if offer.get("amount") is None:           # checked without an amount (simple form): the place is what was checked
        return [s[0] for s in offer.get("splits") or []] == [s[0] for s in terms.get("splits") or []]
    return offer.get("amount") == terms.get("amount") and (offer.get("splits") or []) == (terms.get("splits") or [])


def confirm_payment(answer, payment):
    """Call right before your agent sends a payment. Returns the checked option it pays, or raises DoNotPay.

    answer   what check_before_paying (or check, check_mpp) returned for this 402
    payment  x402: the signed payment (dict, or the PAYMENT-SIGNATURE / X-PAYMENT header value),
             or the payment requirement you are about to sign
             MPP: the credential (dict, its base64url text, or the "Payment ..." Authorization header value).
             It is matched by the challenge it echoes; the signed transaction inside is not decoded.

    Refuses when the check advised not to pay, or when the payment does not pay exactly one of the
    options that were checked: a different address, amount, asset or network, or a transfer signed
    to somewhere else. This is what keeps a fresh 402 fetched after the check from being paid unseen.
    """
    if not isinstance(answer, Answer):
        raise TypeError("answer must be what check_before_paying or check returned")
    if not answer.pay:
        raise DoNotPay(answer)
    is_mpp = answer.protocol == "mpp"
    terms = _mpp_payment_terms(payment) if is_mpp else _payment_terms(payment)
    if terms is not None:
        for offer in answer.offers:
            if (_mpp_pays if is_mpp else _pays)(offer, terms):
                return dict(offer)
    reason = ("This payment is not one that was checked: it pays a different address, amount, asset or network "
              "than the requirement x402 Verify looked at." if terms is not None
              else "This payment could not be read, so it cannot be matched to what was checked.")
    raise DoNotPay(Answer("not_matching", False, False, reason, check_id=answer.check_id, raw=answer.raw,
                          offers=answer.offers, protocol=answer.protocol))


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


def check_mpp(url, method="GET", www_authenticate=None, offer=None, service=DEFAULT_SERVICE,
              timeout=DEFAULT_TIMEOUT, allow_changed_price=True, allow_price_difference=True, strict=False):
    """Ask the service about an MPP payment challenge and return an Answer. Never raises DoNotPay.

    url, method        the endpoint your agent called
    www_authenticate   the WWW-Authenticate header value as received (a string, or a list when the
                       response had several such header lines)
    offer              or just the option you are about to pay:
                       {"method": "tempo", "pay_to": ..., "asset": ..., "network": "eip155:4217", "amount": ...}
    allow_price_difference   False: advise against paying when the price differs from the observers' record
    """
    if not isinstance(url, str) or not url:
        raise ValueError("url is required")
    payload = {"url": url, "method": str(method or "GET").upper()}
    if www_authenticate:
        payload["www_authenticate"] = www_authenticate if isinstance(www_authenticate, str) \
            else [str(value) for value in www_authenticate]
    elif offer is not None:
        payload["offer"] = offer
    else:
        raise ValueError("pass www_authenticate or offer")
    _service_url(service)
    offers = _mpp_offers_of(www_authenticate, offer)
    try:
        raw = _ask(service, payload, timeout, "mpp")
    except _NotChecked as problem:
        return Answer("not_checked", not strict, False, "Not checked: %s." % problem, offers=offers, protocol="mpp")
    answer = _decide(raw, allow_changed_price, strict, True, allow_price_difference)
    answer.offers = _mpp_vouched(offers, raw) if strict else offers
    return answer


def _challenge_headers(headers):
    """The WWW-Authenticate values of a response that hold a Payment challenge (a list, possibly empty)."""
    values = []
    for reader in ("get_list", "getall"):          # httpx, aiohttp: one entry per header line
        if callable(getattr(headers, reader, None)):
            try:
                values = list(getattr(headers, reader)("www-authenticate") or [])
            except (KeyError, TypeError):
                values = []
            break
    else:
        value = headers.get("WWW-Authenticate") or headers.get("www-authenticate") if headers else None
        values = [value] if value else []
    values = [str(value) for value in values if value]
    return values if _payment_challenges(values, every=True) else []


def _read_response(response):
    """Pull the URL, method and payment requirement out of an httpx, requests or aiohttp response.
    The last item is the list of WWW-Authenticate values that carry an MPP Payment challenge."""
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
    return status, str(getattr(response, "url", "") or ""), str(method), header, body, _challenge_headers(headers)


def check_before_paying(response=None, url=None, method=None, payment_required_header=None,
                        payment_required=None, offer=None, service=DEFAULT_SERVICE, timeout=DEFAULT_TIMEOUT,
                        allow_changed_price=True, strict=False, www_authenticate=None, protocol=None,
                        allow_price_difference=True):
    """Check a 402 response before paying it. Returns an Answer, or raises DoNotPay.

    Pass the 402 response your HTTP client returned. Or pass url, method and one of
    payment_required_header, payment_required, offer yourself (x402), or www_authenticate (MPP).

    allow_changed_price   False: also stop when the seller changed only the price or other terms
    strict                True: also stop when the requirement could not be verified at all
                          (endpoint not watched, no record yet, service unreachable)
    protocol              "x402" or "mpp". Left out, a response is read as x402 when it carries an x402
                          requirement, and as MPP when it only carries "WWW-Authenticate: Payment" challenges.
                          Say "mpp" when a seller sends both and your agent pays the MPP challenge.
    allow_price_difference   MPP only. False: also stop when the price differs from the observers' record

    Returns None when the response is not a 402: there is nothing to pay.
    """
    if protocol not in (None, "x402", "mpp"):
        raise ValueError('protocol must be "x402" or "mpp"')
    if response is not None:
        status, seen_url, seen_method, header, body, challenges = _read_response(response)
        if status is not None and status != 402:
            return None
        url = url or seen_url
        method = method or seen_method
        given = payment_required_header or payment_required or www_authenticate or offer
        if not given and protocol != "mpp":
            payment_required_header, payment_required = header, body
        if not given and (protocol == "mpp" or not (header or body)):
            www_authenticate = challenges
    as_mpp = protocol == "mpp" or (protocol is None and bool(www_authenticate)
                                   and not (payment_required_header or payment_required))
    if as_mpp:
        if not (www_authenticate or offer):
            answer = Answer("not_checked", not strict, False,
                            "Not checked: no Payment challenge was found in the response.", protocol="mpp")
        else:
            answer = check_mpp(url, method or "GET", www_authenticate, offer, service, timeout,
                               allow_changed_price, allow_price_difference, strict)
    elif not (payment_required_header or payment_required or offer):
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
    parser.add_argument("header", help="the PAYMENT-REQUIRED header value it sent (with --mpp: the WWW-Authenticate value)")
    parser.add_argument("--method", default="GET")
    parser.add_argument("--service", default=DEFAULT_SERVICE)
    parser.add_argument("--mpp", action="store_true", help="the header is an MPP challenge (WWW-Authenticate: Payment ...)")
    args = parser.parse_args(argv)
    if args.mpp:
        answer = check_mpp(args.url, args.method, www_authenticate=args.header, service=args.service)
    else:
        answer = check(args.url, args.method, payment_required_header=args.header, service=args.service)
    print("%s: %s" % (answer.verdict, answer.reason))
    print("pay" if answer.pay else "do not pay")
    return 0 if answer.pay else 1


if __name__ == "__main__":
    raise SystemExit(_main())
