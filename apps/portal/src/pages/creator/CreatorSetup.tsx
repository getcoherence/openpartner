/**
 * First-visit setup for a creator: channels, photo and handle, then bio and
 * categories, the five things a profile needs before brands can find it.
 *
 * Until they're all there the steps take the place of every page in the
 * creator portal (docs/creator-setup.md). Creators who left their first
 * visit without finishing almost never came back, and an unfinished profile
 * can't be found or apply to anything. Who is held is the Network's call:
 * `setupRequired` on GET /creators/me (its creator-setup.ts).
 *
 * The steps show at whatever address the creator opened, so a link to a
 * program still opens that program once they're done. Each step saves as it
 * is passed, and the Network's checklist says which are done, so a creator
 * who leaves picks up where they stopped.
 */

import { useRef, useState, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Plus, X } from 'lucide-react';
import { theme } from '../../theme.js';
import { Button, Card, ErrorBanner, Input, Label, Select, Textarea } from '../../ui.js';
import { CookieSettingsButton } from '../../lib/ConsentBanner.js';
import {
  AvatarUploader,
  CATEGORIES,
  Chips,
  MIN_BIO_LENGTH,
  PLATFORMS,
  platformSaveError,
  type NetworkProfile,
  type Platform,
  type PlatformRow,
} from '../../lib/NetworkProfileEditor.js';
import { audienceWord, PlatformMark } from '../../lib/PlatformMark.js';
import { publicStorefrontUrl } from '../../lib/public-site.js';
import { Stepper } from '../../lib/Stepper.js';
import { useIsMobile } from '../../lib/useMediaQuery.js';
import { Logo } from '../auth/Shared.js';
import { ApiError, creatorApi } from './creator-api.js';
import { CreatorLocationPrompt, useCreatorLocationMissing } from './CreatorLocation.js';
import { CreatorDangerZone, creatorProfileAdapter } from './CreatorMyProfile.js';
import { CreatorReviewBanners, type CreatorReviewState } from './CreatorReview.js';
import { useCreatorSignOut } from './useCreatorSignOut.js';
import { cleanHandle, useHandleStatus } from './useHandleStatus.js';

type SetupProfile = NetworkProfile &
  CreatorReviewState & {
    /** Absent on a Network from before the setup steps: nobody is held. */
    setupRequired?: boolean;
  };

const ACCOUNT_PATH = '/creator/profile/account';

/**
 * Shows the setup steps in place of the portal while the Network says to,
 * and one last card when they're finished. A failed read opens the portal,
 * which has its own banner for an unfinished profile.
 */
export function CreatorSetupGate({ onFinished, children }: { onFinished: () => void; children: ReactNode }) {
  const me = useQuery({
    queryKey: creatorProfileAdapter.profileKey,
    queryFn: () => creatorApi<SetupProfile>('/creators/me'),
    retry: false,
    staleTime: 60_000,
  });
  // Held at some point in this visit: they're told they've finished. Anyone
  // else just gets the portal.
  const held = useRef(false);
  const [left, setLeft] = useState(false);
  // Only the first read is waited for. After a failed one the portal's own
  // banners ask again, which must not take the portal away from under them.
  const answered = useRef(false);
  if (!me.isPending) answered.current = true;

  if (!answered.current) {
    return (
      <SetupFrame>
        <Card>Loading…</Card>
      </SetupFrame>
    );
  }
  if (me.data?.setupRequired) {
    held.current = true;
    // Signed out elsewhere, or they just asked for their account's deletion.
    if (me.error instanceof ApiError && me.error.status === 401) return <Navigate to="/creator/login" replace />;
    return <SetupSteps profile={me.data} />;
  }
  if (held.current && !left && me.data?.profileComplete) {
    return (
      <SetupDone
        approved={me.data.reviewStatus === 'approved'}
        onLeave={() => {
          onFinished();
          setLeft(true);
        }}
      />
    );
  }
  return <>{children}</>;
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

type StepId = 'channels' | 'profile' | 'about';

/** The Network's five requirements, in the order they're asked for. */
const STEPS: ReadonlyArray<{ id: StepId; label: string; fields: readonly string[] }> = [
  { id: 'channels', label: 'Channels', fields: ['platforms'] },
  { id: 'profile', label: 'Photo and handle', fields: ['avatar', 'handle'] },
  { id: 'about', label: 'About you', fields: ['bio', 'categories'] },
];

function stepDone(profile: SetupProfile, step: (typeof STEPS)[number]): boolean {
  return step.fields.every((f) => profile.profileChecklist?.some((i) => i.field === f && i.done));
}

const firstUndone = (profile: SetupProfile): StepId => (STEPS.find((s) => !stepDone(profile, s)) ?? STEPS[0]!).id;

interface AboutDraft {
  bio: string;
  categories: string[];
}

interface StepProps {
  profile: SetupProfile;
  channels: PlatformRow[];
  about: AboutDraft;
  onAboutChange: (next: AboutDraft) => void;
  onBack?: () => void;
  /** What the step had to save is saved. */
  onDone: () => Promise<void>;
}

function SetupSteps({ profile }: { profile: SetupProfile }) {
  const isMobile = useIsMobile();
  const qc = useQueryClient();
  const { pathname } = useLocation();
  // Moves only when a step is passed: a photo saves as it's uploaded, and
  // the step mustn't slip away from under the rest of it.
  const [at, setAt] = useState<StepId>(() => firstUndone(profile));
  // Kept here so what they've written survives Back and a look at their data.
  const [about, setAbout] = useState<AboutDraft>({ bio: profile.bio ?? '', categories: profile.categories ?? [] });
  const channels = useQuery({
    queryKey: creatorProfileAdapter.platformsKey,
    queryFn: () => creatorProfileAdapter.listPlatforms(),
    retry: false,
  });

  if (pathname === ACCOUNT_PATH) {
    return (
      <SetupFrame>
        <CreatorDangerZone email={profile.email} pendingDeletionAt={null} />
        <div style={{ marginTop: 16, fontSize: 13 }}>
          <Link to="/creator/profile" style={{ color: theme.accentText }}>← Back to setup</Link>
        </div>
      </SetupFrame>
    );
  }

  const index = STEPS.findIndex((s) => s.id === at);
  const props: StepProps = {
    profile,
    channels: channels.data?.platforms ?? [],
    about,
    onAboutChange: setAbout,
    onBack: index > 0 ? () => setAt(STEPS[index - 1]!.id) : undefined,
    onDone: async () => {
      await qc.invalidateQueries({ queryKey: creatorProfileAdapter.profileKey });
      const fresh = qc.getQueryData<SetupProfile>(creatorProfileAdapter.profileKey) ?? profile;
      // Finished: CreatorSetupGate takes it from here.
      if (!fresh.setupRequired) return;
      setAt((STEPS.slice(index + 1).find((s) => !stepDone(fresh, s)) ?? { id: firstUndone(fresh) }).id);
    },
  };

  return (
    <SetupFrame above={<SetupNotices isMobile={isMobile} />}>
      <Stepper steps={STEPS.map((s) => s.label)} current={index} compact={isMobile} />
      <Card>
        <ErrorBanner error={channels.error} />
        {channels.isPending ? (
          'Loading…'
        ) : at === 'channels' ? (
          <ChannelsStep {...props} />
        ) : at === 'profile' ? (
          <ProfileStep {...props} />
        ) : (
          <AboutStep {...props} />
        )}
      </Card>
    </SetupFrame>
  );
}

/** What the portal says above its pages, for a creator who can't see them:
 *  the country question, and messages from OpenPartner. */
function SetupNotices({ isMobile }: { isMobile: boolean }) {
  const locationMissing = useCreatorLocationMissing();
  return (
    <>
      {locationMissing && <CreatorLocationPrompt isMobile={isMobile} />}
      <CreatorReviewBanners isMobile={isMobile} />
    </>
  );
}

// ---------------------------------------------------------------------------
// 1. Channels
// ---------------------------------------------------------------------------

function ChannelsStep({ channels, onDone }: StepProps) {
  const qc = useQueryClient();
  const remaining = PLATFORMS.filter((p) => !channels.some((c) => c.platform === p.kind));
  const [picked, setPicked] = useState<Platform | null>(null);
  const [handle, setHandle] = useState('');
  const [followers, setFollowers] = useState('');
  const current = remaining.find((p) => p.kind === picked) ?? remaining[0];
  const draft = !!current && handle.trim() !== '';

  const saveDraft = async () => {
    if (!current || !draft) return;
    await creatorProfileAdapter.putPlatform(current.kind, {
      handle: handle.trim(),
      followerCount: followers === '' ? null : Number(followers),
    });
    await qc.invalidateQueries({ queryKey: creatorProfileAdapter.platformsKey });
    setPicked(null);
    setHandle('');
    setFollowers('');
  };
  const add = useMutation({ mutationFn: saveDraft });
  const next = useMutation({
    mutationFn: async () => {
      await saveDraft();
      await onDone();
    },
  });
  const remove = useMutation({
    mutationFn: async (platform: Platform) => {
      await creatorProfileAdapter.deletePlatform(platform);
      await qc.invalidateQueries({ queryKey: creatorProfileAdapter.platformsKey });
    },
  });
  const busy = add.isPending || next.isPending || remove.isPending;
  const error = add.error ?? next.error;
  const audience = current ? audienceWord(current.kind) : 'followers';

  return (
    <StepForm title="Where do you publish?" onNext={() => next.mutate()} busy={busy} disabled={!draft && channels.length === 0}>
      <ErrorBanner error={error ? platformSaveError(error, current?.label ?? 'channel') : remove.error} />
      {channels.length > 0 && (
        <ul style={{ listStyle: 'none', margin: '0 0 16px', padding: 0, display: 'grid', gap: 8 }}>
          {channels.map((c) => {
            const label = PLATFORMS.find((p) => p.kind === c.platform)?.label ?? c.platform;
            return (
              <li key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 14, padding: '8px 12px', background: theme.surface2, borderRadius: theme.radiusSm }}>
                <PlatformMark platform={c.platform} size={16} />
                <span>{label}</span>
                <span style={{ flex: 1, minWidth: 0, color: theme.textMuted, overflowWrap: 'anywhere' }}>{c.handle}</span>
                <Button variant="ghost" size="sm" aria-label={`Remove ${label}`} icon={<X size={14} />} disabled={busy} onClick={() => remove.mutate(c.platform)} />
              </li>
            );
          })}
        </ul>
      )}
      {current && (
        <>
          <Field label="Platform" htmlFor="setup-platform">
            <Select id="setup-platform" value={current.kind} onChange={(e) => setPicked(e.target.value as Platform)}>
              {remaining.map((p) => (
                <option key={p.kind} value={p.kind}>{p.label}</option>
              ))}
            </Select>
          </Field>
          <Field label="Handle or link" htmlFor="setup-channel-handle">
            <Input
              id="setup-channel-handle"
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
              placeholder={current.placeholder}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </Field>
          <Field label={`${audience[0]!.toUpperCase()}${audience.slice(1)} (optional)`} htmlFor="setup-followers">
            <Input id="setup-followers" type="number" inputMode="numeric" min={0} step={1} value={followers} onChange={(e) => setFollowers(e.target.value)} />
          </Field>
          <Button variant="secondary" size="sm" icon={<Plus size={14} />} disabled={!draft || busy} onClick={() => add.mutate()}>
            Add another
          </Button>
        </>
      )}
    </StepForm>
  );
}

// ---------------------------------------------------------------------------
// 2. Photo and handle
// ---------------------------------------------------------------------------

/** Channels whose handle isn't one person's name for themselves. */
const NOT_A_NAME: ReadonlySet<Platform> = new Set<Platform>(['website', 'newsletter', 'podcast', 'discord', 'reddit', 'bluesky']);

/** A handle to start from: the one they use elsewhere, else their name. */
export function suggestHandle(name: string, channels: ReadonlyArray<Pick<PlatformRow, 'platform' | 'handle'>>): string {
  const channel = channels.find((c) => !NOT_A_NAME.has(c.platform));
  for (const from of [channel?.handle ?? '', name]) {
    const handle = cleanHandle(from.trim().replace(/[\s.]+/g, '-')).replace(/^-+|-+$/g, '').slice(0, 40);
    if (handle.length >= 2) return handle;
  }
  return '';
}

function ProfileStep({ profile, channels, onBack, onDone }: StepProps) {
  const [avatarUrl, setAvatarUrl] = useState(profile.avatarUrl ?? '');
  const [handle, setHandle] = useState(profile.handle || suggestHandle(profile.name, channels));
  const status = useHandleStatus(handle, profile.handle);
  const save = useMutation({
    mutationFn: async () => {
      await creatorProfileAdapter.updateProfile({ avatarUrl, handle });
      await onDone();
    },
  });
  return (
    <StepForm
      title="Your photo and handle"
      onBack={onBack}
      onNext={() => save.mutate()}
      busy={save.isPending}
      disabled={!avatarUrl || handle.length < 2 || status === 'taken' || status === 'checking'}
    >
      <ErrorBanner error={save.error ? profileSaveError(save.error) : null} />
      <div style={{ marginBottom: 18 }}>
        <AvatarUploader value={avatarUrl} onChange={setAvatarUrl} name={profile.name} upload={creatorProfileAdapter.uploadAvatar} />
      </div>
      <Field
        label="Handle"
        htmlFor="setup-handle"
        hint={
          status === 'taken' ? (
            <span style={{ color: theme.danger }}>Already taken. Pick another.</span>
          ) : status === 'available' ? (
            <span style={{ color: theme.success }}>✓ {publicStorefrontUrl(handle).replace(/^https?:\/\//, '')}</span>
          ) : (
            publicStorefrontUrl(handle || 'your-handle').replace(/^https?:\/\//, '')
          )
        }
      >
        <Input
          id="setup-handle"
          value={handle}
          onChange={(e) => setHandle(cleanHandle(e.target.value))}
          placeholder="your-handle"
          maxLength={40}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          style={{ fontFamily: theme.fontMono }}
        />
      </Field>
    </StepForm>
  );
}

function profileSaveError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('handle_taken')) return 'That handle is already taken. Pick another.';
  return message;
}

// ---------------------------------------------------------------------------
// 3. About you
// ---------------------------------------------------------------------------

/** The Network's cap on categories. */
const MAX_CATEGORIES = 12;

function AboutStep({ about, onAboutChange, onBack, onDone }: StepProps) {
  const { bio, categories } = about;
  // Characters as the Network counts them: an emoji is one.
  const length = [...bio.trim()].length;
  const save = useMutation({
    mutationFn: async () => {
      await creatorProfileAdapter.updateProfile({ bio: bio.trim(), categories });
      await onDone();
    },
  });
  return (
    <StepForm
      title="What do you make?"
      onBack={onBack}
      onNext={() => save.mutate()}
      nextLabel="Finish"
      busy={save.isPending}
      disabled={length < MIN_BIO_LENGTH || categories.length === 0 || categories.length > MAX_CATEGORIES}
    >
      <ErrorBanner error={save.error} />
      <Field label="Bio" htmlFor="setup-bio" hint={length < MIN_BIO_LENGTH ? `${length} of ${MIN_BIO_LENGTH} characters` : undefined}>
        <Textarea
          id="setup-bio"
          value={bio}
          onChange={(e) => onAboutChange({ ...about, bio: e.target.value })}
          rows={4}
          maxLength={2000}
          placeholder="I make weekly videos about home espresso for people buying their first machine."
        />
      </Field>
      <Field label="Categories" hint={categories.length > MAX_CATEGORIES ? `Pick up to ${MAX_CATEGORIES}.` : undefined}>
        <Chips options={CATEGORIES} selected={categories as Array<(typeof CATEGORIES)[number]>} onChange={(next) => onAboutChange({ ...about, categories: next })} />
      </Field>
    </StepForm>
  );
}

// ---------------------------------------------------------------------------
// Finished
// ---------------------------------------------------------------------------

/** Where a creator starts: nothing in particular was asked for. */
const NO_DESTINATION = /^\/creator(?:\/(?:discover|profile(?:\/.*)?)?)?$/;

function SetupDone({ approved, onLeave }: { approved: boolean; onLeave: () => void }) {
  const nav = useNavigate();
  const { pathname } = useLocation();
  const browse = NO_DESTINATION.test(pathname);
  return (
    <SetupFrame dataLink={false}>
      <Card style={{ textAlign: 'center', padding: '36px 24px' }}>
        <CheckCircle2 size={32} style={{ color: theme.success }} />
        <h2 style={{ fontSize: 18, fontWeight: 600, margin: '12px 0 6px' }}>
          {approved ? 'Your profile is live' : 'Your profile is in review'}
        </h2>
        <p style={{ fontSize: 14, color: theme.textMuted, margin: '0 0 20px', lineHeight: 1.5 }}>
          {approved
            ? 'Brands can find you, and you can apply to programs.'
            : 'We check every new profile before brands see it. You can look around in the meantime.'}
        </p>
        <Button
          onClick={() => {
            if (browse) nav('/creator/discover', { replace: true });
            onLeave();
          }}
        >
          {browse ? 'Browse programs' : 'Continue'}
        </Button>
      </Card>
    </SetupFrame>
  );
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

function SetupFrame({ above, dataLink = true, children }: { above?: ReactNode; dataLink?: boolean; children: ReactNode }) {
  const isMobile = useIsMobile();
  const signOut = useCreatorSignOut();
  const { pathname } = useLocation();
  return (
    <div style={{ minHeight: '100vh', background: theme.bg, color: theme.text, fontFamily: theme.fontSans }}>
      <div style={{ maxWidth: 672, margin: '0 auto' }}>{above}</div>
      <div style={{ maxWidth: 640, margin: '0 auto', padding: isMobile ? '20px 16px 40px' : '40px 24px 64px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 24 }}>
          <Logo size={24} />
          <h1 style={{ fontSize: 20, fontWeight: 600, margin: 0, flex: 1, minWidth: 0 }}>Set up your profile</h1>
          <Button variant="ghost" size="sm" onClick={() => void signOut()}>
            Sign out
          </Button>
        </div>
        {children}
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 16, marginTop: 24, fontSize: 12 }}>
          {dataLink && pathname !== ACCOUNT_PATH && <Link to={ACCOUNT_PATH} style={{ color: theme.textDim }}>Your data</Link>}
          <CookieSettingsButton />
        </div>
      </div>
    </div>
  );
}

function StepForm({
  title,
  onBack,
  onNext,
  nextLabel = 'Continue',
  disabled,
  busy,
  children,
}: {
  title: string;
  onBack?: () => void;
  onNext: () => void;
  nextLabel?: string;
  disabled: boolean;
  busy: boolean;
  children: ReactNode;
}) {
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!disabled && !busy) onNext();
      }}
    >
      <h2 style={{ fontSize: 16, fontWeight: 600, margin: '0 0 16px' }}>{title}</h2>
      {children}
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginTop: 20 }}>
        {onBack ? (
          <Button variant="ghost" onClick={onBack} disabled={busy}>
            Back
          </Button>
        ) : (
          <span />
        )}
        <Button type="submit" disabled={disabled || busy}>
          {busy ? 'Saving…' : nextLabel}
        </Button>
      </div>
    </form>
  );
}

function Field({ label, htmlFor, hint, children }: { label: string; htmlFor?: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div style={{ marginBottom: 14 }}>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {hint && <div style={{ fontSize: 12, color: theme.textMuted, marginTop: 6 }}>{hint}</div>}
    </div>
  );
}
