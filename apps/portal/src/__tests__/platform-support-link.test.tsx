// @vitest-environment jsdom
/**
 * The Help link in the sidebar. A brand admin on the hosted platform gets
 * the platform's support address (GET /admin/platform-support); with none
 * on file, and for partners, the footer keeps the brand's own address.
 * Operators set the address from the ops console's Brands tab.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Sidebar } from '../App.js';
import { SupportPanel } from '../pages/platform/SupportSettings.js';
import type { Principal } from '../api.js';

const BRAND = {
  programName: 'Acme',
  supportEmail: 'partners@acme.example',
  logoUrl: null,
  brandColor: null,
  programTermsUrl: null,
  whiteLabel: false,
  partnerNetworkVisible: true,
  defaultCurrency: 'USD',
  connectPayoutsAvailable: false,
};
const ADMIN: Principal = { role: 'admin', source: 'session', admin: { id: 'adm_a', name: 'Ada Admin', email: 'ada@example.com', role: 'admin' } };
const PARTNER: Principal = {
  role: 'partner',
  partnerId: 'p1',
  partner: { id: 'p1', name: 'Pat Partner', email: 'pat@example.com', stripeConnected: false },
};

let routes: Record<string, unknown> = {};
let requested: string[] = [];
let sent: Array<{ path: string; body: unknown }> = [];

beforeEach(() => {
  routes = {};
  requested = [];
  sent = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    requested.push(url.pathname);
    let body = routes[url.pathname];
    if (init?.method === 'PUT') {
      sent.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
      body = { settings: JSON.parse(String(init.body)) };
    }
    return new Response(JSON.stringify(body ?? { error: 'not_found' }), {
      status: body === undefined ? 404 : 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
});
afterEach(cleanup);

function renderWith(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(['program-settings'], BRAND);
  qc.setQueryData(['network-consent'], { offered: false, status: null });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('sidebar help link', () => {
  it('gives an admin the platform’s address', async () => {
    routes['/api/admin/platform-support'] = { email: 'help@platform.example' };
    const page = renderWith(<Sidebar principal={ADMIN} />);
    const link = (await page.findByText('Help: help@platform.example')).closest('a')!;
    expect(link.getAttribute('href')).toBe('mailto:help@platform.example');
    expect(page.queryByText('partners@acme.example')).toBeNull();
  });

  it('keeps the brand’s address when the platform has none', async () => {
    routes['/api/admin/platform-support'] = { email: null };
    const page = renderWith(<Sidebar principal={ADMIN} />);
    await waitFor(() => expect(requested).toContain('/api/admin/platform-support'));
    expect(page.getByText('partners@acme.example').closest('a')!.getAttribute('href')).toBe('mailto:partners@acme.example');
  });

  it('never asks for it as a partner', async () => {
    routes['/api/admin/platform-support'] = { email: 'help@platform.example' };
    const page = renderWith(<Sidebar principal={PARTNER} />);
    expect(page.getByText('partners@acme.example')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 20));
    expect(requested).not.toContain('/api/admin/platform-support');
    expect(page.queryByText(/^Help:/)).toBeNull();
  });
});

describe('ops support address', () => {
  it('saves a new address, and clears it when blanked', async () => {
    routes['/api/platform-admin/support'] = { settings: { email: null } };
    const page = renderWith(<SupportPanel canWrite />);
    const input = (await page.findByLabelText('Help link in brand dashboards')) as HTMLInputElement;
    expect(page.queryByText('Save')).toBeNull();

    fireEvent.change(input, { target: { value: ' Help@Platform.example ' } });
    fireEvent.click(page.getByText('Save'));
    await waitFor(() => expect(sent).toEqual([{ path: '/api/platform-admin/support', body: { email: 'Help@Platform.example' } }]));

    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(await page.findByText('Save'));
    await waitFor(() => expect(sent[1]).toEqual({ path: '/api/platform-admin/support', body: { email: null } }));
  });

  it('is read-only for a support operator', async () => {
    routes['/api/platform-admin/support'] = { settings: { email: 'help@platform.example' } };
    const page = renderWith(<SupportPanel canWrite={false} />);
    const input = (await page.findByLabelText('Help link in brand dashboards')) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(input.value).toBe('help@platform.example');
  });
});
