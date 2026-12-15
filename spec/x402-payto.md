# `_x402-payto`: declare your x402 payment address in DNS

Version 1. Status: draft, in use by [x402 Verify](https://verify.micropay.kr).

An x402 seller answers `402` with a payment requirement that names a `payTo` address. If that answer is changed
on the way, or on the seller's own server, the agent pays a stranger. This record lets the seller say, in a
place that is managed separately from the server, which wallets it gets paid to.

## The record

One TXT record per wallet and network, at the exact host that serves the x402 endpoint.

```
Name:   _x402-payto.<host>                       e.g. _x402-payto.api.example.com
Type:   TXT
Value:  v=x402payto1; net=<network>; payto=<address>[; asset=<token>]; sig=<signature>
```

| Field | Required | Meaning |
| --- | --- | --- |
| `v` | yes | Always `x402payto1`. TXT values that don't start with it are ignored. |
| `net` | yes | CAIP-2 network, e.g. `eip155:8453` (Base). x402 v1 names such as `base` are accepted. |
| `payto` | yes | The receiving address. For `eip155` networks, `0x` and 40 hex digits. |
| `asset` | no | Token address. Without it, the wallet is declared for every token on that network. |
| `sig` | yes | Signature by the `payto` wallet over the text below (EIP-191 `personal_sign`, `0x` and 130 hex digits). |

## What is signed

Five lines joined with `\n`, no trailing newline. `0x` addresses in lower case.

```
x402-payto:v1
host:<host>
net:<network>
payto:<address, lower case>
asset:<token address, lower case, or * when there is none>
```

Only the owner of the receiving wallet can produce the signature, so changing DNS alone cannot swap the wallet.
Lines without a valid signature are ignored.

Sign it with Foundry, for example:

```
cast wallet sign --interactive "$(printf 'x402-payto:v1\nhost:api.example.com\nnet:eip155:8453\npayto:0x...\nasset:*')"
```

## Rules

- **Exact host only.** A record at `_x402-payto.api.example.com` covers `api.example.com` and nothing else,
  not `example.com` and not other subdomains. This keeps the owner of a shared host (for example a hosting
  platform's domain) from choosing wallets for its tenants.
- **Several lines are allowed.** Every validly signed line is an allowed wallet.
- **Per network.** If at least one valid line exists for the network named in a payment requirement, the
  requirement's `payTo` for that network must be one of the declared wallets. Networks without a line are not
  judged.
- **Long values.** A TXT value split into 255-byte strings is joined before reading.

## How x402 Verify reads it

Four observers on four clouds read the record over DNS-over-HTTPS, each starting with a different resolver,
and sign what they read. A reading counts when three of the four agree. Sellers can ask for an immediate read
from the [registration page](https://verify.micropay.kr/dns).

The answer to a check carries a `dns` block:

| `status` | Meaning |
| --- | --- |
| `declared` | A signed declaration was confirmed recently. A `payTo` not in it makes the verdict `differs`. |
| `none` | The observers found no declaration. |
| `stale` | A declaration exists but was not confirmed in the last three hours, so it is not used. |
| `unknown` | No reading yet. |

`valid_until` is the latest observer-signed read time plus three hours (fifty hours for `none`). Anyone can see
the current reading and each observer's signature at `GET https://verify.micropay.kr/v1/dns/<host>`.

## Not yet in this version

- An optional expiry field inside the record.
- A way to declare wallets for tenants of shared hosts.

Feedback is welcome in this repository's issues.
