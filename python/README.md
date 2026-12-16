# x402verify

Ask [x402 Verify](https://verify.micropay.kr) before your agent pays.

An x402 seller answers `402` with a payment requirement: pay this amount to this address. If something
between the seller and your agent rewrites that answer, the agent pays a stranger. x402 Verify keeps what
four independent observers on four clouds were asked to pay by the same endpoint. This module sends the
requirement your agent received and tells you whether it is the one the observers see.

It reads x402 requirements and [MPP](#mpp-machine-payments-protocol) challenges.

## Install

No dependencies, Python 3.8 or newer.

```
pip install x402verify
```

It is a single file, so you can also copy it into your project:

```
curl -O https://verify.micropay.kr/client/x402verify.py
```

## Use

```python
from x402verify import check_before_paying, DoNotPay

response = client.post(url, json=body)       # the seller answers 402
if response.status_code == 402:
    check_before_paying(response)            # raises DoNotPay when the address is not the one on record
    ...                                      # sign and pay as usual
```

`response` can come from httpx, requests or aiohttp. In async code use `await acheck_before_paying(response)`.

To decide for yourself, catch the exception or call `check`, which never raises `DoNotPay`:

```python
try:
    answer = check_before_paying(response)
except DoNotPay as stop:
    log.warning("not paying %s: %s", url, stop.answer.reason)
    raise
```

## Pay only what was checked

Call `confirm_payment` right before your agent sends the payment. It raises `DoNotPay` unless the payment
pays one of the options that were checked: same address, amount, asset and network, and a signed transfer
that goes to that address. This covers a payer that fetches a fresh 402 after the check, or picks an option
that was never checked.

```python
answer = check_before_paying(response)
payment = build_payment(...)          # your x402 client picks a requirement and signs it
confirm_payment(answer, payment)      # raises DoNotPay unless it pays what was checked
```

`payment` can be the signed x402 payment (dict or the `PAYMENT-SIGNATURE` / `X-PAYMENT` header value),
or the requirement you are about to sign.

## MPP (Machine Payments Protocol)

An MPP seller answers `402` with `WWW-Authenticate: Payment ...` challenges instead of an x402 requirement.
The same call reads them:

```python
response = client.post(url, json=body)               # the seller answers 402 with Payment challenges
if response.status_code == 402:
    answer = check_before_paying(response)           # raises DoNotPay when the payee is not the one on record
    credential = build_credential(...)               # your MPP client answers one of the challenges
    confirm_payment(answer, credential)              # raises DoNotPay unless it answers a challenge that was checked
```

`credential` can be the credential as a dict, its base64url text, or the `Authorization` header value
(`Payment ...`). `check_mpp(url, method, www_authenticate=...)` asks about a header value you already hold.

What is different from x402:

- **The verdict is about where the money goes.** The payment address (for Stripe, the seller's profile), currency
  and network, the escrow contract of a session, split recipients, and any other address the challenge gives a say
  over the money: a channel operator, or the Permit2 contract your wallet approves (`answer.offers[n]["roles"]`).
- **The price is reported apart.** MPP prices often depend on the request, so `answer.price` is `"same"`,
  `"differs"` or `"not_compared"`, and a different price does not stop a payment unless you pass
  `allow_price_difference=False`.
- **An endpoint that is not watched, on a service that is.** The payee is compared with the one on the watched
  endpoints of the same service, and `answer.scope` is `"service"`.
- **Payment methods.** The service vouches for `tempo`, `evm` and `stripe` challenges. Other methods are still
  compared with the record, so one the observers are never offered is `differs`. One that matches is not a
  confirmation: the answer is `unverifiable`, or, next to a method that is vouched for, `match` with the others
  listed in `answer.raw["submitted"]["not_compared"]`.
- **A challenge that programs read differently is a difference in itself.** A parameter or a JSON key that appears
  twice can show one address to the service and another to your payer, so the service does not read such a
  challenge. When your agent is given one and the observers are not, the answer is `differs`.
  With `strict=True`, `confirm_payment` confirms only the options the service vouched for.
- A response that carries both an x402 requirement and MPP challenges is read as x402. Pass `protocol="mpp"`
  when your agent pays the MPP challenge.

## What happens for each answer

| The service says | Meaning | This module |
| --- | --- | --- |
| `match` | Same requirement as the observers' record | pays |
| `differs` | Only your agent was shown this requirement, or its address is not in the seller's DNS payout record (or the seller has not approved it yet) | raises `DoNotPay` |
| `changed`, address changed | The seller's address changed for everyone within the last hour | raises `DoNotPay` |
| `changed`, price or terms only | The seller changed its price for everyone; same address | pays (`allow_changed_price=False` to stop) |
| `unverifiable`, `no_reference`, `unknown_target` | The service has no record to compare with | pays, `answer.verified` is `False` |
| no answer | The service was unreachable or could not read the requirement | pays, `answer.verified` is `False` |

Pass `strict=True` to raise `DoNotPay` whenever the requirement could not be verified.

The service is in a test stage and makes no uptime promise. That is why an unreachable service does not
stop a payment unless you ask for `strict=True`. Check `answer.verified` if the difference matters to you.

## The answer

`answer.verdict`, `answer.pay`, `answer.verified`, `answer.reason` (one sentence you can log),
`answer.differences`, `answer.caution`, `answer.check_id` and `answer.raw` (the service's whole reply).
`answer.protocol` is `"x402"` or `"mpp"`; for MPP there are also `answer.price` and `answer.scope`.

`answer.raw["dns"]` reports the seller's DNS payout record: `status` is `match`, `mismatch`, `held` (a wallet
in the record that the seller has not approved yet), `not_declared`, `stale` (not confirmed in the last three hours, so not
used) or `unknown`, and `valid_until` is when that reading stops counting.

## For sellers: publish your payout address in DNS

x402 Verify reads the `_x402-payto` DNS record from the [x402 Payout Proofs draft](https://github.com/benmcalillycreative/x402-trust-board/blob/main/docs/payout-proof-spec.md): one TXT record per
wallet, for example `v=x402payto1; a=0x…; d=2026-12-15; s=0x…`. Our four observers read it, and three must agree.
Agents that check with x402 Verify then refuse a different wallet on that chain, which protects you when your
server or its 402 answer is tampered with. It cannot protect you if someone takes over your DNS, so a newly added
wallet counts only after you approve it from your linked Telegram or with a wallet that is
already approved.

Set it up in five short steps at <https://verify.micropay.kr/dns>.

## What is sent

The endpoint URL, its method and the payment requirement (for MPP, the `WWW-Authenticate` value). Nothing about
your agent, your wallet or the request body.

## Try it

`example.py` calls an x402 endpoint without paying and checks what comes back.

```
python example.py https://api.example.com/paid-endpoint
python example.py https://api.example.com/paid-endpoint --tamper    # swaps the address first; expect DoNotPay
```

## Tests

```
python -m unittest discover -s tests
```
