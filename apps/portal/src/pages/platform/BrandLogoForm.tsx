import { useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { foundLogo, IMAGE_ACCEPT, readImage, type PickedImage, type SiteImage } from '../../lib/site-images.js';
import { theme } from '../../theme.js';
import { Button, ErrorBanner } from '../../ui.js';
import { friendlyPlatformError, papi } from './lib.js';

/**
 * A logo for a brand that has none: the one on its own site to look at and
 * accept, or a file the operator picks. The API refuses it if the brand has
 * added one meanwhile.
 */
export function BrandLogoForm({
  brandId,
  brandName,
  onCancel,
  onSaved,
}: {
  brandId: string;
  brandName: string;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<PickedImage | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const site = useQuery({
    queryKey: ['platform-brand-site-logo', brandId],
    queryFn: async () => {
      const r = await papi<{ site: string | null; logo: SiteImage | null }>(`/platform-admin/brands/${brandId}/site-logo`);
      return { host: r.site && URL.canParse(r.site) ? new URL(r.site).host : null, logo: await foundLogo(r.logo) };
    },
    staleTime: Infinity,
    retry: false,
  });
  const save = useMutation({
    mutationFn: (image: PickedImage) => papi(`/platform-admin/brands/${brandId}/logo`, { method: 'POST', body: image.file }),
    onSuccess: onSaved,
  });

  const image = picked ?? site.data?.logo ?? null;
  const host = site.data?.host;
  const error = problem ?? (save.error ? friendlyPlatformError(save.error) : null);
  return (
    <div
      style={{
        marginTop: 14,
        padding: 14,
        background: theme.surface2,
        border: `1px solid ${theme.border}`,
        borderRadius: theme.radiusSm,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
        {image && <LogoTile src={image.src} name={brandName} size={72} />}
        <div style={{ flex: 1, minWidth: 180, fontSize: 13, color: theme.textMuted }}>
          {picked
            ? picked.file.name
            : site.isPending
              ? 'Looking on their site…'
              : image
                ? `From ${host}`
                : host
                  ? `None found on ${host}.`
                  : site.isError
                    ? 'The lookup failed.'
                    : 'No program to look at.'}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {image && (
            <Button size="sm" disabled={save.isPending} onClick={() => save.mutate(image)}>
              {save.isPending ? 'Saving…' : 'Use this logo'}
            </Button>
          )}
          <Button size="sm" variant="secondary" onClick={() => input.current?.click()}>
            {image ? 'Upload another' : 'Upload'}
          </Button>
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </div>
      <input
        ref={input}
        type="file"
        accept={IMAGE_ACCEPT}
        aria-label={`Upload a logo for ${brandName}`}
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (!file) return;
          readImage(file).then(
            (next) => {
              setProblem(null);
              setPicked(next);
            },
            (err: Error) => setProblem(err.message),
          );
        }}
      />
      {error && (
        <div style={{ marginTop: 10 }}>
          <ErrorBanner error={error} />
        </div>
      )}
    </div>
  );
}

/** On white in both themes, as the marketplace shows it. */
export function LogoTile({ src, name, size }: { src: string; name: string; size: number }) {
  return (
    <img
      src={src}
      alt={`${name} logo`}
      style={{
        width: size,
        height: size,
        boxSizing: 'border-box',
        objectFit: 'contain',
        background: '#fff',
        border: `1px solid ${theme.border}`,
        borderRadius: theme.radiusSm,
        flexShrink: 0,
      }}
    />
  );
}
