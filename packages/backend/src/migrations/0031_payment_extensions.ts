import { SqlClient } from '@effect/sql';
import { Effect } from 'effect';

/**
 * Migration 0031 — which money bought a payment's current end (docs/35).
 *
 * `payment_extensions`: one row per provider order that moved a payment's end — a paid
 * checkout (create or stack) or a credited renewal / arrears card change. `endBefore` is
 * the end the payment had before that order (NULL on the order that created the row),
 * `previousExtensionId` the extension that was current then. One row per (payment, order).
 *
 * `payments."currentExtensionId"`: the extension that bought the current end, or NULL
 * when no recorded order did (a payment from before this migration, a card check, a
 * refund that lapsed it). A refund reverts only that extension — by identity, never by
 * comparing dates. `payments."periodRefunded"`: the time ending at the current end has no
 * money behind it because a refund took it back, so a later payment never resumes it.
 *
 * Backfill: a payment whose latest success that reported a window has a stored
 * `payment_refunded` carries a refunded current period (refunds before this migration
 * never moved the dates); a card check that never took money has no paid period to
 * mark. Driven by the refund events, which are few; the
 * `domain_events ("aggregateId")` index serves it and the same check at refund time for an
 * order from before this migration (`ChargeRepo.lockRefundTarget`). Building the index
 * blocks outbox writes while it scans the table.
 *
 * Additive only (a new table, two columns with defaults), so the previous image keeps
 * writing valid rows during a rolling deploy.
 */
export default Effect.flatMap(SqlClient.SqlClient, (sql) =>
  Effect.all(
    [
      sql`
        CREATE TABLE IF NOT EXISTS payment_extensions (
          id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          "paymentId"           uuid NOT NULL REFERENCES payments (id),
          "orderRef"            text NOT NULL,
          "endBefore"           timestamptz,
          "endAfter"            timestamptz NOT NULL,
          "previousExtensionId" uuid REFERENCES payment_extensions (id),
          "createdAt"           timestamptz NOT NULL DEFAULT now(),
          UNIQUE ("paymentId", "orderRef")
        )
      `,
      sql`ALTER TABLE payments ADD COLUMN IF NOT EXISTS "currentExtensionId" uuid REFERENCES payment_extensions (id)`,
      sql`ALTER TABLE payments ADD COLUMN IF NOT EXISTS "periodRefunded" boolean NOT NULL DEFAULT false`,
      sql`CREATE INDEX IF NOT EXISTS domain_events_aggregate_id ON domain_events ("aggregateId")`,
      sql`
        UPDATE payments p SET "periodRefunded" = true
        FROM (SELECT DISTINCT "aggregateId" FROM domain_events
              WHERE name = 'payment_refunded') r
        WHERE p.id::text = r."aggregateId"
          AND NOT (p."firstCharge" = 'card_check' AND p."firstMoneyAt" IS NULL)
          AND (SELECT s.id FROM domain_events s
               WHERE s."aggregateId" = r."aggregateId"
                 AND s.name IN ('initial_payment_succeeded', 'recurring_payment_succeeded',
                                'one_time_purchase_succeeded')
                 AND s.payload->>'periodEnd' IS NOT NULL
               ORDER BY s."createdAt" DESC, s.id DESC
               LIMIT 1)
              IN (SELECT x.payload->>'originalEventId' FROM domain_events x
                  WHERE x.name = 'payment_refunded' AND x."aggregateId" = r."aggregateId")
      `,
    ],
    { discard: true },
  ),
);
