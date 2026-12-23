// @vitest-environment jsdom
/**
 * The ops console's "Find logo": a brand with no logo is offered the one on
 * its own site, saved only on "Use this logo". And the check behind showing
 * a white mark on dark (lib/site-images.ts).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrandLogoForm } from '../pages/platform/BrandLogoForm.js';
import { isWhiteOnClear } from '../lib/site-images.js';

const PNG = btoa('\x89PNG');
let found: { site: string | null; logo: { contentType: string; data: string } | null };
let posted: Array<{ path: string; type: string | null; body: unknown }>;
let postStatus: number;
let saved: number;

beforeEach(() => {
  found = { site: 'https://acme.example/pricing', logo: { contentType: 'image/png', data: PNG } };
  posted = [];
  postStatus = 200;
  saved = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), 'http://localhost');
    if (init?.method === 'POST') {
      posted.push({ path: pathname, type: new Headers(init.headers).get('content-type'), body: init.body });
      return Response.json(postStatus === 200 ? { logoUrl: 'x' } : { error: 'brand_has_logo' }, { status: postStatus });
    }
    return Response.json(found);
  }) as typeof fetch;
});
afterEach(cleanup);

function show() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <BrandLogoForm brandId="b1" brandName="Acme" onCancel={() => {}} onSaved={() => (saved += 1)} />
    </QueryClientProvider>,
  );
}

describe('BrandLogoForm', () => {
  it('shows the logo from the brand’s site and saves it only when told to', async () => {
    show();
    await screen.findByText('From acme.example');
    expect(screen.getByAltText('Acme logo').getAttribute('src')).toBe(`data:image/png;base64,${PNG}`);
    expect(posted).toEqual([]);

    fireEvent.click(screen.getByText('Use this logo'));
    await waitFor(() => expect(saved).toBe(1));
    expect(posted).toMatchObject([{ path: '/api/platform-admin/brands/b1/logo', type: 'image/png' }]);
    expect(posted[0]!.body).toBeInstanceOf(File);
  });

  it('offers an upload when the site has none', async () => {
    found = { site: 'https://acme.example/', logo: null };
    show();
    await screen.findByText('None found on acme.example.');
    expect(screen.queryByText('Use this logo')).toBeNull();
    fireEvent.change(screen.getByLabelText('Upload a logo for Acme'), {
      target: { files: [new File(['x'], 'mark.webp', { type: 'image/webp' })] },
    });
    await screen.findByText('mark.webp');
    fireEvent.click(screen.getByText('Use this logo'));
    await waitFor(() => expect(posted).toMatchObject([{ type: 'image/webp' }]));
  });

  it('says so when the brand added its own meanwhile', async () => {
    postStatus = 409;
    show();
    fireEvent.click(await screen.findByText('Use this logo'));
    await screen.findByText('That brand has added its own logo. Refresh to see it.');
    expect(saved).toBe(0);
  });
});

describe('isWhiteOnClear', () => {
  const pixels = (...groups: Array<[number, [number, number, number, number]]>) =>
    new Uint8ClampedArray(groups.flatMap(([n, rgba]) => Array.from({ length: n }, () => rgba).flat()));

  it('is a white mark with nothing behind it, and nothing else', () => {
    expect(isWhiteOnClear(pixels([80, [0, 0, 0, 0]], [20, [245, 245, 245, 255]]))).toBe(true);
    // White on its own background, a dark mark, a yellow one, an empty file.
    expect(isWhiteOnClear(pixels([80, [255, 255, 255, 255]], [20, [17, 17, 17, 255]]))).toBe(false);
    expect(isWhiteOnClear(pixels([80, [0, 0, 0, 0]], [20, [17, 17, 17, 255]]))).toBe(false);
    expect(isWhiteOnClear(pixels([80, [0, 0, 0, 0]], [20, [255, 200, 0, 255]]))).toBe(false);
    expect(isWhiteOnClear(pixels([100, [0, 0, 0, 0]]))).toBe(false);
  });
});
