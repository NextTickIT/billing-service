# 36 — Card change: a refunded verify charge

## 1. Why

An up-to-date subscription's card change has no money to collect, so it needs another way
to prove the new card and get its token. Both earlier ways failed in production:

- **0.01 USD Purchase** (`W4P_CARD_CHANGE_CHARGE_MINOR=1`): WayForPay declines it with
  1135, "Min amount failed", for a typed card, Apple Pay and Google Pay alike. From
  2026-11-11 to 2026-12-26 no such change succeeded.
- **0 UAH Card Verify** (`W4P_CARD_VERIFY_ENABLED`): many issuers refuse it. On card
  checks, 103 orders passed and 75 were declined.

The 1 USD charge with a refund, already used by card checks (`charge_refund`), passed on
122 orders, and every one was refunded.

A second defect made it worse: a change link was never released after a press, so after a
declined card the next press answered "This payment link is no longer valid".

## 2. Behaviour

- `card-change` and `method-change` for an **Active** subscription mint a `CardChange`
  session with `cardCheckMethod = 'charge_refund'`, in USD, for
  `W4P_CARD_CHECK_CHARGE_AMOUNT_MINOR` (default 100). The amount stays on the session, so
  changing the setting does not affect open links.
- `makeCardChangeStep` settles every charge of such a session ahead of the matchers:

| Provider says | Subscription | Event | Refund |
|---|---|---|---|
| Approved, with a token | new token, method = card, dates unchanged | `card_change_succeeded` | owed |
| Approved callback without a token | unchanged | `card_change_failed` | owed |
| Approved, poller copy (never has a token) | unchanged | none, the callback decides | owed |
| Approved on a used link | unchanged | none | owed |
| Declined / Expired | unchanged | `card_change_failed` | none |
| Refunded | unchanged | none | recorded |

- The charge is not subscription money: no fixation, no `recurring_payment_succeeded`, no
  `payment_refunded`, no quarantine. The refund runs through the `card_check_refund` task;
  if it cannot be made, `card_check_refund_failed` names the subscription.
- A **PastDue / RenewalFailed** subscription is unchanged: the link collects the arrears.
- A change link can be paid again by card after a decline. The same `orderReference` is handed
  out, so there is one order and no double capture. An owed link already sent to a
  provider takes no other method: nothing dedupes a slow card charge against a crypto
  order.
- A subscription cancelled while the payer pays gets no card: `card_change_failed`, and
  the charge is refunded.
- Crypto on a link minted without a method stays the free switch, also after a declined
  card. A link minted for a card is locked to card.

## 3. Deploy

- Stop the old worker first: it does not know these sessions and would record the 1 USD as
  a payment and never refund it. Do not roll back while such links are open.
- `W4P_CARD_VERIFY_ENABLED` and `W4P_CARD_CHANGE_CHARGE_MINOR` are no longer read; remove
  them from the environment.
- Links minted before the deploy keep their 0.01 USD charge and still fail. They expire
  within the session TTL; send a new link.
- Publish the backend before the page: the old page shows the amount without the refund
  note, while the new page on the old backend has nothing to announce.
