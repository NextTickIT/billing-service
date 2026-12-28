import {
  type CheckoutSessionPublic,
  CheckoutSessionKind,
  CheckoutSessionStatus,
  Currency,
  type PayInstruction,
  PaymentMethod,
} from '@billing-service/shared';
import { createPinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSSRApp } from 'vue';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import { renderToString } from 'vue/server-renderer';

import en from '@/i18n/locales/en.js';
import ru from '@/i18n/locales/ru.js';
import uk from '@/i18n/locales/uk.js';
import CheckoutPage from '@/modules/checkout/CheckoutPage.vue';
import {
  afterOptionPick,
  useCheckoutStore,
  useMethodPick,
} from '@/modules/checkout/store.js';

const ID = 'chk_0b5e6a3c-1f2d-4c7b-9a8e-1234567890ab';

const single: CheckoutSessionPublic = {
  amount: 5000,
  currency: Currency.USD,
  period: 'P4W',
  recurring: true,
  status: CheckoutSessionStatus.Created,
  kind: CheckoutSessionKind.Checkout,
  method: PaymentMethod.Card,
  successUrl: null,
  failureUrl: null,
  expiresAt: new Date('2030-01-01T00:00:00Z'),
  renewal: null,
  startsAt: null,
  payableUntil: null,
  firstCharge: 'now',
  closedReason: null,
  methodLocked: false,
  prolong: false,
  everSentToProvider: false,
  cryptoSwitches: false,
  switched: null,
  options: [
    { amount: 5000, period: 'P4W', promo: null, renewal: null, cycles: null },
  ],
  defaultOption: 0,
};

const callerOptions: CheckoutSessionPublic = {
  ...single,
  options: [
    { amount: 5000, period: 'P4W', promo: null, renewal: null, cycles: null },
    {
      amount: 13000,
      period: 'P12W',
      promo: { additionalFreePeriod: 'P7D' },
      renewal: null,
      cycles: null,
    },
    { amount: 9000, period: 'P1M', promo: null, renewal: null, cycles: null },
  ],
};

// `P0D` is the "no bonus days" promo: it adds nothing, so there is nothing to badge.
const zeroPromo: CheckoutSessionPublic = {
  ...single,
  options: [
    {
      amount: 5000,
      period: 'P4W',
      promo: { additionalFreePeriod: 'P0D' },
      renewal: null,
      cycles: null,
    },
    { amount: 9000, period: 'P1M', promo: null, renewal: null, cycles: null },
  ],
};

const cycles: CheckoutSessionPublic = {
  ...single,
  method: PaymentMethod.Crypto,
  options: [1, 3, 6].map((n) => ({
    amount: 5000 * n,
    period: `P${String(4 * n)}W`,
    promo: null,
    renewal: null,
    cycles: n,
  })),
};

/** Render the page server-side over a store already holding `session` (and the answer
 * of a `/pay` already made, when given). */
const render = async (
  session: CheckoutSessionPublic,
  locale = 'uk',
  instruction: PayInstruction | null = null,
  pickedMethod: PaymentMethod | null = null,
): Promise<string> => {
  // Same as app/main.ts: the linter's type service does not read .vue files.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
  const app = createSSRApp(CheckoutPage);
  const pinia = createPinia();
  app.use(pinia);
  const store = useCheckoutStore(pinia);
  store.session = session;
  store.instruction = instruction;
  useMethodPick(pinia).picked = pickedMethod;
  app.use(createI18n({ legacy: false, locale, messages: { en, ru, uk } }));
  const router = createRouter({
    history: createMemoryHistory(),
    // The page reads its id from the route; it is the app root, not the route's view.
    routes: [{ path: '/checkout/:id', component: { render: () => null } }],
  });
  app.use(router);
  await router.push(`/checkout/${ID}`);
  await router.isReady();
  return renderToString(app);
};

/** The text of the "Сума" row (scoped-style attributes stripped first). */
const amountRow = (html: string): string =>
  /Сума<\/span><span class="checkout__value">([^<]*)</
    .exec(html.replace(/ data-v-[0-9a-f]+/g, ''))?.[1]
    ?.trim() ?? '';

describe('CheckoutPage', () => {
  it('a single option renders the page as it always was: no picker', async () => {
    const html = await render(single);
    expect(html).not.toContain('checkout__options');
    expect(html).toContain('Розрахунковий період');
    expect(amountRow(html)).toBe('$50');
  });

  it('a P0D promo adds no days, so its option shows no bonus badge', async () => {
    const html = await render(zeroPromo);
    expect(html.match(/type="radio"/g)).toHaveLength(2);
    expect(html).not.toContain('checkout__badge');
    expect(html).not.toContain('P0D');
  });

  it('a renewal of one cycle reads "per cycle", priced with the symbol', async () => {
    const html = await render({
      ...callerOptions,
      defaultOption: 1,
      options: callerOptions.options.map((o, i) =>
        i === 1 ? { ...o, renewal: { amount: 5000, period: 'P4W' } } : o,
      ),
    });
    expect(html).toContain('Далі $50 за цикл*');
    expect(html).not.toContain('USD');
  });

  it('"Сума" shows the selected option, the default when the page opens', async () => {
    expect(amountRow(await render(callerOptions))).toBe('$50');
    expect(
      amountRow(await render({ ...callerOptions, defaultOption: 1 })),
    ).toBe('$130');
  });
});

// Several cycles are a crypto offer (OPERATOR decision 2026-12-16): the page shows them
// (a renewal's cycles, a caller's P12W / P24W) while crypto is picked and only single
// cycles while card is.
describe('several cycles', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_WHITEPAY_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('with crypto picked they are starred, with the cycle footnote', async () => {
    const html = await render(cycles);
    expect(html).toContain('6 циклів*');
    expect(html).toMatch(/\*\s*1 цикл = 4 тижні/);
  });

  it('with crypto picked they use the language’s plural forms', async () => {
    const uk = await render(cycles);
    expect(uk).toContain('1 цикл');
    expect(uk).toContain('3 цикли');
    expect(uk).toContain('6 циклів');
    const ru = await render(cycles, 'ru');
    expect(ru).toContain('3 цикла');
    expect(ru).toContain('6 циклов');
    const en = await render(cycles, 'en');
    expect(en).toContain('1 cycle');
    expect(en).toContain('6 cycles');
  });

  it('caller options: multiples of 4 weeks in starred cycles, others by period', async () => {
    const html = await render(callerOptions, 'uk', null, PaymentMethod.Crypto);
    expect(html.match(/type="radio"/g)).toHaveLength(3);
    expect(html).toContain('1 цикл*');
    expect(html).toContain('3 цикли*');
    // P1M is not a multiple of P4W: shown as its own period, unstarred.
    expect(html).toContain('1 місяць');
    expect(html).not.toContain('1 місяць*');
    expect(html).toContain('+7 днів');
    expect(html).toMatch(/\*\s*1 цикл = 4 тижні/);
  });
});

describe('several cycles with card picked', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_WHITEPAY_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('with card picked a caller option of several cycles is hidden, others stay', async () => {
    const html = await render(callerOptions, 'uk', null, PaymentMethod.Card);
    expect(html.match(/type="radio"/g)).toHaveLength(2);
    expect(html).toContain('1 цикл*');
    expect(html).not.toContain('3 цикли*');
    expect(html).toContain('1 місяць');
  });

  it('with card picked a hidden P12W leaves no cycle footnote behind', async () => {
    const html = await render(
      {
        ...callerOptions,
        options: [
          {
            amount: 9000,
            period: 'P1M',
            promo: null,
            renewal: null,
            cycles: null,
          },
          {
            amount: 17000,
            period: 'P2M',
            promo: null,
            renewal: null,
            cycles: null,
          },
          {
            amount: 13000,
            period: 'P12W',
            promo: null,
            renewal: null,
            cycles: null,
          },
        ],
      },
      'uk',
      null,
      PaymentMethod.Card,
    );
    expect(html.match(/type="radio"/g)).toHaveLength(2);
    expect(html).not.toMatch(/1 цикл = 4 тижні/);
  });

  it('with card picked only the single cycle is offered, as a plain page', async () => {
    const html = await render(cycles, 'uk', null, PaymentMethod.Card);
    expect(html).not.toContain('checkout__options');
    expect(html).not.toContain('3 цикли');
    expect(html).not.toContain('6 циклів');
    expect(amountRow(html)).toBe('$50');
  });
});

describe('a card-locked renewal link', () => {
  it('minted with three cycles before the rule shows only the single one', async () => {
    const html = await render({
      ...cycles,
      method: PaymentMethod.Card,
      methodLocked: true,
    });
    expect(html).not.toContain('6 циклів');
    expect(amountRow(html)).toBe('$50');
  });
});

describe('past-due prolong link', () => {
  const past = new Date('2020-01-01T00:00:00Z');
  const future = new Date('2099-01-01T00:00:00Z');
  const prolongPending: CheckoutSessionPublic = {
    ...single,
    prolong: true,
    status: CheckoutSessionStatus.Pending,
    expiresAt: past,
  };

  it('a lapsed Pay-pressed prolong link shows the past-due state and no Pay button', async () => {
    const html = await render(prolongPending);
    expect(html).toContain('Термін дії цього посилання минув');
    expect(html).toContain('checkout__msg--warn');
    expect(html).not.toContain('Сплатити');
    expect(html).not.toContain('checkout__content');
  });

  it('a lapsed Created prolong link keeps the normal page', async () => {
    const html = await render({
      ...prolongPending,
      status: CheckoutSessionStatus.Created,
    });
    expect(html).not.toContain('Термін дії цього посилання минув');
    expect(html).toContain('Сплатити');
  });

  it('a live Pending prolong link keeps the normal page', async () => {
    const html = await render({ ...prolongPending, expiresAt: future });
    expect(html).not.toContain('Термін дії цього посилання минув');
    expect(html).toContain('Сплатити');
  });

  it('a non-prolong Pending session with a past expiry is unaffected', async () => {
    const html = await render({ ...prolongPending, prolong: false });
    expect(html).not.toContain('Термін дії цього посилання минув');
    expect(html).toContain('Сплатити');
  });
});

describe('pay', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the picked option to /pay', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(
        new Response(JSON.stringify({ kind: 'redirect', url: 'https://p' })),
      ),
    );
    vi.stubGlobal('fetch', fetch);
    const store = useCheckoutStore(createPinia());
    await store.pay(ID, PaymentMethod.Crypto, 2);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe(`/api/checkout-sessions/${ID}/pay`);
    expect(JSON.parse(init?.body as string)).toEqual({
      method: PaymentMethod.Crypto,
      option: 2,
    });
  });
});

describe('option refusals', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const refuse = (code: string) => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: 'refused', code }), {
            status: 409,
          }),
        ),
      ),
    );
  };

  it('an already-subscribed refusal of one option clears when another is picked', async () => {
    refuse('already_subscribed');
    const store = useCheckoutStore(createPinia());
    store.session = callerOptions;
    await store.pay(ID, PaymentMethod.Card, 1);
    expect(store.notice).toMatchObject({
      key: 'checkout.errors.alreadySubscribed',
      retryable: false,
    });
    store.notice = afterOptionPick(store.notice);
    expect(store.notice).toBeNull();
  });

  it('on a single-option page the refusal is session-wide and stays', async () => {
    refuse('already_subscribed');
    const store = useCheckoutStore(createPinia());
    store.session = single;
    await store.pay(ID, PaymentMethod.Card, 0);
    store.notice = afterOptionPick(store.notice);
    expect(store.notice?.key).toBe('checkout.errors.alreadySubscribed');
  });

  it('an unavailable option is retryable and clears on the next pick', async () => {
    refuse('option_unavailable');
    const store = useCheckoutStore(createPinia());
    store.session = callerOptions;
    await store.pay(ID, PaymentMethod.Card, 1);
    expect(store.notice).toMatchObject({
      key: 'checkout.notices.optionUnavailable',
      retryable: true,
    });
    store.notice = afterOptionPick(store.notice);
    expect(store.notice).toBeNull();
  });
});

describe('a bounded offer', () => {
  const past = new Date('2020-01-01T00:00:00Z');
  const future = new Date('2099-01-01T00:00:00Z');

  it('once payableUntil has passed the page says the offer is closed, with no Pay button', async () => {
    const html = await render({ ...single, payableUntil: past });
    expect(html).toContain('Ця пропозиція закрита');
    expect(html).not.toContain('Сплатити');
  });

  it('before payableUntil the page is the normal one', async () => {
    const html = await render({ ...single, payableUntil: future });
    expect(html).not.toContain('Ця пропозиція закрита');
    expect(html).toContain('Сплатити');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a 410 closed refusal at Pay shows the closed message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({ error: 'closed', code: 'checkout_closed' }),
            { status: 410 },
          ),
        ),
      ),
    );
    const store = useCheckoutStore(createPinia());
    store.session = single;
    await store.pay(ID, PaymentMethod.Card, 0);
    expect(store.error).toBe('checkout.closed');
  });
});

describe('startsAt', () => {
  it.each([
    ['ru', 'Оплаченный период начнётся'],
    ['uk', 'Оплачений період почнеться'],
    ['en', 'Your paid period starts'],
  ])('a future start is announced (%s)', async (locale, expected) => {
    const html = await render(
      { ...single, startsAt: new Date('2099-01-01T00:00:00Z') },
      locale,
    );
    expect(html).toContain(expected);
  });

  it('a start already past is not announced', async () => {
    const html = await render(
      { ...single, startsAt: new Date('2020-01-01T00:00:00Z') },
      'en',
    );
    expect(html).not.toContain('Your paid period starts');
  });
});

describe('a card check', () => {
  const startsAt = new Date('2099-01-01T00:00:00Z');

  it.each([
    ['ru', 'Только проверка карты, сейчас ничего не списывается'],
    ['uk', 'Лише перевірка картки, зараз нічого не списується'],
    ['en', 'Card verification only, nothing is charged now'],
  ])('says nothing is charged now (%s)', async (locale, expected) => {
    const html = await render(
      { ...single, firstCharge: 'card_check', startsAt },
      locale,
    );

    expect(html).toContain(expected);
  });

  it('names the first charge and its date instead of the paid-period start', async () => {
    const html = await render(
      { ...single, firstCharge: 'card_check', startsAt },
      'en',
    );

    expect(html).toContain('First charge $50 on');
    expect(html).not.toContain('Your paid period starts');
  });

  it.each([
    ['ru', 'Спишем $1 для проверки карты и сразу вернём'],
    ['uk', 'Спишемо $1 для перевірки картки й одразу повернемо'],
    ['en', 'We charge $1 to verify your card and refund it right away'],
  ])(
    'a charge_refund check says the verify charge comes back (%s)',
    async (locale, expected) => {
      const html = await render(
        {
          ...single,
          firstCharge: 'card_check',
          cardCheckMethod: 'charge_refund',
          cardCheckChargeAmount: 100,
          startsAt,
        },
        locale,
      );

      expect(html).toContain(expected);
      expect(html).not.toContain('nothing is charged now');
    },
  );

  it('a charge_refund check still names the first plan charge', async () => {
    const html = await render(
      {
        ...single,
        firstCharge: 'card_check',
        cardCheckMethod: 'charge_refund',
        cardCheckChargeAmount: 100,
        startsAt,
      },
      'en',
    );

    expect(html).toContain('First charge $50 on');
  });

  it('a full-price checkout says nothing about a card check', async () => {
    const html = await render({ ...single, startsAt }, 'en');

    expect(html).not.toContain('Card verification only');
  });
});

describe('a caller-locked method', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('hides the method picker like a prolong link, even with crypto offered', async () => {
    vi.stubEnv('VITE_WHITEPAY_ENABLED', 'true');

    const open = await render({ ...single, method: PaymentMethod.Card }, 'en');
    const locked = await render(
      { ...single, method: PaymentMethod.Card, methodLocked: true },
      'en',
    );

    expect(open).toContain('checkout__methods');
    expect(locked).not.toContain('checkout__methods');
  });
});

// The "Amount" row's label, in any of the three languages.
const AMOUNT_LABEL = />(Amount|Сума|Сумма)</;

// Up to date: the change link charges a dollar to prove the new card, and refunds it.
const verifyChange: CheckoutSessionPublic = {
  ...single,
  amount: 100,
  cardCheckChargeAmount: 100,
  kind: CheckoutSessionKind.CardChange,
  method: null,
  options: [
    { amount: 100, period: 'P4W', promo: null, renewal: null, cycles: null },
  ],
};

const owedChange: CheckoutSessionPublic = {
  ...single,
  amount: 30000,
  kind: CheckoutSessionKind.CardChange,
  method: null,
};

describe('a payment-method change link', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('minted without a method offers card and crypto', async () => {
    vi.stubEnv('VITE_WHITEPAY_ENABLED', 'true');

    const html = await render(verifyChange, 'en');

    expect(html).toContain('checkout__methods');
    expect(html).toContain('Crypto');
  });

  it('minted for card offers only card', async () => {
    vi.stubEnv('VITE_WHITEPAY_ENABLED', 'true');

    const html = await render(
      { ...verifyChange, method: PaymentMethod.Card, methodLocked: true },
      'en',
    );

    expect(html).toContain('>Pay<');
    expect(html).not.toContain('checkout__methods');
  });
});

describe('the charge that proves a new card', () => {
  it.each([
    [
      'en',
      'We charge $1 to verify the new card and refund it right away. Your next payment date stays the same',
    ],
    [
      'uk',
      'Спишемо $1 для перевірки нової картки й одразу повернемо. Дата наступного списання не зміниться',
    ],
    [
      'ru',
      'Спишем $1 для проверки новой карты и сразу вернём. Дата следующего списания не изменится',
    ],
  ])(
    'says the charge that proves the new card comes back (%s)',
    async (locale, expected) => {
      const html = await render(verifyChange, locale);

      expect(html).toContain(expected);
    },
  );

  it('an owed link promises no refund', async () => {
    const html = await render(owedChange, 'en');

    expect(html).not.toContain('refund');
  });

  it('a link already sent to the provider still offers Pay, so another card can be tried', async () => {
    const html = await render(
      { ...verifyChange, status: CheckoutSessionStatus.Pending },
      'en',
    );

    expect(html).toContain('>Pay<');
  });

  it.each([
    ['en', 'Payment method changed to crypto. Nothing was charged'],
    ['uk', 'Спосіб оплати змінено на крипто. Кошти не списано'],
    ['ru', 'Способ оплаты изменён на крипто. Деньги не списаны'],
  ])(
    'a crypto pick applied without payment says so, with no Pay button (%s)',
    async (locale, expected) => {
      const html = await render(verifyChange, locale, {
        kind: 'applied',
        method: PaymentMethod.Crypto,
      });

      expect(html).toContain(expected);
      expect(html).not.toContain('checkout__paybtn');
    },
  );
});

// The same link opened again after the crypto pick used it up.
const usedUpSwitch: CheckoutSessionPublic = {
  ...verifyChange,
  status: CheckoutSessionStatus.Completed,
  method: PaymentMethod.Crypto,
  switched: { method: PaymentMethod.Crypto, payUrl: null },
};

const RENEWAL_URL =
  'https://bill.example/checkout/chk_11111111-2222-4333-8444-555555555555';

describe('a change link used up by a switch to crypto', () => {
  it.each([
    ['en', 'Payment method changed to crypto', 'Payment completed'],
    ['uk', 'Спосіб оплати змінено на крипто', 'Оплату виконано'],
    ['ru', 'Способ оплаты изменён на крипто', 'Оплата выполнена'],
  ])(
    'says the method changed, never that a payment was made (%s)',
    async (locale, expected, paidWording) => {
      const html = await render(usedUpSwitch, locale);

      expect(html).toContain(expected);
      expect(html).not.toContain(paidWording);
    },
  );

  it('tells the payer how to get back to paying by card', async () => {
    const html = await render(usedUpSwitch, 'uk');

    expect(html).toContain('попросіть у бота нове посилання');
  });

  it('links to the waiting renewal so it can be paid in crypto', async () => {
    const html = await render(
      {
        ...usedUpSwitch,
        switched: { method: PaymentMethod.Crypto, payUrl: RENEWAL_URL },
      },
      'uk',
    );

    expect(html).toContain(`href="${RENEWAL_URL}"`);
    expect(html).toContain('Сплатити криптою зараз');
  });

  it('offers no pay link while no renewal is waiting', async () => {
    const html = await render(usedUpSwitch, 'uk');

    expect(html).not.toContain('Сплатити криптою зараз');
  });

  it('a change link completed by a payment still says the payment was made', async () => {
    const html = await render(
      { ...usedUpSwitch, method: PaymentMethod.Card, switched: null },
      'uk',
    );

    expect(html).toContain('Оплату виконано.');
  });
});

describe('a crypto switch on a change link', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['en', 'Change payment method'],
    ['uk', 'Змінити спосіб оплати'],
    ['ru', 'Изменить способ оплаты'],
  ])(
    'crypto picked where it only switches the method: no amount, a confirm button (%s)',
    async (locale, expected) => {
      vi.stubEnv('VITE_WHITEPAY_ENABLED', 'true');

      const html = await render(
        { ...verifyChange, cryptoSwitches: true },
        locale,
        null,
        PaymentMethod.Crypto,
      );

      expect(html).toContain(expected);
      expect(html).not.toMatch(AMOUNT_LABEL);
      expect(html).not.toContain('$1');
    },
  );

  it('card picked on the same link keeps the amount and the Pay button', async () => {
    vi.stubEnv('VITE_WHITEPAY_ENABLED', 'true');

    const html = await render(
      { ...verifyChange, cryptoSwitches: true },
      'en',
      null,
      PaymentMethod.Card,
    );

    expect(html).toMatch(AMOUNT_LABEL);
    expect(html).toContain('>Pay<');
    expect(html).not.toContain('Change payment method');
  });

  it('crypto picked on an owed change link is a payment: amount and Pay stay', async () => {
    vi.stubEnv('VITE_WHITEPAY_ENABLED', 'true');

    const html = await render(
      { ...verifyChange, amount: 30000, cryptoSwitches: false },
      'en',
      null,
      PaymentMethod.Crypto,
    );

    expect(html).toMatch(AMOUNT_LABEL);
    expect(html).not.toContain('Change payment method');
  });
});
