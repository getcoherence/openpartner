import { describe, it, expect } from 'vitest';
import { renderCommissionSummary } from '../commission-summary.js';

describe('renderCommissionSummary', () => {
  it('returns "—" for missing or empty rules', () => {
    expect(renderCommissionSummary(null)).toBe('—');
    expect(renderCommissionSummary([])).toBe('—');
  });

  it('renders a single percent recurring rule with no event filter', () => {
    expect(
      renderCommissionSummary([{ trigger: 'every', type: 'percent', value: 20, recurring: true }]),
    ).toBe('20% recurring');
  });

  it('renders a fixed rule on first event', () => {
    expect(
      renderCommissionSummary([
        { trigger: 'first', eventType: 'subscription_created', type: 'fixed', value: 200 },
      ]),
    ).toBe('$200 on first subscription');
  });

  it('combines a first-sale bonus with a capped recurring percent', () => {
    expect(
      renderCommissionSummary([
        { trigger: 'first', eventType: 'subscription_created', type: 'fixed', value: 200 },
        {
          trigger: 'every',
          eventType: 'invoice_paid',
          type: 'percent',
          value: 20,
          recurring: true,
          recurringMonths: 12,
        },
      ]),
    ).toBe('$200 on first subscription + 20% recurring on every invoice for 12 months');
  });

  it('appends a customer-side reward', () => {
    expect(
      renderCommissionSummary(
        [{ trigger: 'every', type: 'percent', value: 20, recurring: true }],
        { type: 'percent_off', value: 25, duration: 'repeating', durationInMonths: 6 },
      ),
    ).toBe('20% recurring — customers get 25% off for 6 months');
  });

  it('renders free-months reward', () => {
    expect(
      renderCommissionSummary(
        [{ trigger: 'every', type: 'percent', value: 30 }],
        { type: 'free_months', value: 1, duration: 'repeating' },
      ),
    ).toBe('30% — customers get 1 month free');
  });

  it('renders amount_off with non-USD currency', () => {
    expect(
      renderCommissionSummary(
        [{ trigger: 'every', type: 'percent', value: 10 }],
        { type: 'amount_off', value: 50, currency: 'eur', duration: 'once' },
      ),
    ).toBe('10% — customers get €50 off on first invoice');
  });

  it('trims trailing zeros from non-integer values', () => {
    expect(
      renderCommissionSummary([{ trigger: 'every', type: 'percent', value: 12.5, recurring: true }]),
    ).toBe('12.5% recurring');
  });

  // Kept in lockstep with packages/db's copy (the API's marketplace summary).
  it('renders slab rules as the range they pay', () => {
    expect(
      renderCommissionSummary([
        {
          trigger: 'every',
          eventType: 'invoice_paid',
          type: 'percent',
          value: 10,
          bands: { mode: 'whole', levels: [{ above: 50000, value: 15 }] },
        },
      ]),
    ).toBe('10–15% on every invoice (slabs by invoice value)');
    expect(
      renderCommissionSummary([
        {
          trigger: 'first',
          eventType: 'subscription_created',
          type: 'fixed',
          value: 50,
          currency: 'INR',
          tiers: { metric: 'conversions', window: 'rolling_days', windowDays: 30, levels: [{ atLeast: 10, value: 100 }] },
        },
      ]),
    ).toBe('₹50–₹100 on first subscription (tiers by partner conversions, last 30 days)');
  });

  it('writes fixed amounts in their own currency', () => {
    expect(
      renderCommissionSummary([
        { trigger: 'every', eventType: 'lead_created', type: 'fixed', value: 100, currency: 'INR' },
        { trigger: 'every', eventType: 'demo_booked', type: 'fixed', value: 500, currency: 'inr' },
      ]),
    ).toBe('₹100 on every lead created + ₹500 on every demo booked');
    expect(renderCommissionSummary([{ trigger: 'every', type: 'fixed', value: 25 }])).toBe('$25');
    expect(renderCommissionSummary([{ trigger: 'every', type: 'fixed', value: 99.5, currency: 'EUR' }])).toBe('€99.50');
  });

  it('writes a fixed amount with no currency in the brand default', () => {
    expect(renderCommissionSummary([{ trigger: 'every', type: 'fixed', value: 100 }], null, 'INR')).toBe('₹100');
    expect(
      renderCommissionSummary(
        [{ trigger: 'every', type: 'fixed', value: 100, bands: { mode: 'whole', levels: [{ above: 50000, value: 200 }] } }],
        null,
        'INR',
      ),
    ).toBe('₹100–₹200 (slabs by event value)');
    // The rule's own currency still wins, and a percent has none to change.
    expect(renderCommissionSummary([{ trigger: 'every', type: 'fixed', value: 99.5, currency: 'EUR' }], null, 'INR')).toBe('€99.50');
    expect(renderCommissionSummary([{ trigger: 'every', type: 'percent', value: 20 }], null, 'INR')).toBe('20%');
  });

  describe('rules limited to products', () => {
    const PRO = { id: 'prod_pro', name: 'Pro' };
    const TEAM = { id: 'prod_team', name: 'Team' };
    const first = { trigger: 'first', eventType: 'invoice_paid', type: 'percent', value: 50 } as const;
    const later = {
      trigger: 'subsequent',
      eventType: 'invoice_paid',
      type: 'percent',
      value: 10,
      recurring: true,
      recurringMonths: 12,
    } as const;

    it('names a shared list once, saying it covers every rule', () => {
      expect(
        renderCommissionSummary(
          [{ ...first, products: [PRO, TEAM] }, { ...later, products: [TEAM, PRO] }],
          { type: 'percent_off', value: 20, duration: 'repeating', durationInMonths: 3 },
        ),
      ).toBe(
        '50% on first invoice + 10% recurring on every subsequent invoice for 12 months (both on Pro and Team only) — customers get 20% off for 3 months',
      );
      const lead = { trigger: 'every', eventType: 'lead', type: 'fixed', value: 5, products: [PRO] } as const;
      expect(renderCommissionSummary([{ ...first, products: [PRO] }, { ...later, products: [PRO] }, { ...lead, products: [PRO] }])).toMatch(
        / \(all on Pro only\)$/,
      );
    });

    it('names them on each rule when the rules differ', () => {
      expect(renderCommissionSummary([{ ...first, products: [PRO, TEAM] }, { ...later, products: [PRO] }])).toBe(
        '50% on first invoice (Pro and Team only) + 10% recurring on every subsequent invoice (Pro only) for 12 months',
      );
      expect(renderCommissionSummary([{ ...first, products: [PRO] }, later])).toBe(
        '50% on first invoice (Pro only) + 10% recurring on every subsequent invoice for 12 months',
      );
      expect(renderCommissionSummary([{ ...first, products: [] }, { ...later, products: [] }])).toBe(
        '50% on first invoice (no products) + 10% recurring on every subsequent invoice (no products) for 12 months',
      );
    });
  });
});
