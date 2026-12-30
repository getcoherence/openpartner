// @vitest-environment jsdom
/**
 * The Edit campaign form PATCHes only the fields the admin changed since
 * it opened. It used to send every field from the values it opened with,
 * so a form opened on older data (a second tab, or a row from before the
 * last save's refetch) put back settings saved since: ticking "Let
 * partners customize their coupon code" and then saving a commission
 * change in such a form unticked it again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { api } from '../api.js';
import { AdminPrograms } from '../pages/AdminPrograms.js';

vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  api: vi.fn(),
}));

afterEach(cleanup);
beforeEach(() => {
  vi.mocked(api).mockReset();
  vi.mocked(api).mockResolvedValue({});
});

const PROGRAM = {
  id: 'prog_1',
  name: 'Default',
  commissionRule: [{ trigger: 'every', type: 'percent', value: 20, recurring: true }],
  attributionWindowDays: 60,
  attributionModel: 'last_click',
  destinationUrl: 'https://acme.example/landing',
  deepLinkAllowedDomains: null,
  holdbackDays: 0,
  startsAt: null,
  endsAt: null,
  customerReward: null,
  shareOnNetwork: false,
  partnersMayCustomizeCode: false,
  marketplaceDescription: null,
  networkOfferingId: null,
  categories: [],
  createdAt: '2026-10-01T00:00:00.000Z',
};

function renderPrograms(program: Record<string, unknown>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(['campaigns'], { programs: [program], customerRewardDelivery: 'stripe' });
  qc.setQueryData(['network-membership'], { enabled: false });
  qc.setQueryData(['program-settings'], {
    programName: 'Acme Partners',
    supportEmail: null,
    logoUrl: null,
    brandColor: null,
    programTermsUrl: null,
    whiteLabel: false,
  });
  render(
    <MemoryRouter>
      <QueryClientProvider client={qc}>
        <AdminPrograms />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

const editButton = () => screen.getByRole('button', { name: 'Edit' }) as HTMLButtonElement;
const save = () => screen.getByRole('button', { name: /save changes/i });
const customizeCodes = () => screen.getByLabelText(/let partners customize their coupon code/i) as HTMLInputElement;
const formOpen = () => screen.queryByText(/Edit campaign —/) !== null;

function patches(): Array<Record<string, unknown>> {
  return vi
    .mocked(api)
    .mock.calls.filter((c) => (c[1] as { method?: string } | undefined)?.method === 'PATCH')
    .map((c) => {
      expect(c[0]).toBe('/programs/prog_1');
      return (c[1] as { body: Record<string, unknown> }).body;
    });
}

describe('saving the Edit campaign form', () => {
  it('sends only the setting the admin changed', async () => {
    renderPrograms(PROGRAM);
    fireEvent.click(editButton());
    fireEvent.click(customizeCodes());
    fireEvent.click(save());
    await waitFor(() => expect(patches()).toEqual([{ partnersMayCustomizeCode: true }]));
  });

  it("doesn't send a setting it opened stale and the admin left alone", async () => {
    // The row the form opens on predates a save that ticked the coupon-code
    // setting. The admin changes only the commission rate.
    renderPrograms(PROGRAM);
    fireEvent.click(editButton());
    expect(customizeCodes().checked).toBe(false);
    fireEvent.change(screen.getByLabelText('Rate'), { target: { value: '25' } });
    fireEvent.click(save());

    await waitFor(() => expect(patches()).toHaveLength(1));
    const body = patches()[0]!;
    expect(Object.keys(body)).toEqual(['commissionRule']);
    expect(body).not.toHaveProperty('partnersMayCustomizeCode');
    expect(body.commissionRule).toEqual([{ trigger: 'every', type: 'percent', value: 25, recurring: true }]);
  });

  it('sends nothing when nothing changed, and still closes', async () => {
    // Values the form reformats or defaults: a start time with seconds,
    // jsonb key order, fields an older API omits, a decimal-string share.
    renderPrograms({
      ...PROGRAM,
      startsAt: '2026-11-01T09:30:45.000Z',
      endsAt: '2027-01-01T00:00:00.000Z',
      deepLinkAllowedDomains: 'acme.example',
      holdbackDays: 30,
      customerReward: { type: 'percent_off', value: 15, duration: 'repeating', durationInMonths: 3 },
      revenueEventTypes: ['demo_booked'],
      recruiterCommissionPercent: '10.00',
      recruiterCommissionMonths: 6,
      partnersMayCustomizeCode: undefined,
    });
    fireEvent.click(editButton());
    fireEvent.click(save());

    await waitFor(() => expect(formOpen()).toBe(false));
    expect(patches()).toEqual([]);
  });

  it("doesn't send a field changed and changed back", async () => {
    renderPrograms(PROGRAM);
    fireEvent.click(editButton());
    const destination = screen.getByPlaceholderText('https://yourbrand.com/landing-page');
    fireEvent.change(destination, { target: { value: 'https://acme.example/pricing' } });
    fireEvent.change(destination, { target: { value: 'https://acme.example/landing' } });
    fireEvent.click(customizeCodes());
    fireEvent.click(save());
    await waitFor(() => expect(patches()).toEqual([{ partnersMayCustomizeCode: true }]));
  });

  it('uploads a program logo and saves only that; removing it clears it', async () => {
    const LOGO = 'https://cdn.example.test/tenants/t/program-logos/a.png';
    vi.mocked(api).mockImplementation(async (path) => (path === '/uploads/program-logo' ? { url: LOGO } : {}));
    renderPrograms({ ...PROGRAM, shareOnNetwork: true, marketplaceDescription: 'An app.' });
    fireEvent.click(editButton());
    fireEvent.change(screen.getByLabelText('Program logo (optional)'), {
      target: { files: [new File(['x'], 'mark.png', { type: 'image/png' })] },
    });
    expect((await screen.findByAltText('Preview')).getAttribute('src')).toBe(LOGO);
    fireEvent.click(save());
    await waitFor(() => expect(patches()).toEqual([{ marketplaceLogoUrl: LOGO }]));
    cleanup();

    vi.mocked(api).mockClear();
    renderPrograms({ ...PROGRAM, shareOnNetwork: true, marketplaceDescription: 'An app.', marketplaceLogoUrl: LOGO });
    fireEvent.click(editButton());
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    fireEvent.click(save());
    await waitFor(() => expect(patches()).toEqual([{ marketplaceLogoUrl: null }]));
  });

  it('sends the recruiter share and its months together', async () => {
    renderPrograms({ ...PROGRAM, recruiterCommissionPercent: '10.00', recruiterCommissionMonths: 6 });
    fireEvent.click(editButton());
    fireEvent.change(screen.getByPlaceholderText('No limit'), { target: { value: '12' } });
    fireEvent.click(save());
    await waitFor(() =>
      expect(patches()).toEqual([{ recruiterCommissionPercent: 10, recruiterCommissionMonths: 12 }]),
    );
  });

  it('waits for the list to refetch after a save before Edit opens again', async () => {
    let refetched: (v: unknown) => void = () => {};
    vi.mocked(api).mockImplementation((path, init) => {
      if (path === '/programs' && !(init as { method?: string } | undefined)?.method) {
        return new Promise((resolve) => (refetched = resolve));
      }
      return Promise.resolve({});
    });
    renderPrograms(PROGRAM);
    fireEvent.click(editButton());
    fireEvent.click(customizeCodes());
    fireEvent.click(save());

    // Back on the list, still showing the row from before the save.
    await waitFor(() => expect(formOpen()).toBe(false));
    expect(editButton().disabled).toBe(true);

    refetched({ programs: [{ ...PROGRAM, partnersMayCustomizeCode: true }], customerRewardDelivery: 'stripe' });
    await waitFor(() => expect(editButton().disabled).toBe(false));
    fireEvent.click(editButton());
    expect(customizeCodes().checked).toBe(true);
  });
});

describe('the New campaign form', () => {
  it('still sends the whole program', async () => {
    renderPrograms(PROGRAM);
    fireEvent.click(screen.getByRole('button', { name: /new campaign/i }));
    fireEvent.change(screen.getByPlaceholderText('Default'), { target: { value: 'Refer & earn' } });
    fireEvent.change(screen.getByPlaceholderText('https://yourbrand.com/landing-page'), {
      target: { value: 'https://acme.example/signup' },
    });
    fireEvent.click(screen.getByRole('button', { name: /create campaign/i }));

    await waitFor(() =>
      expect(vi.mocked(api)).toHaveBeenCalledWith('/programs', expect.objectContaining({ method: 'POST' })),
    );
    const post = vi.mocked(api).mock.calls.find((c) => (c[1] as { method?: string } | undefined)?.method === 'POST');
    expect((post![1] as { body: Record<string, unknown> }).body).toMatchObject({
      name: 'Refer & earn',
      destinationUrl: 'https://acme.example/signup',
      commissionRule: [{ trigger: 'every', type: 'percent', value: 20, recurring: true }],
      attributionWindowDays: 60,
      attributionModel: 'last_click',
      renewalsStayWithPartner: true,
      couponsYieldToLinks: false,
      startsAt: null,
      endsAt: null,
      customerReward: null,
    });
  });
});
