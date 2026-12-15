"""Try x402verify on a real x402 endpoint. Nothing is paid.

    python example.py https://api.example.com/paid-endpoint
    python example.py https://api.example.com/paid-endpoint --method POST
    python example.py https://api.example.com/paid-endpoint --tamper

It calls the endpoint without payment, so the seller answers 402 with a payment requirement,
and passes that answer to check_before_paying. With --tamper the payment address is swapped
first, the way something sitting between you and the seller could swap it.
"""

import argparse
import base64
import json
import sys
import urllib.error
import urllib.request

from x402verify import DEFAULT_SERVICE, DoNotPay, check_before_paying

SOMEONE_ELSE = "0x000000000000000000000000000000000000dEaD"


def call_without_paying(url, method):
    """Returns (status, headers, body bytes)."""
    request = urllib.request.Request(url, method=method, data=b"{}" if method == "POST" else None,
                                     headers={"Content-Type": "application/json", "User-Agent": "x402verify-example"})
    try:
        with urllib.request.urlopen(request, timeout=15) as reply:
            return reply.status, reply.headers, reply.read(200000)
    except urllib.error.HTTPError as error:
        return error.code, error.headers, error.read(200000)


def swap_address(requirement):
    for option in requirement.get("accepts", []):
        if "payTo" in option:
            option["payTo"] = SOMEONE_ELSE
    return requirement


def main():
    parser = argparse.ArgumentParser(description="Check a real 402 answer with x402 Verify. Nothing is paid.")
    parser.add_argument("url")
    parser.add_argument("--method", default="GET", choices=["GET", "POST"])
    parser.add_argument("--tamper", action="store_true", help="swap the payment address before checking")
    parser.add_argument("--service", default=DEFAULT_SERVICE)
    args = parser.parse_args()

    status, headers, body = call_without_paying(args.url, args.method)
    print("%s %s answered %d" % (args.method, args.url, status))
    if status != 402:
        print("That is not a 402, so there is nothing to check.")
        return 2

    header = headers.get("PAYMENT-REQUIRED")
    requirement = None
    if header:
        if args.tamper:
            header = base64.b64encode(json.dumps(swap_address(json.loads(base64.b64decode(header)))).encode()).decode()
    else:
        requirement = json.loads(body)
        if args.tamper:
            requirement = swap_address(requirement)
    if args.tamper:
        print("Swapped the payment address for %s" % SOMEONE_ELSE)

    try:
        answer = check_before_paying(url=args.url, method=args.method, payment_required_header=header,
                                     payment_required=requirement, service=args.service)
    except DoNotPay as stop:
        print("DoNotPay  (%s)" % stop.answer.verdict)
        print("  %s" % stop.answer.reason)
        return 1
    print("OK to pay  (%s, verified=%s)" % (answer.verdict, answer.verified))
    print("  %s" % answer.reason)
    return 0


if __name__ == "__main__":
    sys.exit(main())
