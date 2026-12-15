# `_x402-payto` DNS record

x402 Verify implements the **x402 Payout Proofs** draft (`x402payto1`) as written, rather than a format of its own:

<https://github.com/benmcalillycreative/x402-trust-board/blob/main/docs/payout-proof-spec.md>

An earlier version of this file described a different record under the same name. It was replaced to avoid two
formats for one record (see [x402-foundation/x402#4740](https://github.com/x402-foundation/x402/issues/4740)).

## What x402 Verify adds as a verifier

- **Independent reads.** Four observers on four clouds read `_x402-payto.<name>` over DNS-over-HTTPS, each starting
  with a different resolver, and sign what they read. A reading counts when three of the four agree. Anyone can
  check the signatures at `GET https://verify.micropay.kr/v1/dns/<host>`.
- **Names.** The resource's host and each parent up to the registrable domain, using the full Public Suffix List.
- **History and hold (draft section 7).** An address newly listed under a name is held for 72 hours. A name's first
  proof counts at once if the host was already quoting that address in the last 30 days, or has no history.
  Sellers can get a Telegram message whenever their record changes.
- **Freshness.** Every answer carries `valid_until` (latest observer-signed read + 3 hours). A record not confirmed
  in that window is reported as `stale` and not used.

## In a check

`POST /v1/x402/check` returns a `dns` block with `status`:

| `status` | Meaning |
| --- | --- |
| `match` | The quoted `payTo` is in the record for its chain family |
| `mismatch` | A record exists for that family and the quoted `payTo` isn't in it. The verdict is `differs` |
| `held` | The quoted `payTo` was added less than 72 hours ago. The verdict is `differs` |
| `not_declared` | No record for that family |
| `stale` | A record exists but wasn't confirmed recently, so it isn't used |
| `unknown` | Not read yet, or a lookup was inconclusive |

## Not yet implemented

The well-known file (`/.well-known/x402-payto.json`), forwarded lists for relays, and ERC-1271 checks for
smart-contract wallets (reported as `unverifiable`).
