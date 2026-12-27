// @vitest-environment jsdom
/**
 * First-visit setup for creators (pages/creator/CreatorSetup.tsx): while the
 * Network answers `setupRequired`, the steps stand in for every page of the
 * creator portal. The Network here is a small stand-in that keeps what is
 * saved and works out the checklist from it, so walking the steps goes
 * through the same answers a real creator gets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CreatorShell } from '../pages/creator/CreatorShell.js';
import { suggestHandle } from '../pages/creator/CreatorSetup.js';

interface Saved {
  handle: string | null;
  avatarUrl: string | null;
  bio: string | null;
  categories: string[];
}
let saved: Saved;
let channels: Array<{ id: string; platform: string; handle: string; followerCount: number | null }>;
let extra: Record<string, unknown>;
let calls: Array<{ method: string; path: string; body: unknown }>;
let signedOut: boolean;
/** Overrides the answer to `METHOD path`. */
let refuse: Record<string, { status: number; body: unknown }>;

const BIO = 'I make weekly videos about home espresso for beginners.';

function me() {
  const checklist = [
    { field: 'handle', label: 'Choose a public handle', done: !!saved.handle },
    { field: 'avatar', label: 'Add a profile photo', done: !!saved.avatarUrl },
    { field: 'bio', label: 'Write a bio (at least 40 characters)', done: (saved.bio ?? '').length >= 40 },
    { field: 'categories', label: 'Pick at least one category', done: saved.categories.length > 0 },
    { field: 'platforms', label: 'Add at least one social platform', done: channels.length > 0 },
  ];
  const complete = checklist.every((i) => i.done);
  return {
    id: 'crt_1',
    email: 'ada@example.com',
    name: 'Ada Lovelace',
    ...saved,
    profile: null,
    audienceLocations: [],
    audienceAgeRange: null,
    portfolioLinks: [],
    pastBrands: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    profileComplete: complete,
    profileMissing: checklist.filter((i) => !i.done),
    profileChecklist: checklist,
    reviewStatus: 'pending',
    unreadMessageCount: 0,
    setupRequired: !complete,
    ...extra,
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  window.sessionStorage.clear();
  saved = { handle: null, avatarUrl: null, bio: null, categories: [] };
  channels = [];
  extra = {};
  calls = [];
  signedOut = false;
  refuse = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes('/creator-api')) return json(404, { error: 'not_found' });
    const path = url.split('/creator-api')[1]!;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    if (method !== 'GET') calls.push({ method, path, body });
    const no = refuse[`${method} ${path}`];
    if (no) return json(no.status, no.body);
    if (path === '/creators/whoami') {
      return json(200, { creator: { id: 'crt_1', name: 'Ada Lovelace', email: 'ada@example.com', handle: saved.handle, avatarUrl: saved.avatarUrl, bio: saved.bio } });
    }
    if (path === '/creators/me' && signedOut) return json(401, { error: 'unauthorized' });
    if (path === '/creators/me' && method === 'PATCH') Object.assign(saved, body);
    if (path === '/creators/me') return json(200, me());
    if (path === '/creators/me/platforms') return json(200, { platforms: channels });
    const platform = /^\/creators\/me\/platforms\/(\w+)$/.exec(path)?.[1];
    if (platform) {
      channels = channels.filter((c) => c.platform !== platform);
      if (method === 'PUT') channels.push({ id: `cpf_${platform}`, platform, ...(body as { handle: string; followerCount: number | null }) });
      return json(200, { ok: true });
    }
    if (path === '/creators/me/uploads/avatar') {
      saved.avatarUrl = 'https://cdn.test/ada.png';
      return json(200, { avatarUrl: saved.avatarUrl });
    }
    if (path.startsWith('/creators/handle-available')) return json(200, { available: !path.endsWith('=taken') });
    if (path === '/creators/me/delete') {
      signedOut = true;
      return json(200, { ok: true });
    }
    return json(404, { error: 'not_found' });
  }) as typeof fetch;
});
afterEach(cleanup);

function Where() {
  return <output data-testid="pathname">{useLocation().pathname}</output>;
}

function open(path = '/creator') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={qc}>
        <Where />
        <Routes>
          <Route path="/creator/login" element={<div>Sign in page</div>} />
          <Route path="/creator/*" element={<CreatorShell />} />
          <Route path="/" element={<div>Landing page</div>} />
        </Routes>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

const pathname = () => screen.getByTestId('pathname').textContent;
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const portalMenu = () => screen.queryByRole('link', { name: 'Discover programs' });
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const pickPhoto = (size = 10) => {
  const file = new File(['x'], 'me.png', { type: 'image/png' });
  Object.defineProperty(file, 'size', { value: size });
  fireEvent.change(screen.getByLabelText('Photo'), { target: { files: [file] } });
};
const enabled = (name: string) => waitFor(() => expect(button(name).disabled).toBe(false));

describe('who gets the setup steps', () => {
  it('a held creator gets them at any address, without the menu', async () => {
    open('/creator/storefront');
    expect(await screen.findByText('Where do you publish?')).toBeTruthy();
    expect(portalMenu()).toBeNull();
    expect(pathname()).toBe('/creator/storefront');
  });

  it.each([
    ['one the Network doesn’t hold', { setupRequired: false }],
    ['one on a Network from before the steps', { setupRequired: undefined }],
  ])('%s gets the portal, unfinished or not', async (_who, over) => {
    extra = over;
    open('/creator/affiliations');
    await waitFor(() => expect(portalMenu()).toBeTruthy());
    expect(screen.queryByText('Where do you publish?')).toBeNull();
    expect(await screen.findByText('Your profile is 0 of 5 complete.')).toBeTruthy();
  });

  it('a profile that can’t be read opens the portal', async () => {
    refuse['GET /creators/me'] = { status: 502, body: { error: 'network_unreachable' } };
    open('/creator/affiliations');
    await waitFor(() => expect(portalMenu()).toBeTruthy());
    // And it stays: its banners ask for the profile again, which fails again.
    await new Promise((r) => setTimeout(r, 50));
    expect(portalMenu()).toBeTruthy();
  });
});

describe('walking through', () => {
  it('saves each step, says the profile is in review, and then opens the page they came for', async () => {
    open('/creator/offerings/off_1');
    await screen.findByText('Where do you publish?');
    expect(button('Continue').disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Platform'), { target: { value: 'youtube' } });
    type('Handle or link', 'https://youtube.com/@adacodes');
    type('Followers (optional)', '1200');
    fireEvent.click(button('Continue'));

    await screen.findByText('Your photo and handle');
    expect(calls).toEqual([
      { method: 'PUT', path: '/creators/me/platforms/youtube', body: { handle: 'https://youtube.com/@adacodes', followerCount: 1200 } },
    ]);
    type('Handle', 'Ada Codes!');
    expect((screen.getByLabelText('Handle') as HTMLInputElement).value).toBe('adacodes');
    expect(button('Continue').disabled).toBe(true);
    pickPhoto();
    await enabled('Continue');
    fireEvent.click(button('Continue'));

    await screen.findByText('What do you make?');
    expect(calls.at(-1)).toEqual({ method: 'PATCH', path: '/creators/me', body: { avatarUrl: 'https://cdn.test/ada.png', handle: 'adacodes' } });
    type('Bio', 'Too short');
    expect(screen.getByText('9 of 40 characters')).toBeTruthy();
    fireEvent.click(button('food'));
    expect(button('Finish').disabled).toBe(true);
    type('Bio', `  ${BIO}  `);
    fireEvent.click(button('Finish'));

    expect(await screen.findByText('Your profile is in review')).toBeTruthy();
    // This card would stand in for that page.
    expect(screen.queryByRole('link', { name: 'Your data' })).toBeNull();
    expect(calls.at(-1)).toEqual({ method: 'PATCH', path: '/creators/me', body: { bio: BIO, categories: ['food'] } });
    expect(portalMenu()).toBeNull();
    fireEvent.click(button('Continue'));
    await waitFor(() => expect(portalMenu()).toBeTruthy());
    expect(pathname()).toBe('/creator/offerings/off_1');
    // The menu's photo is the one they just added.
    await waitFor(() => expect(screen.getByAltText('Ada Lovelace').getAttribute('src')).toBe('https://cdn.test/ada.png'));
  });

  it('picks up at the first step left, and an approved creator is told they’re live', async () => {
    saved = { handle: 'ada', avatarUrl: null, bio: BIO, categories: ['tech'] };
    channels = [{ id: 'cpf_1', platform: 'tiktok', handle: 'ada', followerCount: null }];
    extra = { reviewStatus: 'approved' };
    // Where the reminder email's button goes.
    open('/creator/profile');
    await screen.findByText('Your photo and handle');
    pickPhoto();
    await enabled('Continue');
    fireEvent.click(button('Continue'));
    expect(await screen.findByText('Your profile is live')).toBeTruthy();
    fireEvent.click(button('Browse programs'));
    await waitFor(() => expect(pathname()).toBe('/creator/discover'));
    expect(portalMenu()).toBeTruthy();
  });

  it('adds several channels, and takes one off again', async () => {
    open();
    await screen.findByText('Where do you publish?');
    type('Handle or link', 'ada');
    fireEvent.click(button('Add another'));
    await screen.findByRole('button', { name: 'Remove TikTok' });
    // TikTok is taken now; the form is empty and on to the next one.
    expect((screen.getByLabelText('Platform') as HTMLSelectElement).value).toBe('instagram');
    expect((screen.getByLabelText('Handle or link') as HTMLInputElement).value).toBe('');
    await enabled('Continue');
    fireEvent.click(button('Remove TikTok'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove TikTok' })).toBeNull());
    expect(button('Continue').disabled).toBe(true);
  });

  it('says what’s wrong with a channel and stays on it', async () => {
    refuse['PUT /creators/me/platforms/tiktok'] = { status: 400, body: { error: 'handle_wrong_platform', platform: 'youtube' } };
    open();
    await screen.findByText('Where do you publish?');
    type('Handle or link', 'https://youtube.com/@ada');
    fireEvent.click(button('Continue'));
    expect(await screen.findByText('That’s a YouTube link, not TikTok.')).toBeTruthy();
    expect((screen.getByLabelText('Handle or link') as HTMLInputElement).value).toBe('https://youtube.com/@ada');
  });
});

describe('photo and handle', () => {
  beforeEach(() => {
    channels = [{ id: 'cpf_1', platform: 'instagram', handle: 'ada.codes', followerCount: null }];
  });

  it('starts from the handle they use elsewhere, and won’t take a taken one', async () => {
    saved.avatarUrl = 'https://cdn.test/a.png';
    open();
    await screen.findByText('Your photo and handle');
    expect((screen.getByLabelText('Handle') as HTMLInputElement).value).toBe('ada-codes');
    await enabled('Continue');
    type('Handle', 'taken');
    expect(await screen.findByText('Already taken. Pick another.')).toBeTruthy();
    expect(button('Continue').disabled).toBe(true);
  });

  it('says so when somebody else gets the handle first', async () => {
    saved.avatarUrl = 'https://cdn.test/a.png';
    refuse['PATCH /creators/me'] = { status: 409, body: { error: 'handle_taken' } };
    open();
    await screen.findByText('Your photo and handle');
    await enabled('Continue');
    fireEvent.click(button('Continue'));
    expect(await screen.findByText('That handle is already taken. Pick another.')).toBeTruthy();
  });

  it('taking the photo off doesn’t pass the step', async () => {
    saved.avatarUrl = 'https://cdn.test/a.png';
    open();
    await screen.findByText('Your photo and handle');
    await enabled('Continue');
    fireEvent.click(button('Remove'));
    expect(button('Continue').disabled).toBe(true);
    expect(calls).toEqual([]);
  });

  it('redraws a phone’s photo to fit instead of refusing it', async () => {
    const drawn: string[] = [];
    vi.stubGlobal('createImageBitmap', async () => ({ width: 4032, height: 3024, close() {} }));
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {}, fillRect() {} } as never);
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, done, type) {
      drawn.push(`${type} ${this.width}x${this.height}`);
      done(new Blob(['small'], { type }));
    });
    try {
      open();
      await screen.findByText('Your photo and handle');
      pickPhoto(6 * 1024 * 1024);
      await enabled('Continue');
      expect(drawn).toEqual(['image/png 1024x768']);
      expect((calls[0]!.body as Blob).size).toBe(5);
    } finally {
      getContext.mockRestore();
      toBlob.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('suggests a handle from a channel, else the name, else nothing', () => {
    const on = (platform: string, handle: string) => [{ platform, handle }] as Parameters<typeof suggestHandle>[1];
    expect(suggestHandle('Ada Lovelace', on('tiktok', '@AdaCodes'))).toBe('adacodes');
    expect(suggestHandle('Ada Lovelace', on('website', 'https://ada.dev'))).toBe('ada-lovelace');
    expect(suggestHandle('Ada Lovelace', [])).toBe('ada-lovelace');
    expect(suggestHandle('山田', [])).toBe('');
  });
});

describe('ways out', () => {
  it('signs out', async () => {
    open();
    await screen.findByText('Where do you publish?');
    fireEvent.click(button('Sign out'));
    expect(await screen.findByText('Landing page')).toBeTruthy();
    expect(calls).toEqual([{ method: 'POST', path: '/creators/signout', body: undefined }]);
  });

  it('can still get their data or delete the account, and go back', async () => {
    open();
    await screen.findByText('Where do you publish?');
    fireEvent.click(screen.getByRole('link', { name: 'Your data' }));
    expect(await screen.findByText('Download my data')).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: '← Back to setup' }));
    expect(await screen.findByText('Where do you publish?')).toBeTruthy();
  });

  it('keeps what they’ve written through Back and a look at their data', async () => {
    saved = { handle: 'ada', avatarUrl: 'https://cdn.test/a.png', bio: null, categories: [] };
    channels = [{ id: 'cpf_1', platform: 'tiktok', handle: 'ada', followerCount: null }];
    open();
    await screen.findByText('What do you make?');
    type('Bio', BIO);
    fireEvent.click(button('food'));
    fireEvent.click(screen.getByRole('link', { name: 'Your data' }));
    await screen.findByText('Download my data');
    expect(screen.queryByRole('link', { name: 'Your data' })).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: '← Back to setup' }));
    await screen.findByText('What do you make?');
    fireEvent.click(button('Back'));
    await screen.findByText('Your photo and handle');
    await enabled('Continue');
    fireEvent.click(button('Continue'));
    await screen.findByText('What do you make?');
    expect((screen.getByLabelText('Bio') as HTMLTextAreaElement).value).toBe(BIO);
    expect(button('Finish').disabled).toBe(false);
  });

  it('deleting the account, which signs them out, ends at sign-in', async () => {
    open('/creator/profile/account');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete my account' }));
    fireEvent.change(screen.getByPlaceholderText('ada@example.com'), { target: { value: 'ada@example.com' } });
    fireEvent.click(button('Permanently delete'));
    expect(await screen.findByText('Sign in page')).toBeTruthy();
  });
});

it('shows OpenPartner’s messages above the steps', async () => {
  extra = { unreadMessageCount: 1 };
  refuse['GET /creators/me/messages'] = {
    status: 200,
    body: { messages: [{ id: 'cm_1', body: 'Please write your bio in English.', createdAt: '2026-12-20T00:00:00.000Z', readAt: null }] },
  };
  open();
  await screen.findByText('Where do you publish?');
  expect(await screen.findByText('Please write your bio in English.')).toBeTruthy();
});
