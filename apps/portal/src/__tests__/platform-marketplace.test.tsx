// @vitest-environment jsdom
/**
 * The ops console's Marketplace page: brands and single programs share one
 * featured order. Every change sends the whole list, so what's asserted
 * here is the list each click would save.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MarketplacePage } from '../pages/platform/Marketplace.js';
import type { NetworkVendor, NetworkVendorProgram, PlatformOperator } from '../pages/platform/lib.js';

const program = (id: string, title: string, over: Partial<NetworkVendorProgram> = {}): NetworkVendorProgram => ({
  id,
  title,
  logoUrl: null,
  published: true,
  featuredRank: null,
  featuredUntil: null,
  ...over,
});

const vendor = (id: string, displayName: string, offerings: NetworkVendorProgram[], over: Partial<NetworkVendor> = {}): NetworkVendor => ({
  id,
  displayName,
  logoUrl: `https://cdn.example.test/${id}.png`,
  status: 'active',
  reviewStatus: 'approved',
  partnerCount: 1,
  featuredRank: null,
  featuredUntil: null,
  publishedOfferingCount: offerings.filter((o) => o.published).length,
  offerings,
  ...over,
});

let vendors: NetworkVendor[];
let saved: unknown[];

beforeEach(() => {
  saved = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      saved.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
    return Response.json({ vendors });
  }) as typeof fetch;
});
afterEach(cleanup);

function show(role: 'admin' | 'support' = 'admin') {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MarketplacePage operator={{ role } as PlatformOperator} />
    </QueryClientProvider>,
  );
}

const lastSaved = async (count = 1) => {
  await waitFor(() => expect(saved).toHaveLength(count));
  return saved[count - 1];
};

describe('ops Marketplace', () => {
  it('features one program of a brand that is featured already, keeping the order', async () => {
    vendors = [
      vendor('vnd_acme', 'Acme', [program('off_suite', 'Acme Suite'), program('off_app', 'Acme App')], { featuredRank: 1 }),
      vendor('vnd_solo', 'Solo', [program('off_solo', 'Solo program')]),
    ];
    show();
    const programs = await screen.findByRole('list', { name: 'Acme programs' });
    expect(within(programs).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Acme SuiteFeature', 'Acme AppFeature']);
    // A one-program brand is featured as the brand.
    expect(screen.queryByRole('list', { name: 'Solo programs' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Feature Acme' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Feature Acme App' }));
    expect(await lastSaved()).toEqual({
      items: [
        { kind: 'brand', id: 'vnd_acme', until: null },
        { kind: 'program', id: 'off_app', until: null },
      ],
    });
  });

  it('reorders and unfeatures across brands and programs, keeping end dates', async () => {
    const until = '2099-01-31T23:59:59.000Z';
    vendors = [
      vendor('vnd_acme', 'Acme', [
        program('off_suite', 'Acme Suite'),
        program('off_app', 'Acme App', { featuredRank: 2, featuredUntil: until, logoUrl: 'https://cdn.example.test/app.png' }),
      ], { featuredRank: 1 }),
    ];
    show();
    await screen.findByText(/Program by Acme · ends/);
    expect(document.querySelector('img[src="https://cdn.example.test/app.png"]')).toBeTruthy();

    fireEvent.click(screen.getAllByRole('button', { name: 'Move down' })[0]!);
    expect(await lastSaved()).toEqual({
      items: [{ kind: 'program', id: 'off_app', until }, { kind: 'brand', id: 'vnd_acme', until: null }],
    });
    await waitFor(() => expect((screen.getAllByRole('button', { name: 'Unfeature' })[0] as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getAllByRole('button', { name: 'Unfeature' })[0]!);
    expect(await lastSaved(2)).toEqual({ items: [{ kind: 'program', id: 'off_app', until }] });
  });

  it('folds a long list of programs', async () => {
    const many = Array.from({ length: 6 }, (_, i) => program(`off_${i}`, `Tool ${i}`));
    vendors = [vendor('vnd_many', 'Many', many), vendor('vnd_two', 'Two', many.slice(0, 2))];
    show();
    const isOpen = (brand: string) => screen.getByRole('list', { name: `${brand} programs`, hidden: true }).closest('details')!.open;
    await screen.findByText('Many');
    expect(isOpen('Many')).toBe(false);
    expect(isOpen('Two')).toBe(true);
  });

  it('says why a featured program or brand is not showing', async () => {
    vendors = [
      vendor('vnd_a', 'Acme', [program('off_pulled', 'Pulled', { published: false, featuredRank: 1 }), program('off_on', 'On')]),
      vendor('vnd_b', 'Beta', [program('off_b', 'Beta program', { featuredRank: 2 })], { reviewStatus: 'pending' }),
      vendor('vnd_c', 'Gamma', [program('off_c', 'Gamma program', { featuredRank: 4 })], { featuredRank: 3 }),
    ];
    show();
    await screen.findByText('Not shown — program isn’t published');
    screen.getByText('Not shown — brand is awaiting review');
    screen.getByText('Not shown — its programs have their own cards');
  });

  it('is off against a Network that cannot feature programs, and read-only for support', async () => {
    const { offerings: _gone, ...old } = vendor('vnd_acme', 'Acme', [program('off_suite', 'Acme Suite')]);
    vendors = [old];
    show();
    await screen.findByText('Featuring is off until the Network is updated.');
    expect((screen.getByRole('button', { name: 'Feature Acme' }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();

    vendors = [vendor('vnd_acme', 'Acme', [program('off_suite', 'Acme Suite')])];
    show('support');
    await screen.findByText('Acme');
    expect(screen.queryByRole('button', { name: 'Feature Acme' })).toBeNull();
  });
});
