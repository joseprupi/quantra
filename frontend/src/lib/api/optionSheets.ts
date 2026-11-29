/**
 * Option sheets: a market-data entity (`/v1/option-sheets`, `app.option_sheets`).
 *
 * A saved option-quote sheet the Vol Workbench loads. Owner-scoped, soft
 * delete, versioned like every `app.*` entity. The list route returns a
 * summary WITHOUT the sheet; `GET /{id}/sheet` returns the parse-shaped body
 * (`{as_of_date, spot, sheet, source, licensed}`, what `POST /v1/option-quotes/
 * sheet/parse` returns) the workbench loads.
 *
 * Types derive from the generated client (`_generated/orchestrator.d.ts`);
 * the summary narrows `kind` / `provenance` / `filter`, which the backend
 * declares as plain objects on the summary but validates on writes.
 *
 * A sheet references its curves like every other object: `discount_curve_id`
 * / `dividend_curve_id` (saved `app.curves` ids, optional). The generator
 * prices on a saved discounting curve (`discount_curve_id`, required) and a
 * flat dividend yield.
 */
import type { components } from './_generated/orchestrator';
import { orchestratorDelete, orchestratorGet, orchestratorPatch, orchestratorPost } from './orchestrator';
import type { OrchestratorResult } from './types';

type Schemas = components['schemas'];

export const OPTION_SHEETS_PATH = '/v1/option-sheets';

export type OptionSheetKind = 'synthetic' | 'published' | 'uploaded' | 'pasted' | 'edited' | 'licensed_copy' | 'swaption_cube';

export const OPTION_SHEET_KINDS: readonly OptionSheetKind[] = ['synthetic', 'published', 'uploaded', 'pasted', 'edited', 'licensed_copy', 'swaption_cube'];

/** A swaption quote cube saved as an option sheet (the swaption area's input; never an equity sheet). */
export const SWAPTION_CUBE_KIND: OptionSheetKind = 'swaption_cube';
export const isSwaptionCube = (s: { kind?: string } | null | undefined) => s?.kind === SWAPTION_CUBE_KIND;

export type OptionSheetProvenance = Schemas['Provenance'];

/** Prefill for the workbench quote filter. */
export type OptionSheetFilter = Schemas['SheetFilter'];

type Narrowed = 'kind' | 'provenance' | 'filter';

/** The summary; `discount_curve_id` / `dividend_curve_id` are saved `app.curves` ids (null = none). */
export type OptionSheetSummary = Omit<Schemas['OptionSheetSummary'], Narrowed> & {
  kind: OptionSheetKind;
  provenance: OptionSheetProvenance;
  filter: OptionSheetFilter | null;
};

export interface OptionQuoteLineLike {
  expiry: string;
  strike: number;
  call_bid?: number;
  call_ask?: number;
  put_bid?: number;
  put_ask?: number;
  [key: string]: unknown;
}

/** `GET /{id}` (the full row): the summary plus the stored `{as_of_date, spot, sheet}`. */
export type OptionSheetFull = OptionSheetSummary & Pick<Schemas['OptionSheetDetail'], 'sheet'>;

/** `GET /{id}/sheet`: the parse-shaped body the workbench loads. */
export interface OptionSheetBody {
  as_of_date: string;
  spot: { id: string; kind?: string; value: number; quote_type?: string };
  sheet: { id?: string; underlying_id: string; option_style?: string; quotes: OptionQuoteLineLike[] };
  source?: Record<string, unknown>;
  licensed?: boolean;
  /** The entity summary (name, kind, curve ids, filter, version). */
  option_sheet?: OptionSheetSummary;
}

export interface OptionSheetListPage {
  items: OptionSheetSummary[];
  page?: Schemas['PageMeta'];
}

export interface OptionSheetListQuery {
  kind?: OptionSheetKind | '';
  underlying?: string;
  sort?: string;
  limit?: number;
  offset?: number;
}

type CreateDefaults = 'kind' | 'snapshot' | 'currency' | 'sheet_json' | 'from_parse';

/** `POST /v1/option-sheets`: one of `csv` / `sheet_json` / `from_parse` (defaulted fields optional). */
export type OptionSheetCreateBody = Omit<Schemas['OptionSheetCreate'], CreateDefaults> &
  Partial<Pick<Schemas['OptionSheetCreate'], 'snapshot' | 'currency'>> & {
    kind?: OptionSheetKind;
    /** Engine JSON: a bare OptionQuoteSheet or `{as_of_date, spot, sheet}`. */
    sheet_json?: object | null;
    /** A `POST /v1/option-quotes/sheet/parse` response body. */
    from_parse?: object | null;
  };

export type OptionSheetPatchBody = Schemas['OptionSheetUpdate'];

export type GeneratorProfile = Schemas['OptionSheetGenerate']['profile'];
export type GeneratorRegime = Schemas['OptionSheetGenerate']['regime'];

/**
 * `POST /v1/option-sheets/generate`: prices on the saved discounting curve
 * `discount_curve_id` (the sheet is dated at its reference date) with a flat
 * `dividend_yield` (absent: the profile's default). `currency` is the sheet's
 * (default USD on the server): send the curve's, else a non-USD curve is
 * refused as `currency_mismatch`.
 */
export type GenerateBody = Omit<Schemas['OptionSheetGenerate'], 'defects' | 'currency'> &
  Partial<Pick<Schemas['OptionSheetGenerate'], 'defects' | 'currency'>>;

/**
 * The generator's default flat dividend yield per profile (the backend's
 * `sheets/generator.py` PROFILES; the form prefills it, the backend applies
 * the same default when the field is absent).
 */
export const GENERATOR_DEFAULT_DIVIDEND_YIELD: Record<GeneratorProfile, number> = {
  index_a: 0.013,
  index_b: 0.007,
  index_c: 0.015,
};

/** 503 code when the service has no QuantLib (the generator's dependency). */
export const GENERATOR_UNAVAILABLE = 'option_sheets_generator_unavailable';

// --- calls --------------------------------------------------------------------

export function listQueryString(q: OptionSheetListQuery = {}): string {
  const p = new URLSearchParams();
  if (q.kind) p.set('kind', q.kind);
  if (q.underlying) p.set('underlying', q.underlying);
  if (q.sort) p.set('sort', q.sort);
  if (q.limit !== undefined) p.set('limit', String(q.limit));
  if (q.offset !== undefined) p.set('offset', String(q.offset));
  const s = p.toString();
  return s ? `?${s}` : '';
}

/** List page, tolerant of a bare array. */
function asPage(data: unknown): OptionSheetListPage {
  if (Array.isArray(data)) return { items: data as OptionSheetSummary[] };
  const d = data as OptionSheetListPage | null;
  return { items: d?.items ?? [], page: d?.page };
}

export async function listOptionSheets(q: OptionSheetListQuery = {}): Promise<OrchestratorResult<OptionSheetListPage>> {
  const res = await orchestratorGet<unknown>(`${OPTION_SHEETS_PATH}${listQueryString(q)}`);
  return res.ok ? { ...res, data: asPage(res.data) } : res;
}

/** Every saved sheet (all pages; summaries only). */
export async function listAllOptionSheets(q: Omit<OptionSheetListQuery, 'limit' | 'offset'> = {}): Promise<OrchestratorResult<OptionSheetSummary[]>> {
  const out: OptionSheetSummary[] = [];
  let offset = 0;
  let duration = 0;
  for (let guard = 0; guard < 50; guard += 1) {
    const res = await listOptionSheets({ ...q, limit: 200, offset });
    if (!res.ok) return res;
    duration += res.duration_ms;
    out.push(...res.data.items);
    if (!res.data.page?.has_more || res.data.items.length === 0) break;
    offset += res.data.items.length;
  }
  return { ok: true, data: out, duration_ms: duration };
}

export function getOptionSheet(id: string): Promise<OrchestratorResult<OptionSheetFull>> {
  return orchestratorGet<OptionSheetFull>(`${OPTION_SHEETS_PATH}/${encodeURIComponent(id)}`);
}

export function getOptionSheetBody(id: string): Promise<OrchestratorResult<OptionSheetBody>> {
  return orchestratorGet<OptionSheetBody>(`${OPTION_SHEETS_PATH}/${encodeURIComponent(id)}/sheet`);
}

export function createOptionSheet(body: OptionSheetCreateBody, changeReason?: string): Promise<OrchestratorResult<OptionSheetSummary>> {
  return orchestratorPost<OptionSheetSummary>(OPTION_SHEETS_PATH, body, { changeReason });
}

export function generateOptionSheet(body: GenerateBody): Promise<OrchestratorResult<OptionSheetSummary>> {
  return orchestratorPost<OptionSheetSummary>(`${OPTION_SHEETS_PATH}/generate`, body);
}

export function patchOptionSheet(id: string, body: OptionSheetPatchBody, changeReason?: string): Promise<OrchestratorResult<OptionSheetSummary>> {
  return orchestratorPatch<OptionSheetSummary>(`${OPTION_SHEETS_PATH}/${encodeURIComponent(id)}`, body, { changeReason });
}

export function deleteOptionSheet(id: string): Promise<OrchestratorResult<void>> {
  return orchestratorDelete(`${OPTION_SHEETS_PATH}/${encodeURIComponent(id)}`);
}

/** Restore a soft-deleted sheet (409 `name_conflict` when a live sheet took its name). */
export function restoreOptionSheet(id: string): Promise<OrchestratorResult<OptionSheetSummary>> {
  return orchestratorPost<OptionSheetSummary>(`${OPTION_SHEETS_PATH}/${encodeURIComponent(id)}:restore`, {});
}

/** The export file: `GET /{id}/export`, else the full row when the route is absent. */
export async function exportOptionSheet(id: string): Promise<OrchestratorResult<unknown>> {
  const res = await orchestratorGet<unknown>(`${OPTION_SHEETS_PATH}/${encodeURIComponent(id)}/export`);
  if (res.ok || (res.httpStatus !== 404 && res.httpStatus !== 405)) return res;
  return getOptionSheet(id);
}

// --- helpers ------------------------------------------------------------------

/** The quote lines of a stored sheet (parse-shaped body or bare OptionQuoteSheet). */
export function sheetQuotes(stored: unknown): OptionQuoteLineLike[] {
  const s = stored as { quotes?: unknown; sheet?: { quotes?: unknown } } | null | undefined;
  if (s && Array.isArray(s.quotes)) return s.quotes as OptionQuoteLineLike[];
  if (s && s.sheet && Array.isArray(s.sheet.quotes)) return s.sheet.quotes as OptionQuoteLineLike[];
  return [];
}

/** Lines per expiry, sorted by expiry. */
export function linesPerExpiry(quotes: OptionQuoteLineLike[]): Array<{ expiry: string; lines: number }> {
  const m = new Map<string, number>();
  for (const q of quotes) m.set(q.expiry, (m.get(q.expiry) ?? 0) + 1);
  return Array.from(m.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([expiry, lines]) => ({ expiry, lines }));
}

/** A citation that carries a URL: the URL (trailing punctuation dropped). */
export function citationUrl(citation: string | null | undefined): string | null {
  if (!citation) return null;
  return citation.match(/https?:\/\/\S+/)?.[0]?.replace(/[).,;]+$/, '') ?? null;
}

/** Download a JSON value as a file in the browser. */
export function downloadJson(filename: string, value: unknown): void {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** A file name from a sheet name. */
export function sheetFileName(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return `${slug || 'option_sheet'}.json`;
}
