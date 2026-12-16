# x402 Verify

Check an x402 or MPP payment requirement against independent observers before your agent pays.

An x402 seller answers `402` with a payment requirement: pay this amount to this address. If something between
the seller and your agent rewrites that answer, the agent pays a stranger. [x402 Verify](https://verify.micropay.kr)
keeps what four observers on four clouds (AWS, Google Cloud, Azure, Oracle) were asked to pay by the same
endpoint, and tells your agent whether the requirement it got is the same one.

This repository holds the client modules and the DNS record format. The service itself runs at
`https://verify.micropay.kr` and is in beta.

## For agents

| | Install | Code |
| --- | --- | --- |
| JavaScript / TypeScript | `npm install x402verify-js` | [`js/`](js) |
| Python | `pip install x402verify` | [`python/`](python) |

```js
import { withVerify } from "x402verify-js";
import { wrapFetchWithPayment } from "@x402/fetch";

const fetchWithPayment = wrapFetchWithPayment(withVerify(fetch), client);   // throws DoNotPay on a swapped address
```

```python
from x402verify import check_before_paying, DoNotPay

response = client.post(url, json=body)
if response.status_code == 402:
    check_before_paying(response)    # raises DoNotPay on a swapped address
```

Only the endpoint URL, its method and the payment requirement are sent. Nothing about your agent, your wallet
or the request body. No dependencies.

MPP (Machine Payments Protocol) sellers answer `402` with `WWW-Authenticate: Payment ...` challenges. The same
calls read those too, and the answer is about where the money goes: the payment address, the escrow contract of a
session, split recipients, and any other address the challenge gives a say over the money. See the MPP section of
the [JavaScript](js/README.md#mpp-machine-payments-protocol) and [Python](python/README.md#mpp-machine-payments-protocol) READMEs.

## For sellers

Publish the wallets you get paid to in DNS, using the `_x402-payto` record from the
[x402 Payout Proofs draft](https://github.com/benmcalillycreative/x402-trust-board/blob/main/docs/payout-proof-spec.md): one TXT record per wallet, for example
`v=x402payto1; a=0x…; d=2026-12-15; s=0x…`. x402 Verify counts a line only when the wallet's signature (`s=`)
checks out. Our four observers read it, and three must agree. Agents that check
with x402 Verify then refuse a different wallet on that chain, which protects you when your server or its 402
answer is tampered with.

A DNS record can't protect you if someone takes over your DNS itself. To catch that, a wallet newly added to the
record counts only after the seller approves it, either from the Telegram account linked at registration or by
signing with a wallet that is already approved.

- Set it up in five steps: <https://verify.micropay.kr/dns>
- Record format: [x402 Payout Proofs draft](https://github.com/benmcalillycreative/x402-trust-board/blob/main/docs/payout-proof-spec.md) (see also [`spec/x402-payto.md`](spec/x402-payto.md))

## How the check works

1. The observers call each watched x402 or MPP endpoint on a schedule and sign what they were asked to pay.
2. Three of four must agree before a requirement becomes the record.
3. Agreed records are batched into Merkle roots and anchored hourly on Base Sepolia.
4. When your agent asks, the service compares the requirement it got with the record and the seller's DNS
   payout record, and answers `match`, `differs`, `changed` or one of the "no record" answers.

API: `POST https://verify.micropay.kr/v1/x402/check` and `POST https://verify.micropay.kr/v1/mpp/check`. See the
[service page](https://verify.micropay.kr) for details and limits.

## License

MIT. Questions and feedback: open an issue, or write to evevrythingjustice@gmail.com.
