import { Schema } from 'effect';

/**
 * The CRM's standard event catalog for the names billing sends, copied from guildmaster
 * `packages/contract/src/crmEvents.ts` (`STANDARD_EVENT_CATALOG`, `STANDARD_EVENT_VERSION =
 * 3`, origin/main 2026-12-10). Billing does not depend on the guildmaster contract package,
 * and that one is written against Effect 4's Schema; this is the same shape in Effect 3.
 * Excess keys pass, as at the CRM's door. When the CRM changes its catalog, change this
 * copy to match it, never the other way round.
 */
const NonEmpty = Schema.String.pipe(Schema.minLength(1));
const optionalKey = <S extends Schema.Schema.Any>(schema: S) =>
  Schema.optionalWith(schema, { exact: true });
const optionalId = optionalKey(NonEmpty);
const optionalText = optionalKey(Schema.String);

const BillingCurrency = Schema.Literal(0, 1, 2);
const BillingMethod = Schema.Literal(0, 1);
const BillingPeriod = Schema.String.pipe(
  Schema.pattern(/^P(?=\d)(?:\d+Y)?(?:\d+M)?(?:\d+W)?(?:\d+D)?$/),
);
const IsoTimestamp = Schema.String.pipe(
  Schema.filter(
    (value) =>
      (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(
        value,
      ) &&
        !Number.isNaN(Date.parse(value))) ||
      'expected an ISO-8601 timestamp',
  ),
);
const StandardMoment = optionalKey(IsoTimestamp);
const AmountMinor = Schema.Int.pipe(Schema.greaterThanOrEqualTo(0));
const StandardMetadata = optionalKey(
  Schema.NullOr(Schema.Record({ key: Schema.String, value: Schema.Unknown })),
);

const PaymentSucceeded = Schema.Struct({
  transaction_id: NonEmpty,
  payment_kind: Schema.Literal('initial', 'recurring', 'one_time'),
  checkout_session_id: optionalId,
  subscription_id: optionalId,
  charge_origin: optionalKey(Schema.Literal('checkout', 'scheduled')),
  amount_minor: AmountMinor,
  currency: BillingCurrency,
  credits_period: optionalKey(Schema.Boolean),
  period: optionalKey(BillingPeriod),
  period_start: StandardMoment,
  period_end: StandardMoment,
  next_payment_date: StandardMoment,
  method: optionalKey(BillingMethod),
  recurring: optionalKey(Schema.Boolean),
  correlation_id: optionalId,
  next_amount_minor: optionalKey(Schema.NullOr(AmountMinor)),
  card_check_first_charge: optionalKey(Schema.Boolean),
  metadata: StandardMetadata,
}).pipe(
  Schema.filter(
    (payment) =>
      payment.payment_kind === 'one_time' ||
      (payment.subscription_id !== undefined && payment.period !== undefined) ||
      'subscription_id and period are required when payment_kind is initial or recurring',
  ),
);

export const CRM_STANDARD_CATALOG = {
  payment_succeeded: PaymentSucceeded,
  payment_failed: Schema.Struct({
    transaction_id: optionalId,
    checkout_session_id: optionalId,
    subscription_id: optionalId,
    reason: optionalText,
    amount_minor: optionalKey(AmountMinor),
    currency: optionalKey(BillingCurrency),
    method: optionalKey(BillingMethod),
    attempt: optionalKey(Schema.Int),
    next_retry_date: StandardMoment,
    failure_stage: optionalKey(Schema.Literal('initial', 'renewal', 'retry')),
  }),
  payment_refunded: Schema.Struct({
    transaction_id: NonEmpty,
    original_transaction_id: NonEmpty,
    amount_minor: AmountMinor,
    currency: BillingCurrency,
    reason: optionalText,
    source: optionalId,
  }),
  subscription_deferred: Schema.Struct({
    subscription_id: NonEmpty,
    new_period_end: IsoTimestamp,
    days: Schema.Int,
    reason: optionalKey(Schema.Literal('handover', 'campaign', 'bonus')),
    revision: optionalKey(Schema.Int.pipe(Schema.greaterThanOrEqualTo(0))),
  }),
  renewal_cancelled: Schema.Struct({
    subscription_id: NonEmpty,
    reason: optionalText,
  }),
  subscription_reactivated: Schema.Struct({ subscription_id: NonEmpty }),
  payment_action_required: Schema.Struct({
    subscription_id: NonEmpty,
    payment_id: NonEmpty,
    amount_minor: AmountMinor,
    currency: BillingCurrency,
    method: BillingMethod,
    checkout_url: NonEmpty,
    due_date: IsoTimestamp,
    window_expires_at: IsoTimestamp,
  }),
  card_checked: Schema.Struct({
    subscription_id: NonEmpty,
    checkout_session_id: NonEmpty,
    currency: BillingCurrency,
    next_amount_minor: AmountMinor,
    next_payment_date: IsoTimestamp,
    period: optionalKey(BillingPeriod),
    metadata: StandardMetadata,
  }),
  card_check_declined: Schema.Struct({
    subscription_id: NonEmpty,
    checkout_session_id: NonEmpty,
    reason: NonEmpty,
    metadata: StandardMetadata,
  }),
  card_check_unclear: Schema.Struct({
    subscription_id: NonEmpty,
    checkout_session_id: NonEmpty,
    status: optionalKey(Schema.NullOr(Schema.String)),
    reason_code: optionalKey(Schema.Unknown),
    token_present: optionalKey(Schema.Boolean),
    metadata: StandardMetadata,
  }),
  card_check_unrefunded: Schema.Struct({
    subscription_id: NonEmpty,
    checkout_session_id: NonEmpty,
    order_reference: NonEmpty,
    amount_minor: AmountMinor,
    currency: BillingCurrency,
    reason_code: optionalKey(Schema.Unknown),
    outcome_uncertain: optionalKey(Schema.Boolean),
    metadata: StandardMetadata,
  }),
} as const;

export type CrmStandardCatalogName = keyof typeof CRM_STANDARD_CATALOG;

/** Decodes `payload` as the CRM's door would; throws, naming the failing field, on a misfit. */
export const decodeStandard = (
  name: CrmStandardCatalogName,
  payload: unknown,
): unknown =>
  Schema.decodeUnknownSync(
    CRM_STANDARD_CATALOG[name] as Schema.Schema<unknown, unknown>,
  )(payload);
