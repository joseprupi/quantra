/**
 * Optional Google Analytics 4 page-view tracking for the portal.
 *
 * RUNTIME-configured: the self-hosted container entrypoint writes
 * `gaMeasurementId` into `window.__QUANTRA_CONFIG__` only when the
 * `GA_MEASUREMENT_ID` env var is set. Absent/empty/malformed ⇒ nothing is
 * loaded at all (no script tag, no `dataLayer`, no network call), so local and
 * self-hosted stacks stay silent by default.
 *
 * Privacy rules (enforced here, the only place that talks to gtag):
 *   - `anonymize_ip`, Google signals + ad personalisation off, no user id.
 *   - page views carry the PATH only (query string and hash dropped: they can
 *     hold request ids, entity ids, vol surface ids).
 *   - coarse events carry a NAME only: `price_run {product}` and
 *     `vol_calibrate {method}`. Never numbers, pricing payloads or market data.
 */
import { getGaMeasurementId } from './runtimeConfig';

type Gtag = (...args: unknown[]) => void;
interface GaWindow {
  dataLayer?: unknown[];
  gtag?: Gtag;
}

const SCRIPT_ID = 'quantra-ga4';
let activeId: string | null = null;

function win(): GaWindow & Window {
  return window as unknown as GaWindow & Window;
}

/** Load gtag.js when a measurement id is configured. Returns true when active. */
export function initAnalytics(): boolean {
  const id = getGaMeasurementId();
  if (!id || typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (activeId === id) return true;
  const w = win();
  w.dataLayer = w.dataLayer || [];
  // gtag.js expects the `arguments` object itself, not an array copy.
  w.gtag = function gtag() {
    // eslint-disable-next-line prefer-rest-params
    w.dataLayer!.push(arguments);
  };
  w.gtag('js', new Date());
  w.gtag('config', id, {
    send_page_view: false, // the router listener sends page_view itself
    anonymize_ip: true,
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
  });
  if (!document.getElementById(SCRIPT_ID)) {
    const s = document.createElement('script');
    s.id = SCRIPT_ID;
    s.async = true;
    s.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(id)}`;
    document.head.appendChild(s);
  }
  activeId = id;
  return true;
}

export function isAnalyticsActive(): boolean {
  return activeId !== null;
}

function send(name: string, params: Record<string, string>): void {
  if (!activeId) return;
  const g = win().gtag;
  if (typeof g === 'function') g('event', name, params);
}

/** page_view for an SPA route change. Only the pathname is reported. */
export function trackPageView(pathname: string): void {
  if (!activeId) return;
  const path = (pathname.split(/[?#]/)[0] || '/').slice(0, 200);
  send('page_view', {
    page_path: path,
    page_location: `${window.location.origin}${path}`,
    page_title: document.title,
  });
}

/** A short identifier, or null (keeps free text and numbers out of events). */
function label(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(value) ? value : null;
}

/**
 * Coarse usage events derived from an orchestrator POST. Only the route and,
 * for calibration, the method name are read; the body is otherwise ignored.
 */
export function trackOrchestratorPost(path: string, body: unknown): void {
  if (!activeId) return;
  const route = path.split('?')[0];
  if (route.startsWith('/v1/price/')) {
    const product = label(route.slice('/v1/price/'.length).replace(/[/]/g, '_'));
    if (product) send('price_run', { product });
    return;
  }
  if (route === '/v1/calibrate-vol-surface') {
    const method =
      body && typeof body === 'object' ? label((body as Record<string, unknown>).method) : null;
    send('vol_calibrate', { method: method ?? 'unknown' });
  }
}

/** Test hook: forget the active id (does not remove an injected script). */
export function __resetAnalyticsForTests(): void {
  activeId = null;
  document.getElementById(SCRIPT_ID)?.remove();
  const w = win();
  delete w.gtag;
  delete w.dataLayer;
}
