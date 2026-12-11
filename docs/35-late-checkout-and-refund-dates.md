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

| The payer's newest recurring payment | Paid | The new period starts |
|---|---|---|
| live (Active/PastDue) | before P + 14 d | at P (stacked) |
| live | at or after P + 14 d | at the payment |
| renewal failed, or cancelled (the cancel counts as withdrawn) | before P + 14 d | at P, as a fresh row; the session's `startsAt` does not move it |
| same | at or after P + 14 d | at the payment |
| same, but a card check created it and it never took money (P was the date the payer was paid elsewhere until) | — | at the payment |
| none, or only one-time payments | — | at the payment |

A one-time checkout and a card check always count from the payment. A PastDue row with
a pending cancel still stacks at P. Promo days and cycles apply on top of the start.

## A renewal or arrears card change (`advanceLocked`)

The same rule: stacked on P before P + 14 d; counted from the charge at or after it
(P = 7 Dec, a 28-day renewal credited 21 Dec → 18 Jan). Either way the credit withdraws
a pending cancel, as a checkout does (`advanceAfterSuccess` clears `cancelRequestedAt`).

## Refunds

A refund does not change any payment's dates here; it behaves as before this change. So
a payment whose last period was refunded is still resumed at P by a checkout before
P + 14 d. What a refund takes back is a separate change.
