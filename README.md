# x402 Verify

Check an x402 payment requirement against independent observers before your agent pays.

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

## For sellers

Declare the wallets you get paid to with one signed DNS TXT record at `_x402-payto.<your host>`. Agents that
check with x402 Verify then refuse any other wallet on that network, even if your 402 answer is changed on the
way or on your server. The receiving wallet signs the record, so changing DNS alone cannot swap it.

- Set it up in five steps: <https://verify.micropay.kr/dns>
- Get a Telegram message when agents stop paying because your payment request no longer matches your record
- Record format: [`spec/x402-payto.md`](spec/x402-payto.md)

## How the check works

1. The observers call each watched x402 endpoint on a schedule and sign what they were asked to pay.
2. Three of four must agree before a requirement becomes the record.
3. Agreed records are batched into Merkle roots and anchored hourly on Base Sepolia.
4. When your agent asks, the service compares the requirement it got with the record and the seller's DNS
   declaration, and answers `match`, `differs`, `changed` or one of the "no record" answers.

API: `POST https://verify.micropay.kr/v1/x402/check`. See the [service page](https://verify.micropay.kr) for
details and limits.

## License

MIT. Questions and feedback: open an issue, or write to evevrythingjustice@gmail.com.
