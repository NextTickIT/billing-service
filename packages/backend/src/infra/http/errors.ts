import { Data } from 'effect';

import type { HttpReply } from '@/infra/http/reply.js';

export class Unauthorized extends Data.TaggedError('Unauthorized')<{
  readonly reason: string;
}> {
  toHttp(): HttpReply {
    return { status: 401, body: { error: 'Unauthorized' } };
  }
}

export class Forbidden extends Data.TaggedError('Forbidden')<{
  readonly reason: string;
}> {
  toHttp(): HttpReply {
    return { status: 403, body: { error: 'Forbidden' } };
  }
}

export class InvalidCredentials extends Data.TaggedError('InvalidCredentials')<{
  readonly reason: string;
}> {
  toHttp(): HttpReply {
    return { status: 401, body: { error: 'Invalid credentials' } };
  }
}

export class Conflict extends Data.TaggedError('Conflict')<{
  readonly field: string;
}> {
  toHttp(): HttpReply {
    return {
      status: 409,
      body: { error: `Conflict: ${this.field} already exists` },
    };
  }
}

/**
 * The buyer already has a live subscription, so this checkout must not be paid again.
 * Distinct from {@link Conflict} because the page has to say something different: a
 * paying customer told "this link is no longer valid" reads it as us being broken.
 * `code` is what the frontend branches on — never the prose.
 */
export class AlreadySubscribed extends Data.TaggedError('AlreadySubscribed')<{
  readonly externalUserId: string;
}> {
  toHttp(): HttpReply {
    return {
      status: 409,
      body: {
        error: 'already subscribed',
        code: 'already_subscribed',
      },
    };
  }
}

/**
 * The option the buyer picked is not on offer at the same terms any more: a lapsed link
 * re-minted at the subscription's current terms dropped it or re-priced it. Refused
 * before any provider handoff, so the page can return the buyer to the link's default
 * rather than charge something they did not pick. `code` is what the page branches on.
 */
export class OptionUnavailable extends Data.TaggedError('OptionUnavailable')<{
  readonly option: number;
}> {
  toHttp(): HttpReply {
    return {
      status: 409,
      body: {
        error: 'the picked option is no longer offered on these terms',
        code: 'option_unavailable',
      },
    };
  }
}

/**
 * The offer this checkout carries has closed (`payableUntil` has passed): no payment, no
 * re-issue. 410, not 409 — the link is gone for good, not in a state a retry or a new link
 * for the same offer could fix. `code` is what the page branches on.
 */
export class CheckoutClosed extends Data.TaggedError('CheckoutClosed')<{
  readonly payableUntil: Date;
}> {
  toHttp(): HttpReply {
    return {
      status: 410,
      body: {
        error: 'this checkout is closed',
        code: 'checkout_closed',
      },
    };
  }
}

/**
 * The buyer picked a method this checkout does not take: a `/prolong` session is locked
 * to the subscription's current method. 400, not 409 — the request is wrong, not the
 * state — and nothing was written. `method` is the one the page must switch to (it can
 * differ from the stored session when a lapsed link re-mints at the sub's current terms).
 */
export class MethodLocked extends Data.TaggedError('MethodLocked')<{
  readonly method: number;
}> {
  toHttp(): HttpReply {
    return {
      status: 400,
      body: {
        error: 'payment method is fixed for this checkout',
        code: 'method_locked',
        method: this.method,
      },
    };
  }
}

export class NotFound extends Data.TaggedError('NotFound')<{
  readonly resource: string;
}> {
  toHttp(): HttpReply {
    return { status: 404, body: { error: `${this.resource} not found` } };
  }
}

export class UnprocessableEntity extends Data.TaggedError(
  'UnprocessableEntity',
)<{
  readonly reason: string;
}> {
  toHttp(): HttpReply {
    return { status: 422, body: { error: this.reason } };
  }
}

/**
 * A card- or method-change was requested for a payment that cannot be changed (docs/23,
 * docs/32): a cancelled payment, no payment at all, or a proactive verify while the
 * standalone Card Verify method is not enabled. 409 → the caller starts a fresh checkout.
 */
export class ChangeUnavailable extends Data.TaggedError('ChangeUnavailable')<{
  readonly reason: string;
}> {
  toHttp(): HttpReply {
    return { status: 409, body: { error: this.reason } };
  }
}

/**
 * A `firstCharge: 'card_check'` create while billing does not admit card checks
 * (`W4P_CARD_CHECK_ENABLED` off), or a `charge_refund` one while that method is off
 * (`W4P_CARD_CHECK_CHARGE_REFUND_ENABLED`; `method` set). 422 with the same code either
 * way, so the caller reports the attempt as unavailable rather than silently retrying it
 * at full price.
 */
export class CardCheckDisabled extends Data.TaggedError('CardCheckDisabled')<{
  readonly externalUserId: string;
  readonly method?: 'charge_refund';
}> {
  toHttp(): HttpReply {
    return {
      status: 422,
      body: {
        error:
          this.method === undefined
            ? 'card check is disabled'
            : `card check ${this.method} is disabled`,
        code: 'card_check_disabled',
      },
    };
  }
}

/** Why a defer was refused; `not_active` also names the payment's status. */
export type DeferRefusal =
  | 'invalid_request'
  | 'not_active'
  | 'not_card_check'
  | 'charged'
  | 'cancelling'
  | 'charge_in_flight'
  | 'out_of_bounds';

/**
 * A defer the payment does not admit (422): a handover or bonus defer outside its shape
 * or rule, or an operator defer of a card-check payment whose first charge is due and
 * untaken (`charge_in_flight`). `code` is what the caller branches on; `paymentStatus`
 * is the payment's status under lock when the refusal is `not_active` (a Cancelled or RenewalFailed payment has nothing left to protect).
 */
export class DeferRefused extends Data.TaggedError('DeferRefused')<{
  readonly code: DeferRefusal;
  readonly reason: string;
  readonly paymentStatus?: number;
}> {
  toHttp(): HttpReply {
    return {
      status: 422,
      body: {
        error: this.reason,
        code: this.code,
        ...(this.paymentStatus === undefined
          ? {}
          : { paymentStatus: this.paymentStatus }),
      },
    };
  }
}

/**
 * A campaign offer that cannot be applied (409): its purchase is not a recurring
 * subscription (`not_recurring`), is already applied to another contact
 * (`conflict`), or the contact's subscription stopped being Active mid-apply
 * (`not_active`). `code` is what the caller branches on.
 */
export class OfferRefused extends Data.TaggedError('OfferRefused')<{
  readonly code: 'not_recurring' | 'conflict' | 'not_active';
  readonly reason: string;
}> {
  toHttp(): HttpReply {
    return { status: 409, body: { error: this.reason, code: this.code } };
  }
}
