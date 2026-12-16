# x402verify-js

Ask [x402 Verify](https://verify.micropay.kr) before your agent pays.

An x402 seller answers `402` with a payment requirement: pay this amount to this address. If something
between the seller and your agent rewrites that answer, the agent pays a stranger. x402 Verify keeps what
four independent observers on four clouds were asked to pay by the same endpoint. This module sends the
requirement your agent received and tells you whether it is the one the observers see.

It reads x402 requirements and [MPP](#mpp-machine-payments-protocol) challenges.

## Install

No dependencies. Node 18 or newer, Deno, Bun.

```
npm install x402verify-js
```

It is a single file, so you can also copy it into your project and import `./x402verify.js`:

```
curl -O https://verify.micropay.kr/client/x402verify.js
```

The same check for Python: `pip install x402verify`.

## Use

Wrap the `fetch` you hand to your x402 payment client. Every `402` answer is checked before the payment
client sees it.

```js
import { withVerify } from "x402verify-js";
import { wrapFetchWithPayment } from "@x402/fetch";   // or x402-fetch

const fetchWithPayment = wrapFetchWithPayment(withVerify(fetch), client);

const response = await fetchWithPayment(url, { method: "POST", body });   // throws DoNotPay on a swapped address
```

Or check by hand:

```js
import { checkBeforePaying, DoNotPay } from "x402verify-js";

const response = await fetch(url, { method: "POST", body });
if (response.status === 402) {
  await checkBeforePaying(response, { method: "POST" });   // throws DoNotPay when the address is not the one on record
  // sign and pay as usual
}
```

A fetch `Response` does not carry its method, so pass `method` for POST endpoints. `withVerify` reads it
from your call. axios responses work too: `await checkBeforePaying(error.response)`.

To decide for yourself, catch the error or call `check`, which never throws `DoNotPay`:

```js
try {
  await checkBeforePaying(response, { method: "POST" });
} catch (stop) {
  if (stop instanceof DoNotPay) console.warn("not paying", url, stop.answer.reason);
  throw stop;
}
```

## Pay only what was checked

`withVerify` also watches the payment itself. When the code you gave it sends a request with a
`PAYMENT-SIGNATURE` (x402 v2) or `X-PAYMENT` (v1) header, it first checks that the payment pays one of the
options it checked for the same method and URL: same address, amount, asset and network, and a signed
transfer that goes to that address. Otherwise it throws `DoNotPay` and the payment is not sent. This
covers a payer that fetches a fresh 402 after the check, or picks an option that was never checked.
Turn it off with `withVerify(fetch, { confirmPayments: false })`.

Checking by hand, call `confirmPayment` right before you send:

```js
const answer = await checkBeforePaying(response, { method: "POST" });
const payment = await buildPayment(...);   // your x402 client picks a requirement and signs it
confirmPayment(answer, payment);           // throws DoNotPay unless it pays what was checked
```

`payment` can be the signed x402 payment (object or header value) or the requirement you are about to sign.

## MPP (Machine Payments Protocol)

An MPP seller answers `402` with `WWW-Authenticate: Payment ...` challenges instead of an x402 requirement.
The same calls read them. With mppx, the MPP TypeScript SDK, hand it the wrapped fetch:

```js
import { Mppx, tempo } from "mppx/client";
import { withVerify } from "x402verify-js";

const mppx = Mppx.create({ methods: [tempo({ account })], fetch: withVerify(fetch), polyfill: false });

const response = await mppx.fetch(url);   // throws DoNotPay on a swapped address
```

Or check by hand:

```js
const response = await fetch(url, { method: "POST", body });
if (response.status === 402) {
  const answer = await checkBeforePaying(response, { method: "POST" });
  const credential = await mppx.createCredential(response);   // your MPP client answers one of the challenges
  confirmPayment(answer, credential);                         // throws DoNotPay unless it answers a challenge that was checked
}
```

`checkMpp(url, { method, wwwAuthenticate })` asks about a header value you already hold.

What is different from x402:

- **The verdict is about where the money goes.** The payment address (for Stripe, the seller's profile), currency
  and network, the escrow contract of a session, split recipients, and any other address the challenge gives a say
  over the money: a channel operator, or the Permit2 contract your wallet approves (`answer.offers[n].roles`).
- **The price is reported apart.** MPP prices often depend on the request, so `answer.price` is `"same"`,
  `"differs"` or `"not_compared"`, and a different price does not stop a payment unless you pass
  `allowPriceDifference: false`.
- **An endpoint that is not watched, on a service that is.** The payee is compared with the one on the watched
  endpoints of the same service, and `answer.scope` is `"service"`.
- **Payment methods.** The service vouches for `tempo`, `evm` and `stripe` challenges. Other methods are still
  compared with the record, so one the observers are never offered is `differs`. One that matches is not a
  confirmation: the answer is `unverifiable`, or, next to a method that is vouched for, `match` with the others
  listed in `answer.raw.submitted.not_compared`.
- **A challenge that programs read differently is a difference in itself.** A parameter or a JSON key that appears
  twice can show one address to the service and another to your payer, so the service does not read such a
  challenge. When your agent is given one and the observers are not, the answer is `differs`.
  With `strict: true`, `confirmPayment` confirms only the options the service vouched for.
- **Credentials without a 402.** An MPP client also pays where no 402 came first: vouchers on an open session,
  requests that top up or close a channel, a session restored after a restart. `withVerify` sends a credential
  (`Authorization: Payment ...` or `Payment-Authorization`) when it pays what passed a check for the same URL or
  another URL of the same origin. When neither is on hand, it asks the service about the credential's own terms first.
- A response that carries both an x402 requirement and MPP challenges is read as x402. Pass `protocol: "mpp"`
  when your agent pays the MPP challenge.

## What happens for each answer

| The service says | Meaning | This module |
| --- | --- | --- |
| `match` | Same requirement as the observers' record | pays |
| `differs` | Only your agent was shown this requirement, or its address is not in the seller's DNS payout record (or the seller has not approved it yet) | throws `DoNotPay` |
| `changed`, address changed | The seller's address changed for everyone within the last hour | throws `DoNotPay` |
| `changed`, price or terms only | The seller changed its price for everyone; same address | pays (`allowChangedPrice: false` to stop) |
| `unverifiable`, `no_reference`, `unknown_target` | The service has no record to compare with | pays, `answer.verified` is `false` |
| no answer | The service was unreachable or could not read the requirement | pays, `answer.verified` is `false` |

Pass `strict: true` to throw `DoNotPay` whenever the requirement could not be verified.

The service is in a test stage and makes no uptime promise. That is why an unreachable service does not
stop a payment unless you ask for `strict: true`. Check `answer.verified` if the difference matters to you.

## The answer

`answer.verdict`, `answer.pay`, `answer.verified`, `answer.reason` (one sentence you can log),
`answer.differences`, `answer.caution`, `answer.checkId` and `answer.raw` (the service's whole reply).
`answer.protocol` is `"x402"` or `"mpp"`; for MPP there are also `answer.price` and `answer.scope`.
Types are in `x402verify.d.ts`.

`answer.raw.dns` reports the seller's DNS payout record: `status` is `match`, `mismatch`, `held` (a wallet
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

The endpoint URL, its method and the payment requirement (for MPP, the `WWW-Authenticate` value, or the payee
and amount of a credential). Nothing about your agent, your wallet or the request body.

## Tests

```
node --test
```
