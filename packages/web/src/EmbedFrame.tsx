import type { SurfaceState } from '@opensight/embedding-sdk/surface';
import type { EmbedDesignTokens } from '@opensight/embedding-sdk/appearance';
import { useEffect, useRef, type ReactNode } from 'react';
import { observeEmbedHeight } from './embed-height.js';

export type EmbedState = 'loading' | 'empty' | 'error' | 'expired' | 'ready';
export interface EmbedBrand {
  tokens?: EmbedDesignTokens;
  palette: 'navy' | 'teal' | 'plum'; font: 'system' | 'sans'; layout: 'comfortable' | 'compact';
  productName: string; iframeTitle: string; logoAssetId: string | null; faviconAssetId: string | null;
}
export const defaultEmbedBrand: EmbedBrand = { palette: 'navy', font: 'system', layout: 'comfortable', productName: 'OpenSight', iframeTitle: 'OpenSight dashboard', logoAssetId: null, faviconAssetId: null };
/** D-102 Q7 (#341) amends HQ-5 for embedded surfaces only: a tenant that supplies its own
 * product name AND logo gets frames with no OpenSight branding or notices. Both are required —
 * a name alone or a logo alone keeps the notices, so partial branding never silently drops them. */
export function embedBrandingRemoved(appearance: EmbedBrand): boolean {
  return appearance.productName !== defaultEmbedBrand.productName && appearance.logoAssetId !== null;
}
/** The frame's accessible title: a fully branded tenant that never replaced the default
 * iframe title is labelled by its own product name, never by the OpenSight default. */
export function embedTitle(appearance: EmbedBrand): string {
  return embedBrandingRemoved(appearance) && appearance.iframeTitle === defaultEmbedBrand.iframeTitle
    ? appearance.productName : appearance.iframeTitle;
}
export const embedStates = {
  loading: { title: 'Loading dashboard', detail: 'Checking access and preparing your view.', symbol: '…' },
  empty: { title: 'No visuals in this dashboard', detail: 'There is no content to display in this view.', symbol: '□' },
  error: { title: 'Dashboard unavailable', detail: 'Data access was denied. Ask your administrator to review your permissions.', symbol: '!' },
  expired: { title: 'Embed URL expired', detail: 'Request a fresh URL through the hosted API to continue.', symbol: '◷' },
} as const;
/** Only server-validated raster bytes belong here. No external URL or SVG fallback. */
export function embedAsset(id: string | null, assets: Readonly<Record<string, string>>): string | undefined {
  const value = id && Object.hasOwn(assets, id) ? assets[id] : undefined;
  if (!value) return undefined;
  if (value.length <= 90022 && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) return value;
  // #436: session shells reference the selected images by their per-session
  // URL instead of inlining them. Only that exact same-origin shape, ending
  // in the requested asset id, is accepted — no external URL ever passes.
  return /^\/embed\/sessions\/[A-Za-z0-9_-]{32}\/assets\/[A-Za-z0-9_-]{1,512}$/.test(value) && value.endsWith(`/assets/${id}`) ? value : undefined;
}
export function EmbedFrame({ state, appearance = defaultEmbedBrand, assets = {}, title, detail, children, statusTitle, statusAction, header = 'visible', viewLabel = 'Dashboard view', description = 'Dashboard snapshot · rendered with your data access permissions', onHeight }: {
  onHeight?: (height: number) => void;
  header?: SurfaceState; state: EmbedState; appearance?: EmbedBrand; assets?: Readonly<Record<string, string>>; title?: string; detail?: string; children?: ReactNode; viewLabel?: string; description?: string; statusTitle?: string; statusAction?: ReactNode;
}) {
  // Classes always come from the fixed table, never from caller-supplied CSS.
  const palette = { navy: 'embed-navy', teal: 'embed-teal', plum: 'embed-plum' }[appearance.palette] ?? 'embed-navy';
  const font = appearance.font === 'sans' ? 'embed-sans' : 'embed-system';
  const layout = appearance.layout === 'compact' ? 'embed-compact' : 'embed-comfortable';
  const logo = embedAsset(appearance.logoAssetId, assets), message = state === 'ready' ? undefined : embedStates[state];
  const brandingRemoved = embedBrandingRemoved(appearance);
  const frame = useRef<HTMLElement>(null);
  useEffect(() => {
    if (onHeight && frame.current) return observeEmbedHeight([...frame.current.children], onHeight);
  }, [onHeight, state, header, brandingRemoved]);
  return <main ref={frame} className={`embed-frame ${palette} ${font} ${layout}`} aria-label={embedTitle(appearance)}>
    {header !== 'hidden' && <header className="embed-brand" aria-disabled={header === 'disabled' || undefined}>{logo && <img src={logo} alt="" width="32" height="32" />}<span>{appearance.productName}</span><span className="embed-view-label">{viewLabel}</span></header>}
    {message ? <section className={`embed-state embed-state-${state}`} role={state === 'error' ? 'alert' : 'status'} aria-live="polite">
      <span className="embed-state-symbol" aria-hidden="true">{message.symbol}</span><h1>{statusTitle ?? message.title}</h1><p>{detail ?? message.detail}</p>
      {statusAction}
    </section> : <section className="embed-content"><h1>{title}</h1><p>{description}</p>{children}</section>}
    {!brandingRemoved && <footer className="embed-notices"><span>OpenSight · Apache-2.0</span><span>Data access permissions apply</span></footer>}
  </main>;
}
