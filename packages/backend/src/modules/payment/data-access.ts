import { SqlClient } from '@effect/sql';
import type { SqlError, Statement } from '@effect/sql';
import {
  type CreatePayment,
  type FirstCharge,
  type Metadata,
  Payment,
  PaymentStatus,
} from '@billing-service/shared';
import { Effect, Option, Schema } from 'effect';

import { columnList } from '@/infra/db/columns.js';
import { requireRow } from '@/infra/db/rows.js';
import { CampaignApplied } from '@/modules/payment/contracts.js';

/** New billing terms applied when a checkout extends an existing payment. */
export interface ExtendPayment {
  readonly amount: number;
  readonly currency: number;
  readonly method: number;
  readonly period: string;
  readonly currentPeriodStart: Date;
  readonly currentPeriodEnd: Date;
  readonly nextPaymentDate: Date;
  readonly recurringTokenRef: string | null;
  /**
   * Absent/null means KEEP the stored value, never clear it — the extend query COALESCEs
   * rather than assigning. Every other field here is a flat overwrite, so writing this one
   * the obvious way (`metadata = ${input.metadata}`) would null the payment's intent on
   * every renewal, which supplies none.
   */
  readonly metadata?: Record<string, unknown> | null | undefined;
}

/** Retry state after a failed recurring charge (FR-005). */
export interface RetryState {
  readonly firstFailureAt: Date;
  readonly retryAttempt: number;
  readonly nextPaymentDate: Date;
}

/** What a defer wrote: the new paid-through end and the defer revision it set. */
export interface DeferredTo {
  readonly newPeriodEnd: Date;
  readonly revision: number;
}

/** Anchor pair written on a successful charge advance. */
export interface AdvanceAnchor {
  readonly currentPeriodStart: Date;
  readonly currentPeriodEnd: Date;
  readonly nextPaymentDate: Date;
}

/**
 * Payment persistence (FR-003/004/005). Same `(sql) => (input)` shape as the
 * other repos; columns are the shared field names verbatim. `extend`/`advanceAfter
 * Success` reset the retry state (a good payment restores standing).
 */
/**
 * Why a payment's end may not be resumed or stacked on (OPERATOR 2026-12-11). `refunded`:
 * a refund took back the money behind the time ending there (`periodRefunded`), so that
 * time never resumes. `unpaidCardCheck`: a card check created the payment and it never
 * took money — its end was the date the payer was paid elsewhere until, not time billing
 * sold.
 */
export interface ResumeFacts {
  readonly refunded: boolean;
  readonly unpaidCardCheck: boolean;
}

/** An order's money moved a payment's end from `endBefore` (null: the order created the
 * row) to `endAfter` (`PaymentRepo.recordExtension`). */
export interface ExtensionInput {
  readonly orderRef: string;
  readonly endBefore: Date | null;
  readonly endAfter: Date;
}

export interface PaymentRepo {
  /** Run `effect` in one transaction; nested calls become savepoints. */
  readonly transaction: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SqlError.SqlError, R>;
  /** Backfill the receipt address for an existing payer; resolves to the row count. */
  readonly setEmail: (
    externalUserId: string,
    email: string,
  ) => Effect.Effect<number, SqlError.SqlError>;
  /**
   * The user's live RECURRING payment that create-or-extend acts on: Active, or PastDue
   * (a renewal mid-retry — incl. a crypto manual-renewal prompt that flipped it to
   * PastDue). A paid checkout REVIVES that row in place instead of minting a duplicate.
   * Active is preferred over PastDue (Active-first order) so an existing Active is never
   * revive-collided with the `payments_one_active_per_user` unique index. RenewalFailed
   * is terminal (docs/28 D4) and excluded — a post-failure checkout starts a fresh row;
   * one-time and Cancelled are excluded too.
   */
  /**
   * Payments whose next charge falls on the Kyiv calendar day `noticeDays` from now —
   * the population an advance notice targets.
   *
   * Kyiv, not UTC: "3 days before" is a human statement about a calendar, and a charge
   * at 21:30 UTC already belongs to the next local day. Deliberately includes
   * token-less (crypto) payments, which get a manual-pay prompt rather than an
   * autocharge and so need the warning at least as much. Deliberately excludes anything
   * mid-retry (`status` past Active, or a ladder in progress) — a retry is a failure
   * being worked through, not a scheduled charge — and anything with a cancellation
   * pending, where the scheduler will never charge and the notice would be a lie.
   *
   * `noticeDays` is cast explicitly: a bound parameter reaches Postgres untyped, and
   * `date + unknown` is ambiguous (42725), so without the cast this whole sweep fails
   * at runtime while every unit test against a fake repo still passes.
   *
   * `"nextPaymentDate" <= "currentPeriodEnd"` skips a sub the near-due guard deferred
   * (`deferCharge`): it gets no second notice and no second pay-now link for the deferred
   * date. On-time subs always satisfy it (the two dates are equal).
   */
  readonly findUpcomingForNotice: (
    noticeDays: number,
    limit: number,
  ) => Effect.Effect<readonly Payment[], SqlError.SqlError>;
  readonly findActiveRecurringByExternalUser: (
    externalUserId: string,
  ) => Effect.Effect<Option.Option<Payment>, SqlError.SqlError>;
  readonly findById: (
    id: string,
  ) => Effect.Effect<Option.Option<Payment>, SqlError.SqlError>;
  /**
   * `findById` under a row lock (`FOR UPDATE`), held until the surrounding transaction
   * ends. Every writer of `currentPeriodEnd` that computes a new end in code re-reads
   * the row through this first, so two writers can never both build on the same stale
   * end and lose one's paid time. Meaningless outside a transaction.
   */
  readonly lockById: (
    id: string,
  ) => Effect.Effect<Option.Option<Payment>, SqlError.SqlError>;
  /**
   * Serialise the writers that choose a payer's recurring payment (a recurring checkout,
   * the credit of an approved scheduled charge) on a transaction-scoped advisory lock,
   * taken before any payment row lock. Two of them can then never both find "no live
   * payment" and leave two Active rows. Keyed apart from the checkout-session lock on the
   * same id, which a settlement may already hold. Meaningless outside a transaction.
   */
  readonly lockPayer: (
    externalUserId: string,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /** Payments due to be charged now (active or in the retry window). */
  readonly findDue: (
    now: Date,
    limit: number,
  ) => Effect.Effect<readonly Payment[], SqlError.SqlError>;
  readonly insert: (
    input: CreatePayment,
  ) => Effect.Effect<Payment, SqlError.SqlError>;
  /**
   * The stack write of a paid prolongation: adopt the new terms, method and token, make
   * the row Active, reset dunning, and clear a pending cancel (a paid prolongation
   * un-cancels). The anchors are computed by the caller from a `lockById` read.
   */
  readonly extend: (
    id: string,
    input: ExtendPayment,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /**
   * The write of a credited renewal or arrears charge: the anchors, Active, dunning reset,
   * and a pending cancel withdrawn — the client paying un-cancels, as a paid prolongation
   * does (OPERATOR 2026-12-11). With `keepCancel`, any cancel present is kept: our own
   * auto-charge only starts on a row with none, so a cancel there now arrived while the
   * charge was in flight, and the client's last act was cancelling.
   */
  readonly advanceAfterSuccess: (
    id: string,
    anchor: AdvanceAnchor,
    keepCancel?: boolean,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly recordRetry: (
    id: string,
    state: RetryState,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly markRenewalFailed: (
    id: string,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly findByExternalUser: (
    externalUserId: string,
  ) => Effect.Effect<readonly Payment[], SqlError.SqlError>;
  /**
   * What decides whether a checkout may resume the payment's `currentPeriodEnd`. See
   * `ResumeFacts`.
   */
  readonly resumeFacts: (
    id: string,
  ) => Effect.Effect<ResumeFacts, SqlError.SqlError>;
  /**
   * Record that `ext.orderRef`'s money bought the payment's current end (docs/35): a
   * `payment_extensions` row chained to the extension current before it, made current,
   * and the period no longer refunded. A second record of the same order is a no-op.
   * Called in the crediting transaction, after the write that moved the end.
   */
  readonly recordExtension: (
    id: string,
    ext: ExtensionInput,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /** Payments whose cached contact name/username/email/phone matches the query
   * (case-insensitive substring) — the operator's search-by-name. */
  readonly findByContactName: (
    query: string,
  ) => Effect.Effect<readonly Payment[], SqlError.SqlError>;
  /**
   * All payments, newest first — the operator's default table view. An optional
   * filter narrows by status buckets and/or the derived "cancelling" state.
   */
  readonly listAll: (
    limit: number,
    filter?: PaymentListFilter,
  ) => Effect.Effect<readonly Payment[], SqlError.SqlError>;
  /**
   * Cancel a payment from any non-terminal state. Active/PastDue soft-cancel
   * (flagged for lapse at the next due tick, status unchanged); a terminal
   * RenewalFailed flips straight to `cancelled` (no future tick to lapse it).
   * Returns the stamped `cancelRequestedAt` on success, `None` when already cancelled
   * or already flagged (the route 422s). The timestamp is the occurrence discriminator:
   * the queue idemKey and the event key both derive from it, so every layer agrees on
   * one value and a repeat of the SAME cancellation cannot look like a new one.
   */
  readonly requestCancel: (
    id: string,
  ) => Effect.Effect<Option.Option<Date>, SqlError.SqlError>;
  /**
   * Reverse a pending cancel within the grace window; None if none was pending.
   * Returns the row's new `updatedAt` — the instant the DATABASE recorded this
   * reactivation — so the caller keys its queue message on the occurrence rather than on
   * its own `Date.now()`, which differs per request and would make a redelivery a second
   * event. Same rule as the cancel path's `cancelRequestedAt`.
   */
  readonly clearCancelRequest: (
    id: string,
  ) => Effect.Effect<Option.Option<Date>, SqlError.SqlError>;
  /**
   * At the due date, flip a cancel-pending live payment to `cancelled`. Returns true
   * iff it flipped. Guarded on the row still being due: a lapse enqueued before a paid
   * prolongation or defer moved the due date is a no-op. With `dueAtMs` (the due date the
   * lapse was enqueued for) the guard is "still due on exactly that date", which holds
   * whatever the DB clock says; without it (a message from before `dueAt` existed) it
   * falls back to `nextPaymentDate <= now()`.
   */
  readonly markCancelledLapsed: (
    id: string,
    dueAtMs?: number,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  /**
   * Terminal cancel driven by an upstream (SendPulse) signal at charge time: flip
   * an Active/PastDue payment straight to `cancelled` (no lapse tick needed).
   * Returns the stamped `cancelRequestedAt`, or None if it was already terminal, or if it
   * is no longer due at `now` (a prolongation moved it after the scheduler's snapshot).
   */
  readonly cancelUpstream: (
    id: string,
    now: Date,
  ) => Effect.Effect<Option.Option<Date>, SqlError.SqlError>;
  /**
   * Deferral: push the paid-through anchor of an active payment by `days` whole UTC days
   * and re-derive the next date from it. Relative in SQL, so it needs no lock and never
   * erases time another writer added. Returns the new `currentPeriodEnd` and the defer
   * revision the same statement set, or None when the payment is not active.
   */
  readonly defer: (
    id: string,
    days: number,
  ) => Effect.Effect<Option.Option<DeferredTo>, SqlError.SqlError>;
  /**
   * The near-due pay-now guard's deferral (B9): move only `nextPaymentDate` of an Active,
   * ladder-free payment to `nextPaymentDate`. This is the one writer that sets an Active,
   * ladder-free `nextPaymentDate` not derived from `currentPeriodEnd`. It cannot drift: the
   * next success stacks from the anchor (`currentPeriodEnd`), not from this date. Unlike the
   * operator `defer` (`payment_deferred`), it leaves `currentPeriodEnd` alone, and the
   * resulting `nextPaymentDate > currentPeriodEnd` is what keeps the guard one-shot.
   */
  readonly deferCharge: (
    id: string,
    nextPaymentDate: Date,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /**
   * Record that the order `ref` is the payment's first money that credited a period: set
   * `firstMoneyAt`/`firstMoneyRef` once, never overwritten. Called in the crediting
   * transaction, under the row lock the caller already holds.
   */
  readonly markFirstMoney: (
    id: string,
    ref: string,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /** Rewrite only the stored token — a card change must not shift any date. */
  readonly updateToken: (
    id: string,
    recToken: string,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /** Record the subscription's payment method (0=Card, 1=Crypto) — a method change.
   * A label the checkout page preselects and events report; it shifts no date. */
  readonly setMethod: (
    id: string,
    method: number,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /** Drop the stored recurring token, so the scheduler prompts a manual (crypto) renewal
   * next cycle instead of autocharging a card (docs/28). Shifts no date. */
  readonly clearToken: (id: string) => Effect.Effect<void, SqlError.SqlError>;
  /**
   * Remap every payment of one opaque external user to another (docs/31), returning
   * how many rows moved. Fails with a unique-violation SqlError when both ids hold an
   * active recurring payment (the one-active-per-user index) — the caller maps it to a
   * Conflict. `externalUserId` is carried verbatim (AC9); only the owning id changes.
   */
  readonly renameExternalUser: (
    from: string,
    to: string,
  ) => Effect.Effect<number, SqlError.SqlError>;
}

/**
 * The operator list filter (docs/23): a set of status buckets OR'd together,
 * with `cancelling` as a derived bucket (`active AND cancelRequestedAt NOT NULL`)
 * — modelled as a boolean, not a `PaymentStatus`, since it is not an enum value.
 */
export interface PaymentListFilter {
  readonly statuses?: readonly PaymentStatus[];
  readonly cancelling?: boolean;
}

const COLUMNS = columnList(Payment.fields);

const findUpcomingForNotice =
  (sql: SqlClient.SqlClient) => (noticeDays: number, limit: number) =>
    sql<Payment>`
      SELECT ${sql.unsafe(COLUMNS)} FROM payments
      WHERE recurring = true
        AND status = ${PaymentStatus.Active}
        AND "cancelRequestedAt" IS NULL
        AND "firstFailureAt" IS NULL
        AND "retryAttempt" = 0
        AND "nextPaymentDate" <= "currentPeriodEnd"
        AND ("nextPaymentDate" AT TIME ZONE 'Europe/Kyiv')::date
            = ((now() AT TIME ZONE 'Europe/Kyiv')::date + ${noticeDays}::int)
      ORDER BY "nextPaymentDate"
      LIMIT ${limit}
    `;

const findActiveRecurringByExternalUser =
  (sql: SqlClient.SqlClient) => (externalUserId: string) =>
    sql<Payment>`
      SELECT ${sql.unsafe(COLUMNS)} FROM payments
      WHERE "externalUserId" = ${externalUserId}
        AND recurring = true
        AND status IN (${PaymentStatus.Active}, ${PaymentStatus.PastDue})
      ORDER BY status, "createdAt" DESC
      LIMIT 1
    `.pipe(Effect.map((rows) => Option.fromNullable(rows[0])));

const findById = (sql: SqlClient.SqlClient) => (id: string) =>
  sql<Payment>`
    SELECT ${sql.unsafe(COLUMNS)} FROM payments WHERE id = ${id}
  `.pipe(Effect.map((rows) => Option.fromNullable(rows[0])));

const lockById = (sql: SqlClient.SqlClient) => (id: string) =>
  sql<Payment>`
    SELECT ${sql.unsafe(COLUMNS)} FROM payments WHERE id = ${id} FOR UPDATE
  `.pipe(Effect.map((rows) => Option.fromNullable(rows[0])));

const lockPayer = (sql: SqlClient.SqlClient) => (externalUserId: string) =>
  sql`SELECT pg_advisory_xact_lock(hashtext(${`payer:${externalUserId}`}))`.pipe(
    Effect.asVoid,
  );

const findDue = (sql: SqlClient.SqlClient) => (now: Date, limit: number) =>
  sql<Payment>`
    SELECT ${sql.unsafe(COLUMNS)} FROM payments
    WHERE status IN (${PaymentStatus.Active}, ${PaymentStatus.PastDue})
      AND recurring = true
      AND "nextPaymentDate" <= ${now}
    ORDER BY "nextPaymentDate"
    LIMIT ${limit}
    FOR UPDATE SKIP LOCKED
  `;

const insert = (sql: SqlClient.SqlClient) => (input: CreatePayment) =>
  sql<Payment>`
    INSERT INTO payments
      ("externalUserId", amount, currency, method, period, status, recurring,
       "currentPeriodStart", "currentPeriodEnd", "nextPaymentDate",
       "recurringTokenRef", "firstFailureAt", "retryAttempt", metadata, "firstCharge")
    VALUES
      (${input.externalUserId}, ${input.amount}, ${input.currency}, ${input.method},
       ${input.period}, ${input.status}, ${input.recurring}, ${input.currentPeriodStart},
       ${input.currentPeriodEnd}, ${input.nextPaymentDate},
       ${input.recurringTokenRef}, ${input.firstFailureAt}, ${input.retryAttempt},
       ${input.metadata == null ? null : JSON.stringify(input.metadata)}::jsonb,
       ${input.firstCharge ?? 'now'})
    RETURNING ${sql.unsafe(COLUMNS)}
  `.pipe(Effect.flatMap(requireRow));

const extend =
  (sql: SqlClient.SqlClient) => (id: string, input: ExtendPayment) => {
    // COALESCE below, not assignment — and this value is what decides which. A renewal
    // supplies no metadata and must leave the declared intent standing, so absent/null
    // becomes a SQL NULL meaning KEEP. An explicitly supplied object (including an empty
    // one) is a declaration and replaces what is stored. Every other column in this
    // statement is a flat overwrite; writing this one the same way would wipe the payment's
    // intent on every renewal.
    const metadata =
      input.metadata === undefined || input.metadata === null
        ? null
        : JSON.stringify(input.metadata);
    return sql`
      UPDATE payments
      SET amount = ${input.amount}, currency = ${input.currency}, method = ${input.method},
          period = ${input.period}, status = ${PaymentStatus.Active},
          "currentPeriodStart" = ${input.currentPeriodStart},
          "currentPeriodEnd" = ${input.currentPeriodEnd},
          "nextPaymentDate" = ${input.nextPaymentDate},
          "recurringTokenRef" = ${input.recurringTokenRef},
          metadata = COALESCE(${metadata}::jsonb, metadata),
          "firstFailureAt" = NULL, "retryAttempt" = 0, "cancelRequestedAt" = NULL,
          "updatedAt" = now()
      WHERE id = ${id}
    `.pipe(Effect.asVoid);
  };

const advanceAfterSuccess =
  (sql: SqlClient.SqlClient) =>
  (id: string, anchor: AdvanceAnchor, keepCancel = false) =>
    sql`
      UPDATE payments
      SET status = ${PaymentStatus.Active},
          "currentPeriodStart" = ${anchor.currentPeriodStart},
          "currentPeriodEnd" = ${anchor.currentPeriodEnd},
          "nextPaymentDate" = ${anchor.nextPaymentDate},
          "firstFailureAt" = NULL, "retryAttempt" = 0,
          "cancelRequestedAt" = CASE
            WHEN ${keepCancel} THEN "cancelRequestedAt"
          END,
          "updatedAt" = now()
      WHERE id = ${id}
    `.pipe(Effect.asVoid);

const recordRetry =
  (sql: SqlClient.SqlClient) => (id: string, state: RetryState) =>
    sql`
      UPDATE payments
      SET status = ${PaymentStatus.PastDue},
          "firstFailureAt" = ${state.firstFailureAt},
          "retryAttempt" = ${state.retryAttempt},
          "nextPaymentDate" = ${state.nextPaymentDate}, "updatedAt" = now()
      WHERE id = ${id}
    `.pipe(Effect.asVoid);

const markRenewalFailed = (sql: SqlClient.SqlClient) => (id: string) =>
  sql`
    UPDATE payments SET status = ${PaymentStatus.RenewalFailed},
      "updatedAt" = now() WHERE id = ${id}
  `.pipe(Effect.asVoid);

const findByExternalUser =
  (sql: SqlClient.SqlClient) => (externalUserId: string) =>
    sql<Payment>`
      SELECT ${sql.unsafe(COLUMNS)} FROM payments
      WHERE "externalUserId" = ${externalUserId}
      ORDER BY "createdAt" DESC
    `;

const resumeFacts = (sql: SqlClient.SqlClient) => (id: string) =>
  sql<ResumeFacts>`
    SELECT "periodRefunded" AS refunded,
      ("firstCharge" = 'card_check' AND "firstMoneyAt" IS NULL) AS "unpaidCardCheck"
    FROM payments
    WHERE id = ${id}
  `.pipe(
    Effect.map(
      (rows) => rows[0] ?? { refunded: false, unpaidCardCheck: false },
    ),
  );

const findByContactName = (sql: SqlClient.SqlClient) => (query: string) => {
  const like = `%${query}%`;
  return sql<Payment>`
    SELECT ${sql.unsafe(COLUMNS)} FROM payments
    WHERE "externalUserId" IN (
      SELECT "externalUserId" FROM contacts
      WHERE name ILIKE ${like} OR username ILIKE ${like}
         OR email ILIKE ${like} OR phone ILIKE ${like}
    )
    ORDER BY "createdAt" DESC
  `;
};

/**
 * Turn the filter into disjoint status buckets OR'd together. The `active` and
 * `past_due` buckets exclude cancel-pending rows (those render under the derived
 * `cancelling` bucket) — a soft-cancel can now sit on either an Active or a PastDue
 * payment (docs/24). Raw `IN (…)` — not `sql.in`, whose pg quirk drops the `IN`
 * keyword (CLAUDE.md §5).
 */
const listFilterConditions = (
  sql: SqlClient.SqlClient,
  filter: PaymentListFilter,
): readonly Statement.Fragment[] => {
  const conditions: Statement.Fragment[] = [];
  for (const status of filter.statuses ?? []) {
    conditions.push(
      status === PaymentStatus.Active || status === PaymentStatus.PastDue
        ? sql`(status = ${status} AND "cancelRequestedAt" IS NULL)`
        : sql`status = ${status}`,
    );
  }
  if (filter.cancelling === true) {
    conditions.push(
      sql`(status IN (${PaymentStatus.Active}, ${PaymentStatus.PastDue})
           AND "cancelRequestedAt" IS NOT NULL)`,
    );
  }
  return conditions;
};

const listAll =
  (sql: SqlClient.SqlClient) => (limit: number, filter?: PaymentListFilter) => {
    const conditions =
      filter === undefined ? [] : listFilterConditions(sql, filter);
    const where =
      conditions.length === 0 ? sql`` : sql`WHERE ${sql.or(conditions)}`;
    return sql<Payment>`
      SELECT ${sql.unsafe(COLUMNS)} FROM payments
      ${where}
      ORDER BY "createdAt" DESC
      LIMIT ${limit}
    `;
  };

// Cancel is allowed from any non-terminal state: Active and PastDue soft-cancel —
// they stay put and lapse at the next scheduler tick (chargeOne sees
// `cancelRequestedAt` and skips the charge). A terminal RenewalFailed has no future
// tick to lapse it (findDue selects only Active/PastDue), so it flips straight to
// Cancelled here. An already-Cancelled or already-pending payment is a no-op.
// Returns the stamped `cancelRequestedAt` rather than a bare boolean: it is the
// discriminator that makes THIS cancellation distinguishable from the next one, and
// both the queue key and the event key derive from it. Taking it from `RETURNING`
// rather than a second `now()` keeps every layer on one value — a wall-clock capture
// at enqueue would make a double-clicked cancel look like two occurrences.
const requestCancel = (sql: SqlClient.SqlClient) => (id: string) =>
  sql<{ readonly cancelRequestedAt: Date }>`
    UPDATE payments
    SET "cancelRequestedAt" = now(),
        status = CASE WHEN status = ${PaymentStatus.RenewalFailed}
                      THEN ${PaymentStatus.Cancelled} ELSE status END,
        "updatedAt" = now()
    WHERE id = ${id}
      AND status IN (${PaymentStatus.Active}, ${PaymentStatus.PastDue}, ${PaymentStatus.RenewalFailed})
      AND "cancelRequestedAt" IS NULL
    RETURNING "cancelRequestedAt"
  `.pipe(Effect.map((rows) => Option.fromNullable(rows[0]?.cancelRequestedAt)));

const clearCancelRequest = (sql: SqlClient.SqlClient) => (id: string) =>
  sql<{ readonly updatedAt: Date }>`
    UPDATE payments SET "cancelRequestedAt" = NULL, "updatedAt" = now()
    WHERE id = ${id}
      AND status IN (${PaymentStatus.Active}, ${PaymentStatus.PastDue})
      AND "cancelRequestedAt" IS NOT NULL
    RETURNING "updatedAt"
  `.pipe(Effect.map((rows) => Option.fromNullable(rows[0]?.updatedAt)));

// The guard does not check WHICH cancellation the message lapses. A stale message for an
// earlier cancellation A, run after a reactivation and a fresh cancellation B of the same
// due date, flips the row correctly and publishes exactly one `renewal_failed` — but under
// A's id (`cancelLapsed` keys on the message's stamp). Status and count are right; only
// the event id names the older cancellation.
//
// The lapse key (`lapse:{id}:{dueMs}:{cancelRequestedAt}`) dedupes forever, so the guard
// must never depend on the DB clock having reached a due date the app clock already
// passed: compare to the enqueued due date itself, at the millisecond precision a JS Date
// carries.
const markCancelledLapsed =
  (sql: SqlClient.SqlClient) => (id: string, dueAtMs?: number) =>
    sql<{ readonly id: string }>`
      UPDATE payments SET status = ${PaymentStatus.Cancelled}, "updatedAt" = now()
      WHERE id = ${id} AND "cancelRequestedAt" IS NOT NULL
        AND status IN (${PaymentStatus.Active}, ${PaymentStatus.PastDue})
        AND ${
          dueAtMs === undefined
            ? sql`"nextPaymentDate" <= now()`
            : sql`date_trunc('milliseconds', "nextPaymentDate") = ${new Date(dueAtMs)}`
        }
      RETURNING id
    `.pipe(Effect.map((rows) => rows.length > 0));

// Returns its stamp for the same reason as `requestCancel`: `payment_cancelled` from
// this path keys on `cancelRequestedAt`, so an upstream cancel and an operator cancel of
// the SAME cancellation still collapse to one event (the deliberate cross-path dedupe),
// while a later cancellation after a reactivation is reported as its own.
const cancelUpstream = (sql: SqlClient.SqlClient) => (id: string, now: Date) =>
  sql<{ readonly cancelRequestedAt: Date }>`
    UPDATE payments
    SET status = ${PaymentStatus.Cancelled},
        -- COALESCE, not now(): an operator soft-cancel has already stamped this, and
        -- overwriting it would emit a SECOND payment_cancelled under a different key
        -- for what is one cancellation. Keeping the first stamp preserves the
        -- deliberate collapse between the operator and upstream paths.
        "cancelRequestedAt" = COALESCE("cancelRequestedAt", now()),
        "updatedAt" = now()
    WHERE id = ${id}
      AND status IN (${PaymentStatus.Active}, ${PaymentStatus.PastDue})
      AND "nextPaymentDate" <= ${now}
    RETURNING "cancelRequestedAt"
  `.pipe(Effect.map((rows) => Option.fromNullable(rows[0]?.cancelRequestedAt)));

// Both SETs read the pre-update "currentPeriodEnd", so the next date is derived from the
// same old anchor as the new end. `hours => 24 * days` is UTC-day arithmetic, matching
// `computeDeferral`; `days =>` would follow the session time zone across DST.
const defer = (sql: SqlClient.SqlClient) => (id: string, days: number) =>
  sql<DeferredRow>`
    UPDATE payments
    SET "currentPeriodEnd" = "currentPeriodEnd" + make_interval(hours => 24 * ${days}::int),
        "nextPaymentDate" = "currentPeriodEnd" + make_interval(hours => 24 * ${days}::int),
        "deferRevision" = "deferRevision" + 1,
        "updatedAt" = now()
    WHERE id = ${id} AND status = ${PaymentStatus.Active}
    RETURNING "currentPeriodEnd", "deferRevision"
  `.pipe(Effect.map(deferredTo));

interface DeferredRow {
  readonly currentPeriodEnd: Date;
  readonly deferRevision: number;
}

const deferredTo = (rows: readonly DeferredRow[]): Option.Option<DeferredTo> =>
  Option.map(Option.fromNullable(rows[0]), (row) => ({
    newPeriodEnd: row.currentPeriodEnd,
    revision: row.deferRevision,
  }));

/** What a handover defer decides on, read under the payment's row lock. `charged`: the
 * payment has taken money that credited a period (`firstMoneyAt`, written in the
 * crediting transaction — the scheduler's approval included — so a receipt still in the
 * queue cannot hide it). A small card-change charge credits nothing and does not count. */
export interface DeferTarget {
  readonly status: PaymentStatus;
  readonly firstCharge: FirstCharge;
  readonly nextPaymentDate: Date;
  readonly deferRevision: number;
  readonly charged: boolean;
}

/**
 * The handover-defer target under a row lock held to the end of the surrounding
 * transaction (the idempotency ledger's). The lock is its own statement and the read a
 * fresh one after it: a statement that waited for the lock still reads with the snapshot
 * it started with, so it could miss what the transaction it waited for committed.
 */
export const lockDeferTarget =
  (sql: SqlClient.SqlClient) =>
  (id: string): Effect.Effect<Option.Option<DeferTarget>, SqlError.SqlError> =>
    sql`SELECT id FROM payments WHERE id = ${id} FOR UPDATE`.pipe(
      Effect.andThen(
        sql<DeferTarget>`
          SELECT status, "firstCharge", "nextPaymentDate", "deferRevision",
                 "firstMoneyAt" IS NOT NULL AS charged
          FROM payments WHERE id = ${id}
        `,
      ),
      Effect.map((rows) => Option.fromNullable(rows[0])),
    );

/**
 * The handover defer's write: both dates to the absolute `to`, the revision incremented in
 * the same statement. Guarded on Active; None when the row is not.
 */
export const deferToDate =
  (sql: SqlClient.SqlClient) =>
  (
    id: string,
    to: Date,
  ): Effect.Effect<Option.Option<DeferredTo>, SqlError.SqlError> =>
    sql<DeferredRow>`
      UPDATE payments
      SET "currentPeriodEnd" = ${to}, "nextPaymentDate" = ${to},
          "deferRevision" = "deferRevision" + 1, "updatedAt" = now()
      WHERE id = ${id} AND status = ${PaymentStatus.Active}
      RETURNING "currentPeriodEnd", "deferRevision"
    `.pipe(Effect.map(deferredTo));

// Only the next date moves: the anchor, the ladder fields, amount and period stay put.
const deferCharge =
  (sql: SqlClient.SqlClient) => (id: string, nextPaymentDate: Date) =>
    sql`
      UPDATE payments
      SET "nextPaymentDate" = ${nextPaymentDate}, "updatedAt" = now()
      WHERE id = ${id} AND status = ${PaymentStatus.Active} AND "retryAttempt" = 0
    `.pipe(Effect.asVoid);

// The previous extension is read in the INSERT's own snapshot, before the UPDATE
// re-points the row; the casts type the parameters of an INSERT ... SELECT.
const recordExtension =
  (sql: SqlClient.SqlClient) => (id: string, ext: ExtensionInput) =>
    sql`
      WITH ext AS (
        INSERT INTO payment_extensions
          ("paymentId", "orderRef", "endBefore", "endAfter", "previousExtensionId")
        SELECT id, ${ext.orderRef}::text, ${ext.endBefore}::timestamptz,
               ${ext.endAfter}::timestamptz, "currentExtensionId"
        FROM payments WHERE id = ${id}
        ON CONFLICT ("paymentId", "orderRef") DO NOTHING
        RETURNING id, "paymentId"
      )
      UPDATE payments p
      SET "currentExtensionId" = ext.id, "periodRefunded" = false
      FROM ext WHERE p.id = ext."paymentId"
    `.pipe(Effect.asVoid);

const markFirstMoney =
  (sql: SqlClient.SqlClient) => (id: string, ref: string) =>
    sql`
      UPDATE payments SET "firstMoneyAt" = now(), "firstMoneyRef" = ${ref}
      WHERE id = ${id} AND "firstMoneyAt" IS NULL
    `.pipe(Effect.asVoid);

const updateToken =
  (sql: SqlClient.SqlClient) => (id: string, recToken: string) =>
    sql`
      UPDATE payments
      SET "recurringTokenRef" = ${recToken}, "updatedAt" = now()
      WHERE id = ${id}
    `.pipe(Effect.asVoid);

const setMethod = (sql: SqlClient.SqlClient) => (id: string, method: number) =>
  sql`
    UPDATE payments SET method = ${method}, "updatedAt" = now()
    WHERE id = ${id}
  `.pipe(Effect.asVoid);

const clearToken = (sql: SqlClient.SqlClient) => (id: string) =>
  sql`
    UPDATE payments SET "recurringTokenRef" = NULL, "updatedAt" = now()
    WHERE id = ${id}
  `.pipe(Effect.asVoid);

const renameExternalUser =
  (sql: SqlClient.SqlClient) => (from: string, to: string) =>
    sql<{ readonly id: string }>`
      UPDATE payments SET "externalUserId" = ${to}, "updatedAt" = now()
      WHERE "externalUserId" = ${from}
      RETURNING id
    `.pipe(Effect.map((rows) => rows.length));

/**
 * Stamp the receipt address onto every payment this id owns. Returns the row count, so
 * a backfill can tell "not a payer" (0) from "done" (>0). Preferred over the checkout
 * session as a source because `rename-external-user` moves payments, so the address
 * follows a remapped payer; a completed session does not move.
 */
const setEmail =
  (sql: SqlClient.SqlClient) => (externalUserId: string, email: string) =>
    sql<{ readonly id: string }>`
      UPDATE payments SET email = ${email}
      WHERE "externalUserId" = ${externalUserId} AND email <> ${email}
      RETURNING id
    `.pipe(Effect.map((rows) => rows.length));

/** A paid campaign payment, as apply-offer decides on it. */
export interface CampaignPayment {
  readonly id: string;
  readonly recurring: boolean;
  readonly currentPeriodEnd: Date;
  readonly nextPaymentDate: Date;
  readonly metadata: Metadata | null;
  readonly applied: CampaignApplied | null;
}

interface CampaignRow extends Omit<CampaignPayment, 'applied'> {
  readonly campaignApplied: unknown;
}

const decodeApplied = Schema.decodeUnknown(Schema.NullOr(CampaignApplied));

/**
 * The payments of `campaign` bought under `buyerId`, oldest first, row-locked to the end
 * of the surrounding transaction: the unapplied ones still under that id (a refunded one
 * excluded — its money went back), and the applied ones, found by the buyer id their
 * marker records (their owner has moved).
 */
export const lockCampaignPayments =
  (sql: SqlClient.SqlClient) =>
  (
    campaign: string,
    buyerId: string,
  ): Effect.Effect<readonly CampaignPayment[], SqlError.SqlError> =>
    sql<CampaignRow>`
      SELECT id, recurring, "currentPeriodEnd", "nextPaymentDate", metadata,
             "campaignApplied"
      FROM payments
      WHERE metadata->>'campaign' = ${campaign}
        AND (("externalUserId" = ${buyerId} AND "campaignApplied" IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM domain_events e
                WHERE e.name = 'payment_refunded' AND e."aggregateId" = payments.id::text
              ))
             OR "campaignApplied"->>'buyerId' = ${buyerId})
      ORDER BY "createdAt"
      FOR UPDATE
    `.pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(rows, ({ campaignApplied, ...row }) =>
          decodeApplied(campaignApplied).pipe(
            Effect.orDie,
            Effect.map((applied) => ({ ...row, applied })),
          ),
        ),
      ),
    );

/** Move campaign payments to their contact and stamp them applied, in one statement. */
export const markCampaignApplied =
  (sql: SqlClient.SqlClient) =>
  (
    ids: readonly string[],
    applied: CampaignApplied,
  ): Effect.Effect<void, SqlError.SqlError> =>
    Schema.encode(CampaignApplied)(applied).pipe(
      Effect.orDie,
      Effect.flatMap(
        (encoded) => sql`
          UPDATE payments
          SET "externalUserId" = ${applied.externalUserId},
              "campaignApplied" = ${JSON.stringify(encoded)}::jsonb,
              "updatedAt" = now()
          WHERE id IN ${sql.in(ids)}
        `,
      ),
      Effect.asVoid,
    );

/**
 * Cancel payments terminally, now: no soft-cancel grace, no lapse, never charged again.
 * Emits nothing; the caller says why in its own records.
 */
export const cancelNow =
  (sql: SqlClient.SqlClient) =>
  (ids: readonly string[]): Effect.Effect<void, SqlError.SqlError> =>
    sql`
      UPDATE payments
      SET status = ${PaymentStatus.Cancelled},
          "cancelRequestedAt" = COALESCE("cancelRequestedAt", now()),
          "updatedAt" = now()
      WHERE id IN ${sql.in(ids)}
    `.pipe(Effect.asVoid);

export const makePaymentRepo = (sql: SqlClient.SqlClient): PaymentRepo => ({
  transaction: (effect) => sql.withTransaction(effect),
  setEmail: setEmail(sql),
  findActiveRecurringByExternalUser: findActiveRecurringByExternalUser(sql),
  findUpcomingForNotice: findUpcomingForNotice(sql),
  findById: findById(sql),
  resumeFacts: resumeFacts(sql),
  recordExtension: recordExtension(sql),
  lockById: lockById(sql),
  lockPayer: lockPayer(sql),
  findDue: findDue(sql),
  insert: insert(sql),
  extend: extend(sql),
  advanceAfterSuccess: advanceAfterSuccess(sql),
  recordRetry: recordRetry(sql),
  markRenewalFailed: markRenewalFailed(sql),
  findByExternalUser: findByExternalUser(sql),
  findByContactName: findByContactName(sql),
  listAll: listAll(sql),
  requestCancel: requestCancel(sql),
  clearCancelRequest: clearCancelRequest(sql),
  markCancelledLapsed: markCancelledLapsed(sql),
  cancelUpstream: cancelUpstream(sql),
  defer: defer(sql),
  deferCharge: deferCharge(sql),
  markFirstMoney: markFirstMoney(sql),
  updateToken: updateToken(sql),
  setMethod: setMethod(sql),
  clearToken: clearToken(sql),
  renameExternalUser: renameExternalUser(sql),
});
