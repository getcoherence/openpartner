// @vitest-environment jsdom
/**
 * A brand in signup review asked when it would be approved: the dashboard
 * said "under review" and listed tracking as one loose checklist item, so
 * nothing told it that approval waits on its own tracking test. A pending
 * brand now gets numbered steps ("Step 3: Set up tracking") ending in our
 * approval, on the dashboard card and wherever lib/listing-steps.ts is read.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Dashboard } from '../pages/Dashboard.js';
import { listingSteps, type BrandOnboardingStatus } from '../lib/listing-steps.js';

function pending(overrides: Partial<BrandOnboardingStatus> = {}): BrandOnboardingStatus {
  return {
    brandInfoComplete: true,
    campaignCount: 1,
    networkConnected: true,
    offeringPublishedCount: 1,
    networkListingSkipped: false,
    partnerCount: 0,
    pendingPartnershipRequests: 0,
    billingReady: true,
    trialEndsAt: null,
    trialDaysRemaining: null,
    trackingInstalled: false,
    logoSet: true,
    approvalStatus: 'pending',
    complete: false,
    ...overrides,
  };
}

const opts = { whiteLabel: false, tenantBase: '' };

describe('listingSteps', () => {
  it('is only for a brand in review', () => {
    expect(listingSteps(pending({ approvalStatus: 'approved' }), opts)).toBeNull();
  });

  it('numbers the steps and names tracking as the next one', () => {
    const l = listingSteps(pending(), opts)!;
    expect(l.title).toBe('Get listed');
    expect(l.steps.map((s) => `${s.number}:${s.key}:${s.done}`)).toEqual([
      '1:program:true',
      '2:logo:true',
      '3:marketplace:true',
      '4:tracking:false',
      '5:review:false',
    ]);
    expect(l.next?.key).toBe('tracking');
    expect(l.next?.href).toBe('/admin/tracking-health');
    expect(l.steps[4]).toMatchObject({ hint: 'After the steps above', href: null });
  });

  it('review waits on the logo too; an API that doesn’t ask for one has no such step', () => {
    const l = listingSteps(pending({ logoSet: false, trackingInstalled: true }), opts)!;
    expect(l.next).toMatchObject({ key: 'logo', number: 2, label: 'Add your logo', href: '/admin/settings' });
    expect(listingSteps(pending({ logoSet: undefined }), opts)!.steps.map((s) => s.key)).toEqual(['program', 'marketplace', 'tracking', 'review']);
  });

  it('leaves only our review once the brand has done its steps', () => {
    const l = listingSteps(pending({ trackingInstalled: true }), opts)!;
    expect(l.next).toBeNull();
    expect(l.steps.at(-1)).toMatchObject({ key: 'review', done: false, hint: 'In review. We’ll email you.' });
  });

  it('a skipped marketplace step holds nothing up, and the brand goes live instead', () => {
    const l = listingSteps(pending({ networkConnected: false, offeringPublishedCount: 0, networkListingSkipped: true }), opts)!;
    expect(l.title).toBe('Go live');
    expect(l.next?.key).toBe('tracking');
  });

  it('the marketplace step is optional: it never holds review up', () => {
    const l = listingSteps(pending({ networkConnected: false, offeringPublishedCount: 0 }), opts)!;
    expect(l.steps[2]).toMatchObject({ key: 'marketplace', done: false, hint: 'Optional', href: '/admin/network' });
    expect(l.next?.key).toBe('tracking');
    expect(listingSteps(pending({ networkConnected: false, offeringPublishedCount: 0, trackingInstalled: true }), opts)!.next).toBeNull();
  });

  it('a white-label brand has no marketplace step', () => {
    const l = listingSteps(pending(), { whiteLabel: true, tenantBase: '' })!;
    expect(l.title).toBe('Go live');
    expect(l.steps.map((s) => s.key)).toEqual(['program', 'logo', 'tracking', 'review']);
  });
});

describe('Dashboard card for a brand in review', () => {
  let status: BrandOnboardingStatus;
  beforeEach(() => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      const json = (code: number, body: unknown) =>
        new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
      if (url.pathname === '/api/admin/onboarding-status') return json(200, status);
      if (url.pathname === '/api/config/program') return json(200, { programName: 'Acme', defaultCurrency: 'USD', whiteLabel: false });
      return json(404, { error: 'not_found' });
    }) as typeof fetch;
  });
  afterEach(cleanup);

  function renderDashboard() {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    return render(
      <MemoryRouter>
        <QueryClientProvider client={qc}>
          <Dashboard principal={{ role: 'admin' }} />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  it('shows numbered steps, with tracking linked and our approval last', async () => {
    status = pending({ billingReady: false });
    const page = renderDashboard();
    expect(await page.findByText('Get listed')).toBeTruthy();
    expect(page.queryByText('Getting started')).toBeNull();
    const tracking = page.getByText('Step 4: Set up tracking');
    expect(tracking.closest('a')?.getAttribute('href')).toBe('/admin/tracking-health');
    const review = page.getByText('Step 5: We approve your brand');
    expect(review.closest('a')).toBeNull();
    expect(page.getByText('After the steps above')).toBeTruthy();
    // A pending brand can't invite anyone yet, so that row is gone; billing stays.
    expect(page.queryByText(/Invite a partner/)).toBeNull();
    expect(page.getByText('Set up billing')).toBeTruthy();
  });

  it('says it is in review once tracking has passed', async () => {
    status = pending({ trackingInstalled: true });
    const page = renderDashboard();
    expect(await page.findByText('In review. We’ll email you.')).toBeTruthy();
  });
});
