# 35 — Late payments: where the paid-through date goes

OPERATOR decisions of 2026-12-11. P is a payment's paid-through end (`currentPeriodEnd`).
The CRM takes billing's `period_end` / `next_payment_date` as the truth for these cases,
so billing must give the same P in every case below. Billing deploys before or with the
CRM change that relies on it.

## Grace, past due, quarantine

`RENEWAL_GRACE_DAYS = 7`, then `RENEWAL_PAST_DUE_DAYS = 7` (`shared/src/schemas/payment.ts`).
Quarantine starts at P + 14 days. These are calendar windows after P, not the `PastDue`
status (the 0/1/3/5/7 retry ladder).

## A recurring checkout (`payment/domain.ts` `applyOnce`)

| The payer's recurring payment (live; else the one with the latest end) | Paid | The new period starts |
|---|---|---|
| live (Active/PastDue) | before P + 14 d | at P (stacked) |
| live | at or after P + 14 d | at the payment |
| renewal failed, or cancelled (the cancel counts as withdrawn) | before P + 14 d | at the later of P and the session's `startsAt` (the legacy paid-until), past or future, as a fresh row |
| same | at or after P + 14 d | at the payment, or at a later `startsAt` |
| same, but a card check created it and it never took money (P was the date the payer was paid elsewhere until) | — | at the payment |
| none, or only one-time payments | — | at the payment, or at a later `startsAt` |

A one-time checkout and a card check always count from the payment. A PastDue row with
a pending cancel still stacks at P. Promo days and cycles apply on top of the start.

"The latest end" picks the row that holds the real paid-until, not the newest row: a row
created later and closed early (a campaign purchase cancelled for an offer) never shadows
it. When ends tie, a row that took money outranks an unpaid card check, so a card check's
promise never hides the paid row (both end 7 Dec, paid 17 Dec → 7 Dec..4 Jan).

A future `startsAt` is a planned first start, not a late payment: the CRM's WayForPay
migration sets it to the payer's legacy paid-until, and it is the only caller that sets
one. Before P + 14 d the period starts at the later of the resumed P and `startsAt`,
past or future: `startsAt` is the payer's legacy paid-until, and paid time is never cut
(P28D: P = 7 Dec, paid 17 Dec, `startsAt` 25 Dec → 25 Dec..22 Jan; P = 7 Dec, paid 17 Dec,
`startsAt` 10 Dec → 10 Dec..7 Jan; P = 20 Dec, paid 10 Dec, `startsAt` 15 Dec →
20 Dec..17 Jan). At or after P + 14 d nothing is resumed: a future `startsAt` beats the
payment (P = 7 Dec, paid 21 Dec, `startsAt` 25 Dec → 25 Dec..22 Jan) and a past one is
ignored (P = 7 Dec, paid 21 Dec, `startsAt` 15 Dec → 21 Dec..18 Jan).
The general checkout API still accepts a future `startsAt` from any caller: that only the
migration sets one is a fact about today's callers, and nothing enforces it.

## A renewal or arrears card change (`advanceLocked`)

The same rule: stacked on P before P + 14 d; counted from the charge at or after it
(P = 7 Dec, a 28-day renewal credited 21 Dec → 18 Jan).

A payment the client made (an arrears card change) withdraws a pending cancel, as a
checkout does. Our own scheduled charge keeps any cancel present when it credits
(`advanceLocked(..., keepCancel = true)`), with no clock comparison: the scheduler only
charges a row with no cancel, so a cancel there now came while the charge was in flight,
and the client's last act was cancelling. They keep the period the charge paid for and lapse at its end.

## Known, left as is

- A period of 14 days or less resumed near P + 14 d can already be due when credited (P
  plus the period is not after the payment), so the next charge is due at once.
- A card check that never took money and lapsed: a new checkout counts from the payment,
  but an arrears card change on that row stacks at its P (the arrears path does not read
  the card-check fact).

## Refunds

A refund does not change any payment's dates here; it behaves as before this change. So
a payment whose last period was refunded is still resumed at P by a checkout before
P + 14 d. What a refund takes back is a separate change.
