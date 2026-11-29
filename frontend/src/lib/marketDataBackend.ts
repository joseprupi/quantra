import { getMarketDataUrl } from './runtimeConfig';

// Keys older versions kept in browser storage (they could disable or
// redirect market-data reads with no setting in the UI).
const LEGACY_MD_ENABLED_KEY = 'quantra_md_backend_enabled';
const LEGACY_MD_URL_KEY = 'quantra_md_backend_url';


export interface MdBackendSettings {
  enabled: boolean;
  baseUrl: string;
}

interface MdResolvedItemResponse {
  canonical_id: string;
  requested_as_of: string;
  found: boolean;
  is_exact: boolean;
  resolved_as_of?: string | null;
  value?: number | null;
  source?: string | null;
  vendor_id?: string | null;
}

interface MdResolvedBatchResponse {
  items: MdResolvedItemResponse[];
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  const noSlash = trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
  // Prevent mixed-content failures when app runs on HTTPS.
  if (noSlash.startsWith('http://')) {
    const host = noSlash.slice('http://'.length).split('/')[0].toLowerCase();
    const isLocal =
      host.startsWith('localhost') ||
      host.startsWith('127.0.0.1') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host);
    if (!isLocal) return `https://${noSlash.slice('http://'.length)}`;
  }
  return noSlash;
}

async function fetchJson<T>(baseUrl: string, path: string): Promise<T> {
  const response = await fetch(`${normalizeBaseUrl(baseUrl)}${path}`);
  if (!response.ok) {
    throw new Error(`Market data backend request failed (${response.status}) for ${path}`);
  }
  return (await response.json()) as T;
}

async function postJson<T>(baseUrl: string, path: string, payload: unknown): Promise<T> {
  const response = await fetch(`${normalizeBaseUrl(baseUrl)}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(`Market data backend request failed (${response.status}) for ${path}`);
  }
  return (await response.json()) as T;
}

/**
 * Where the market-data read service is: the runtime config (`/_md` on a
 * self-hosted install), else the build-time setting. Nothing is read from or
 * written to browser storage; keys left by older versions are removed.
 */
export function getMdBackendSettings(): MdBackendSettings {
  try {
    localStorage.removeItem(LEGACY_MD_ENABLED_KEY);
    localStorage.removeItem(LEGACY_MD_URL_KEY);
  } catch {
    /* storage unavailable */
  }
  return { enabled: true, baseUrl: normalizeBaseUrl(getMarketDataUrl()) };
}


// ============================================================================
// Read-only market-data catalog viewer API
// The Quote Book page is a read-only frontend of the MD server catalog
// (md.canonical_ids + md.quote_points). These helpers never write to
// localStorage — they are pure display reads against the MD read service.
// ============================================================================

export interface MdCatalogSeries {
  canonical_id: string;
  asset_class?: string | null;
  family?: string | null;
  instrument?: string | null;
  currency?: string | null;
  tenor?: string | null;
  field?: string | null;
  frequency?: string | null;
  units?: string | null;
  description?: string | null;
}

export interface MdSeriesPoint {
  canonical_id: string;
  as_of: string;
  value: number;
  source?: string | null;
  vendor_id?: string | null;
}

export interface MdResolvedValue {
  canonical_id: string;
  found: boolean;
  is_exact: boolean;
  resolved_as_of: string | null;
  value: number | null;
  source?: string | null;
}

export async function listCatalogSeries(baseUrl: string, limit: number = 5000): Promise<MdCatalogSeries[]> {
  return fetchJson<MdCatalogSeries[]>(baseUrl, `/catalog/series?limit=${limit}`);
}

/** Historical points for one series over [start, end] (GET /series/{canonical_id}). */
export async function getSeriesPoints(
  baseUrl: string,
  canonicalId: string,
  startDate: string,
  endDate: string,
  maxPoints: number = 400
): Promise<MdSeriesPoint[]> {
  return fetchJson<MdSeriesPoint[]>(
    baseUrl,
    `/series/${encodeURIComponent(canonicalId)}?start=${encodeURIComponent(`${startDate}T00:00:00Z`)}&end=${encodeURIComponent(
      `${endDate}T23:59:59Z`
    )}&limit=50000&max_points=${maxPoints}`
  );
}

/** Batch value resolution for the catalog table at a display date (POST /quotes/resolved). */
export async function resolveCatalogValuesAt(
  baseUrl: string,
  canonicalIds: string[],
  asOfDate: string
): Promise<MdResolvedValue[]> {
  if (canonicalIds.length === 0) return [];
  const resolved = await postJson<MdResolvedBatchResponse>(baseUrl, '/quotes/resolved', {
    canonical_ids: canonicalIds,
    as_of: `${asOfDate}T00:00:00Z`,
  });
  return resolved.items.map((item) => ({
    canonical_id: item.canonical_id,
    found: item.found,
    is_exact: item.is_exact,
    resolved_as_of: item.resolved_as_of ?? null,
    value: item.value ?? null,
    source: item.source ?? null,
  }));
}
