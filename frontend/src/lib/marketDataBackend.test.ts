import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getMdBackendSettings } from './marketDataBackend';

// The market-data base URL comes from the runtime config (the self-hosted
// `/config.js`, default same-origin `/_md`) or the build; browser storage is
// never consulted, and keys older versions left there are removed.

type Cfg = { orchestratorUrl?: string; marketDataUrl?: string; };

function setConfig(cfg: Cfg | undefined): void {
  const g = globalThis as unknown as { __QUANTRA_CONFIG__?: Cfg };
  if (cfg === undefined) delete g.__QUANTRA_CONFIG__;
  else g.__QUANTRA_CONFIG__ = cfg;
}

describe('getMdBackendSettings', () => {
  beforeEach(() => {
    localStorage.clear();
    setConfig(undefined);
  });
  afterEach(() => {
    localStorage.clear();
    setConfig(undefined);
  });

  it('uses the runtime marketDataUrl and ignores a stale stored URL, removing it', () => {
    localStorage.setItem('quantra_md_backend_url', 'https://market.example.com');
    localStorage.setItem('quantra_md_backend_enabled', 'false');
    setConfig({ orchestratorUrl: '', marketDataUrl: '/_md' });
    const settings = getMdBackendSettings();
    expect(settings).toEqual({ enabled: true, baseUrl: '/_md' });
    expect(localStorage.getItem('quantra_md_backend_url')).toBeNull();
    expect(localStorage.getItem('quantra_md_backend_enabled')).toBeNull();
  });

  it('writes nothing to browser storage', () => {
    setConfig({ marketDataUrl: '/_md' });
    getMdBackendSettings();
    expect(localStorage.length).toBe(0);
  });
});
