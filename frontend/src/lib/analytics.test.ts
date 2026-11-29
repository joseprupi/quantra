import { afterEach, describe, expect, it } from 'vitest';
import {
  __resetAnalyticsForTests,
  initAnalytics,
  isAnalyticsActive,
  trackOrchestratorPost,
  trackPageView,
} from './analytics';
import { getGaMeasurementId } from './runtimeConfig';

type Cfg = { gaMeasurementId?: string | null };
type W = { __QUANTRA_CONFIG__?: Cfg; dataLayer?: unknown[]; gtag?: unknown };

function setConfig(cfg: Cfg | undefined): void {
  const g = globalThis as unknown as W;
  if (cfg === undefined) delete g.__QUANTRA_CONFIG__;
  else g.__QUANTRA_CONFIG__ = cfg;
}

function gaScripts(): HTMLScriptElement[] {
  return Array.from(document.querySelectorAll('script')).filter((s) =>
    s.src.includes('googletagmanager.com'),
  );
}

/** dataLayer entries as plain arrays (gtag pushes `arguments` objects). */
function calls(): unknown[][] {
  return ((window as unknown as W).dataLayer ?? []).map((a) => Array.from(a as ArrayLike<unknown>));
}

function events(name: string): Record<string, unknown>[] {
  return calls()
    .filter((c) => c[0] === 'event' && c[1] === name)
    .map((c) => c[2] as Record<string, unknown>);
}

describe('analytics (GA4)', () => {
  afterEach(() => {
    __resetAnalyticsForTests();
    setConfig(undefined);
  });

  it.each([
    ['absent config', undefined],
    ['no key', {}],
    ['empty id', { gaMeasurementId: '' }],
    ['null id', { gaMeasurementId: null }],
    ['malformed id', { gaMeasurementId: 'UA-123"><script>' }],
  ])('%s => no script, no dataLayer, events are no-ops', (_label, cfg) => {
    setConfig(cfg as Cfg | undefined);
    expect(getGaMeasurementId()).toBeNull();
    expect(initAnalytics()).toBe(false);
    trackPageView('/products/ir-swap');
    trackOrchestratorPost('/v1/price/swap/ir', { trade: { notional: 1e6 } });
    expect(isAnalyticsActive()).toBe(false);
    expect(gaScripts()).toHaveLength(0);
    expect((window as unknown as W).dataLayer).toBeUndefined();
    expect((window as unknown as W).gtag).toBeUndefined();
  });

  it('set => injects gtag.js once, configures anonymize_ip, sends page_view with the path only', () => {
    setConfig({ gaMeasurementId: 'G-TEST000000' });
    expect(initAnalytics()).toBe(true);
    expect(initAnalytics()).toBe(true); // idempotent
    const scripts = gaScripts();
    expect(scripts).toHaveLength(1);
    expect(scripts[0].src).toBe('https://www.googletagmanager.com/gtag/js?id=G-TEST000000');
    expect(scripts[0].async).toBe(true);

    const config = calls().filter((c) => c[0] === 'config');
    expect(config).toHaveLength(1);
    expect(config[0][1]).toBe('G-TEST000000');
    expect(config[0][2]).toMatchObject({ anonymize_ip: true, send_page_view: false });
    expect(JSON.stringify(config[0][2])).not.toMatch(/user_id/);

    trackPageView('/investigate?request_id=abc123#x');
    const pv = events('page_view');
    expect(pv).toHaveLength(1);
    expect(pv[0].page_path).toBe('/investigate');
    expect(String(pv[0].page_location)).not.toMatch(/abc123|\?|#/);
  });

  it('coarse events carry names only, never payload values', () => {
    setConfig({ gaMeasurementId: 'G-TEST000000' });
    initAnalytics();
    trackOrchestratorPost('/v1/price/swap/ir', { trade: { notional: 12345678, fixed_rate: 0.0321 } });
    trackOrchestratorPost('/v1/calibrate-vol-surface', { method: 'Ssvi', quotes: [{ bid: 1.23 }] });
    trackOrchestratorPost('/v1/calibrate-vol-surface', { method: 'free text 0.25' });
    trackOrchestratorPost('/v1/curves', { name: 'x' });
    expect(events('price_run')).toEqual([{ product: 'swap_ir' }]);
    expect(events('vol_calibrate')).toEqual([{ method: 'Ssvi' }, { method: 'unknown' }]);
    const all = JSON.stringify(calls());
    expect(all).not.toMatch(/12345678|0\.0321|1\.23|0\.25/);
  });
});
