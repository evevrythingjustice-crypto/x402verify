# `_x402-payto` DNS record

x402 Verify implements the **x402 Payout Proofs** draft (`x402payto1`) as written, rather than a format of its own:

<https://github.com/benmcalillycreative/x402-trust-board/blob/main/docs/payout-proof-spec.md>

An earlier version of this file described a different record under the same name. It was replaced to avoid two
formats for one record (see [x402-foundation/x402#4740](https://github.com/x402-foundation/x402/issues/4740)).

## What x402 Verify adds as a verifier

- **Independent reads.** Four observers on four clouds read `_x402-payto.<name>` over DNS-over-HTTPS, each starting
  with a different resolver, and sign what they read. A reading counts when three of the four agree. Anyone can
  check the signatures at `GET https://verify.micropay.kr/v1/dns/<host>`.
- **Signature required.** The draft makes `s=` optional. x402 Verify counts a line only when its wallet
  signature verifies; other lines are reported in `ignored_records`.
- **Names.** The resource's host and each parent up to the registrable domain, using the full Public Suffix List.
- **Approval instead of a timed hold (replaces draft section 7).** An address newly listed under a name counts only
  after the seller approves it: from the Telegram account linked at registration (linked by signing with an
  approved wallet), or by a signature from an address already approved for that name. Without approval it stays
  `held`. Removing an address takes effect at once. The first registration of a name needs a linked Telegram
  account, and then looks at the payment addresses the host quoted in the last 30 days (as finalized by the observers):

  | Payment history | Result |
  | --- | --- |
  | None, or only the address being registered | Approved |
  | Other addresses too, and this address for 14+ days | Approved |
  | Other addresses too, and this address for under 14 days | Every other `0x` address in the history must sign |
- **How an address was approved.** Each approved address carries `approved_by` and `approved_at`, so a
  reader can weigh a rotation by its evidence, strongest first: `old_wallet_signature` (a previously approved
  wallet signed for it), `history_wallets_signature` (first registration, every other wallet in the history
  signed), `payment_history` (first registration, 14+ days of history), `linked_account` (the Telegram account
  linked at registration), `first_registration` (no history, after linking Telegram), `operator`,
  `before_approvals`.
- **Well-known file (draft section 3.2), for sellers on shared hosting.** For a host on a shared-hosting suffix
  (the private section of the Public Suffix List, such as `vercel.app`), the observers also read
  `https://<host>/.well-known/x402-payto.json` without following redirects (64 KB, 20 entries), turn each `payTo`
  entry into an `x402payto1` line, and sign that, with the same three-of-four rule. It appears under the name
  `site:<host>`. DNS decides when it exists; the file counts only when every DNS name read clean with no record.
  Its level is `site_signed`, and it follows the same approval rules.
- **Freshness.** Every answer carries `valid_until` (latest observer-signed read + 3 hours). A record not confirmed
  in that window is reported as `stale` and not used.

## In a check

`POST /v1/x402/check` returns a `dns` block with `status`:

| `status` | Meaning |
| --- | --- |
| `match` | The quoted `payTo` is in the record for its chain family |
| `mismatch` | A record exists for that family and the quoted `payTo` isn't in it. The verdict is `differs` |
| `held` | The quoted `payTo` is in the record, but the seller has not approved it. The verdict is `differs` |
| `not_declared` | No record for that family |
| `stale` | A record exists but wasn't confirmed recently, so it isn't used |
| `unknown` | Not read yet, or a lookup was inconclusive |

## Not yet implemented

Forwarded lists for relays, the well-known file on hosts that aren't shared hosting, and ERC-1271 checks for
smart-contract wallets (their lines are not counted yet).
