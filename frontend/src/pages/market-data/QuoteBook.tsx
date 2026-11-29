// Quote Book — ONE unified master-detail table.
//
// Everything about a quote lives in its row. A single table lists the
// authoritative `md.canonical_ids` catalog (from the orchestrator, the CRUD
// source of truth) enriched with each series' LATEST value + provenance read
// from the market-data read path (same-origin `/_md` proxy). Each row
// carries its own edit (PATCH) / delete (cascade-warned) controls, and clicks
// open IN PLACE to show that series' value history (+ sparkline) and an inline
// add-value form.
//
// Two write paths, one panel:
//   • series definition CRUD   → orchestrator `/v1/market-data/series`
//   • add a single quote value → orchestrator `/v1/market-data/import`
//     (a one-row manual batch; the server tags it `source=manual`) — the very
//     same endpoint the bulk Import screen uses.
// Value READS (latest + history) stay on the MD read path (invariant-#8
// "show me the quote" carve-out).
import { useState, useEffect, useCallback, Fragment } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import PageShell from '../../components/ui/PageShell';
import {
  getMdBackendSettings,
  resolveCatalogValuesAt,
  getSeriesPoints,
  type MdResolvedValue,
  type MdSeriesPoint,
} from '../../lib/marketDataBackend';
import {
  listSeries,
  createSeries,
  updateSeries,
  deleteSeries,
  deleteSeriesPoint,
  restoreSeries,
  importMarketDataJson,
  type MarketDataSeries,
  type MarketDataSeriesCreate,
  type MarketDataSeriesPatch,
} from '../../lib/api/orchestrator';
import type { ApiErrorEnvelope } from '../../lib/api/types';
import PanelPlaceholder from '../../components/ui/PanelPlaceholder';
import SourceChip from '../../components/market-data/SourceChip';
import NumberField from '../../components/ui/NumberField';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { isImported } from '../../lib/provenance';
import { fetchLoadedPublicFeeds } from '../../lib/latestRealDate';
import RecentlyDeleted, { type DeletedRow } from '../../components/entity/RecentlyDeleted';
import HistoryPanel from '../../components/products/HistoryPanel';
import { ApiError, unwrapResult } from '../../lib/api/apiError';

/** Deleted series, shaped for the Recently deleted list. */
async function loadDeletedSeries(): Promise<DeletedRow[]> {
  const list = unwrapResult(await listSeries(undefined, 'only'));
  return list.series.map((s) => ({
    id: s.canonical_id,
    name: s.description ? `${s.canonical_id} (${s.description})` : s.canonical_id,
    deleted_at: s.deleted_at ?? s.updated_at,
  }));
}

// Far-future sentinel: "latest value at or before this" == the genuine latest
// point, whatever its date. Used to batch-resolve every row's latest in one
// POST /quotes/resolved.
const LATEST_AS_OF = '2999-12-31';
const HISTORY_START = '1900-01-01';

// The optional structural/metadata fields, in form order. `canonical_id`,
// `asset_class` and `currency` are handled separately (required).
const OPTIONAL_FIELDS = [
  { key: 'family', label: 'Family', placeholder: 'IRS, SOFR, HICP…' },
  { key: 'instrument', label: 'Instrument', placeholder: 'derived from id if blank' },
  { key: 'tenor', label: 'Tenor', placeholder: '5Y, 3M…' },
  { key: 'field', label: 'Field', placeholder: 'RATE, VOL, YIELD…' },
  { key: 'frequency', label: 'Frequency', placeholder: 'daily (default)' },
  { key: 'units', label: 'Units', placeholder: 'decimal_rate (default)' },
  { key: 'description', label: 'Description', placeholder: 'free-form label' },
] as const;

type OptionalKey = (typeof OPTIONAL_FIELDS)[number]['key'];

interface FormState {
  canonical_id: string;
  asset_class: string;
  currency: string;
  family: string;
  instrument: string;
  tenor: string;
  field: string;
  frequency: string;
  units: string;
  description: string;
}

function emptyForm(): FormState {
  return {
    canonical_id: '', asset_class: '', currency: '', family: '', instrument: '',
    tenor: '', field: '', frequency: '', units: '', description: '',
  };
}

/**
 * A new-series form prefilled from the URL (`?new=<canonical_id>&asset_class=
 * &currency=&units=`): other pages link here to have a missing series created.
 * Only the known form keys are read; the user still reviews and creates it.
 */
export function prefillFromParams(params: URLSearchParams): FormState | null {
  const id = params.get('new');
  if (!id) return null;
  const form = emptyForm();
  form.canonical_id = id;
  for (const key of ['asset_class', 'currency', 'units', 'family', 'instrument', 'tenor', 'field', 'description'] as const) {
    const v = params.get(key);
    if (v) form[key] = v;
  }
  return form;
}

function formFromSeries(s: MarketDataSeries): FormState {
  return {
    canonical_id: s.canonical_id,
    asset_class: s.asset_class,
    currency: s.currency,
    family: s.family ?? '',
    instrument: s.instrument ?? '',
    tenor: s.tenor ?? '',
    field: s.field ?? '',
    frequency: s.frequency ?? '',
    units: s.units ?? '',
    description: s.description ?? '',
  };
}

function isRateLike(s: { units?: string | null; field?: string | null }): boolean {
  if (s.units === 'decimal_rate') return true;
  const field = (s.field || '').toUpperCase();
  return field.includes('RATE') || field.includes('YIELD');
}

function formatValue(s: { units?: string | null; field?: string | null }, value: number): string {
  if (isRateLike(s)) return `${(value * 100).toFixed(4)}%`;
  return value.toFixed(6);
}

// Human message keyed on the envelope `code` (never on prose).
function describeSeriesError(envelope: ApiErrorEnvelope): string {
  switch (envelope.code) {
    case 'name_conflict':
      return 'A series with that canonical ID already exists. Edit or delete the existing one instead.';
    case 'validation_error': {
      const lines = (envelope.details ?? [])
        .map(d => {
          const field = Array.isArray(d.loc) ? d.loc.filter(p => p !== 'body').join('.') : d.field;
          const msg = d.msg ?? d.reason ?? d.message;
          return field && msg ? `${String(field)}: ${String(msg)}` : msg ? String(msg) : '';
        })
        .filter(Boolean);
      return lines.length > 0 ? `Some values were not accepted: ${lines.join('; ')}` : envelope.error || 'Invalid canonical ID or a required field was left blank.';
    }
    case 'not_found':
      return 'That series no longer exists. It may have been deleted. Refresh the list.';
    case 'series_protected':
      return 'This series holds values from a public data feed: only its description can be edited, and it cannot be deleted.';
    default:
      return envelope.error || 'The request failed. Please try again.';
  }
}

export default function QuoteBook() {
  const md = getMdBackendSettings();
  const baseUrl = md.baseUrl;

  const [series, setSeries] = useState<MarketDataSeries[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [reachError, setReachError] = useState<string | null>(null);

  // Latest value + provenance per canonical_id, batch-resolved from the MD read
  // path. Absent id = "—" (unresolved / no value / read path unreachable).
  const [latestById, setLatestById] = useState<Map<string, MdResolvedValue>>(new Map());

  const [filterCurrency, setFilterCurrency] = useState('');
  const [filterAssetClass, setFilterAssetClass] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // Create / edit modal: null = closed.
  const [form, setForm] = useState<
    | { mode: 'create'; state: FormState }
    | { mode: 'edit'; original: MarketDataSeries; state: FormState }
    | null
  >(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Delete confirm.
  const [deleteTarget, setDeleteTarget] = useState<MarketDataSeries | null>(null);
  const [deleting, setDeleting] = useState(false);
  useEscapeKey(() => setDeleteTarget(null), !!deleteTarget && !deleting);
  useEscapeKey(() => setForm(null), !!form);
  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => {
    const prefill = prefillFromParams(searchParams);
    if (!prefill) return;
    setForm({ mode: 'create', state: prefill });
    // Consume the prefill so a reload or a later close does not reopen it.
    setSearchParams({}, { replace: true });
  }, [searchParams, setSearchParams]);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [notice, setNotice] = useState<string | null>(null);
  const [lastDeleted, setLastDeleted] = useState<string | null>(null);
  const [deletedTick, setDeletedTick] = useState(0);

  async function restoreDeleted(id: string) {
    const result = await restoreSeries(id);
    if (!result.ok) {
      setListError(describeSeriesError(result.envelope));
      return;
    }
    setLastDeleted(null);
    setNotice(`Restored series ${id}.`);
    setDeletedTick((t) => t + 1);
    await reload();
  }

  // Load the authoritative catalog (orchestrator)
  const reload = useCallback(async () => {
    setLoading(true);
    const result = await listSeries();
    if (result.ok) {
      setSeries([...result.data.series].sort((a, b) => a.canonical_id.localeCompare(b.canonical_id)));
      setListError(null);
    } else {
      setListError(describeSeriesError(result.envelope));
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Batch-resolve each row's LATEST value + source (MD read path)
  const refreshLatest = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return;
      try {
        const resolved = await resolveCatalogValuesAt(baseUrl, ids, LATEST_AS_OF);
        setLatestById((prev) => {
          const next = new Map(prev);
          for (const r of resolved) next.set(r.canonical_id, r);
          return next;
        });
        setReachError(null);
      } catch (err) {
        setReachError(err instanceof Error ? err.message : 'Failed to reach the market-data service');
      }
    },
    [baseUrl],
  );

  useEffect(() => {
    if (series.length === 0) return;
    void refreshLatest(series.map((s) => s.canonical_id));
  }, [series, refreshLatest]);

  // Series CRUD
  function openCreate() {
    setFormError(null);
    setForm({ mode: 'create', state: emptyForm() });
  }
  function openEdit(s: MarketDataSeries) {
    setFormError(null);
    setForm({ mode: 'edit', original: s, state: formFromSeries(s) });
  }
  function setField(key: keyof FormState, value: string) {
    setForm((prev) => (prev ? { ...prev, state: { ...prev.state, [key]: value } } : prev));
  }

  async function submitForm() {
    if (!form) return;
    const s = form.state;
    setFormError(null);
    if (!s.canonical_id.trim() || !s.asset_class.trim() || !s.currency.trim()) {
      setFormError('Canonical ID, asset class and currency are required.');
      return;
    }
    setSaving(true);
    try {
      if (form.mode === 'create') {
        const body: MarketDataSeriesCreate = {
          canonical_id: s.canonical_id.trim(),
          asset_class: s.asset_class.trim(),
          currency: s.currency.trim(),
        };
        for (const { key } of OPTIONAL_FIELDS) {
          const v = s[key as OptionalKey].trim();
          if (v) body[key as OptionalKey] = v;
        }
        const result = await createSeries(body);
        if (!result.ok) {
          setFormError(describeSeriesError(result.envelope));
          return;
        }
        setNotice(`Created series ${result.data.canonical_id}.`);
      } else {
        const orig = form.original;
        const patch: MarketDataSeriesPatch = {};
        if (s.asset_class.trim() !== orig.asset_class) patch.asset_class = s.asset_class.trim();
        if (s.currency.trim() !== orig.currency) patch.currency = s.currency.trim();
        for (const { key } of OPTIONAL_FIELDS) {
          const next = s[key as OptionalKey].trim();
          const before = (orig[key as OptionalKey] ?? '') as string;
          if (next !== before) patch[key as OptionalKey] = next;
        }
        if (Object.keys(patch).length === 0) {
          setForm(null);
          return;
        }
        const result = await updateSeries(orig.canonical_id, patch);
        if (!result.ok) {
          setFormError(describeSeriesError(result.envelope));
          return;
        }
        setNotice(`Updated series ${orig.canonical_id}.`);
      }
      setForm(null);
      await reload();
    } finally {
      setSaving(false);
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    setDeleteError(null);
    setDeleting(true);
    try {
      const result = await deleteSeries(deleteTarget.canonical_id);
      if (!result.ok) {
        setDeleteError(describeSeriesError(result.envelope));
        return;
      }
      const users = (result.data.referenced_by ?? []).map(r => r.name);
      const kept = result.data.kept_quote_points ?? 0;
      setNotice(
        `Deleted series ${result.data.canonical_id}${
          result.data.restorable === false
            ? ` and ${result.data.deleted_quote_points} quote value${result.data.deleted_quote_points === 1 ? '' : 's'}`
            : ` (its ${kept} value${kept === 1 ? ' is' : 's are'} kept; restore it below or under Recently deleted)`
        }.${users.length > 0 ? ` Still referred to by: ${users.join(', ')}; those references do not resolve while it is deleted.` : ''}`,
      );
      if (result.data.restorable !== false) setLastDeleted(result.data.canonical_id);
      if (expandedId === deleteTarget.canonical_id) setExpandedId(null);
      setDeleteTarget(null);
      await reload();
    } finally {
      setDeleting(false);
    }
  }

  // Derived
  const currencies = Array.from(new Set(series.map((s) => s.currency).filter(Boolean))).sort();
  const assetClasses = Array.from(new Set(series.map((s) => s.asset_class).filter(Boolean))).sort();
  const filtered = series.filter((s) => {
    if (filterCurrency && s.currency !== filterCurrency) return false;
    if (filterAssetClass && s.asset_class !== filterAssetClass) return false;
    return true;
  });

  return (
    <PageShell title="Quote Book">
        {/* Title row */}
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-2xl font-semibold text-fg">Quote Book</h1>
            <p className="text-fg-muted mt-1">
              Every quote series, its latest value and its history — browse, define, edit and add values in one place.
            </p>
          </div>
          <button
            onClick={openCreate}
            className="px-3 py-1.5 text-sm font-medium text-accent-fg bg-accent rounded-lg hover:bg-accent-hover whitespace-nowrap"
          >
            + New series
          </button>
        </div>

        {notice && (
          <div className="mb-4 px-4 py-2 rounded-lg bg-ok-tint border border-ok-line text-sm text-ok flex items-center justify-between">
            <span>
              {notice}
              {lastDeleted ? (
                <button type="button" onClick={() => void restoreDeleted(lastDeleted)} className="ml-3 font-medium underline" data-testid="series-restore">
                  Restore
                </button>
              ) : null}
            </span>
            <button onClick={() => { setNotice(null); setLastDeleted(null); }} className="text-ok hover:text-ok text-lg leading-none" aria-label="dismiss notice">×</button>
          </div>
        )}
        {listError && (
          <div className="mb-4 p-3 rounded-lg bg-error-tint border border-error-line text-sm text-error">{listError}</div>
        )}
        {reachError && (
          <div className="mb-4 p-3 rounded-lg bg-warn-tint border border-warn-line text-sm text-warn">
            Latest values unavailable — could not reach the market-data read service at {baseUrl}: {reachError}
          </div>
        )}

        {/* Controls bar */}
        <div className="bg-surface-raised border border-line rounded-xl p-4 mb-4">
          <div className="flex gap-3 items-center flex-wrap">
            <select value={filterCurrency} onChange={(e) => setFilterCurrency(e.target.value)}
              className="px-3 py-1.5 text-sm border border-line-strong rounded-lg">
              <option value="">All currencies</option>
              {currencies.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <select value={filterAssetClass} onChange={(e) => setFilterAssetClass(e.target.value)}
              className="px-3 py-1.5 text-sm border border-line-strong rounded-lg">
              <option value="">All asset classes</option>
              {assetClasses.map((a) => <option key={a} value={a}>{a}</option>)}
            </select>
            <span className="text-xs text-fg-disabled ml-auto">{filtered.length} series</span>
            <Link to="/market-data/import" className="text-xs font-medium text-accent hover:underline whitespace-nowrap">
              Bulk CSV import →
            </Link>
          </div>
          <div className="mt-3 pt-3 border-t border-line-subtle text-xs text-fg-disabled flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <span aria-hidden="true" className="text-ok">&#9679;</span>
              <span className="text-fg-secondary font-medium">Real public market data</span>
            </span>
            <LoadedFeeds />
            <span className="inline-flex items-center gap-1">
              <span className="px-1.5 py-0.5 rounded bg-surface-sunken text-fg-secondary">Imported</span>
              <span>= values you added via Import.</span>
            </span>
          </div>
        </div>

        {/* Unified table */}
        <div className="bg-surface-raised border border-line rounded-xl overflow-hidden">
          {loading ? (
            <div className="p-6 text-sm text-fg-muted">Loading catalog…</div>
          ) : filtered.length === 0 ? (
            <div className="p-6">
              <PanelPlaceholder
                icon="timeSeries"
                title="No series in the catalog"
                description="Use “+ New series” to define one, then add values to it."
              />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[820px]">
                <thead>
                  <tr className="bg-surface border-b border-line">
                    <th className="w-6 px-2 py-3"></th>
                    <th className="text-left px-3 py-3 text-xs font-semibold text-fg-muted uppercase tracking-wider">Canonical ID</th>
                    <th className="text-left px-3 py-3 text-xs font-semibold text-fg-muted uppercase tracking-wider">Class</th>
                    <th className="text-left px-3 py-3 text-xs font-semibold text-fg-muted uppercase tracking-wider">Ccy</th>
                    <th className="text-left px-3 py-3 text-xs font-semibold text-fg-muted uppercase tracking-wider">Tenor</th>
                    <th className="text-left px-3 py-3 text-xs font-semibold text-fg-muted uppercase tracking-wider">Field</th>
                    <th className="text-right px-3 py-3 text-xs font-semibold text-fg-muted uppercase tracking-wider">Latest</th>
                    <th className="text-left px-3 py-3 text-xs font-semibold text-fg-muted uppercase tracking-wider">Source</th>
                    <th className="text-right px-3 py-3 text-xs font-semibold text-fg-muted uppercase tracking-wider">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((s) => {
                    const isExpanded = expandedId === s.canonical_id;
                    const latest = latestById.get(s.canonical_id);
                    const hasValue = !!latest && latest.found && latest.value != null;
                    return (
                      <Fragment key={s.canonical_id}>
                        <tr
                          className={`border-b border-line-subtle cursor-pointer transition-colors ${isExpanded ? 'bg-surface-sunken' : 'hover:bg-surface'}`}
                          onClick={() => setExpandedId(isExpanded ? null : s.canonical_id)}
                        >
                          <td className="px-2 py-3 text-center text-fg-disabled select-none">{isExpanded ? '▾' : '▸'}</td>
                          <td className="px-3 py-3">
                            <code className="text-sm font-mono text-fg block max-w-[18rem] truncate" title={s.description || s.canonical_id}>
                              {s.canonical_id}
                            </code>
                          </td>
                          <td className="px-3 py-3 text-sm text-fg-secondary">{s.asset_class || '—'}</td>
                          <td className="px-3 py-3 text-sm text-fg-secondary">{s.currency || '—'}</td>
                          <td className="px-3 py-3 text-sm text-fg-secondary">{s.tenor || '—'}</td>
                          <td className="px-3 py-3 text-sm text-fg-secondary">{s.field || '—'}</td>
                          <td className="px-3 py-3 text-right">
                            {hasValue ? (
                              <span className={`font-mono text-sm ${isExpanded ? 'text-fg' : 'text-fg'}`}>{formatValue(s, latest!.value as number)}</span>
                            ) : (
                              <span className="text-xs text-fg-disabled">—</span>
                            )}
                          </td>
                          <td className="px-3 py-3">
                            {hasValue && latest!.source ? (
                              <SourceChip source={latest!.source} />
                            ) : (
                              <span className="text-xs text-fg-disabled">—</span>
                            )}
                          </td>
                          <td className="px-3 py-3 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                            {hasValue && latest!.source && !isImported(latest!.source) ? (
                              <span className="text-xs text-fg-disabled" title="Series loaded from a public feed are updated by the feed and cannot be changed here.">
                                from a feed
                              </span>
                            ) : (<>
                            <button
                              onClick={() => openEdit(s)}
                              aria-label={`edit ${s.canonical_id}`}
                              className="px-2 py-1 text-xs font-medium text-fg-secondary bg-surface-raised border border-line-strong rounded hover:bg-surface-sunken mr-2"
                            >
                              Edit
                            </button>
                            <button
                              onClick={() => { setDeleteError(null); setDeleteTarget(s); }}
                              aria-label={`delete ${s.canonical_id}`}
                              className="px-2 py-1 text-xs font-medium text-error bg-surface-raised border border-error-line rounded hover:bg-error-tint"
                            >
                              Delete
                            </button>
                            </>)}
                          </td>
                        </tr>
                        {isExpanded && (
                          <tr className="bg-surface-sunken border-b border-line">
                            <td colSpan={9} className="px-4 py-4">
                              <ExpandedSeries
                                series={s}
                                baseUrl={baseUrl}
                                onValueAdded={() => refreshLatest([s.canonical_id])}
                              />
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

      {/* Create / edit modal */}
      {form && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label={form.mode === 'create' ? 'New series' : 'Edit series'}>
          <div className="bg-surface-raised rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
            <div className="px-5 py-4 border-b border-line">
              <h3 className="text-base font-semibold text-fg">
                {form.mode === 'create' ? 'New series' : `Edit ${form.original.canonical_id}`}
              </h3>
            </div>
            <div className="px-5 py-4 space-y-3">
              <div>
                <label className="block text-xs font-medium text-fg-secondary mb-1">
                  Canonical ID <span className="text-error">*</span>
                </label>
                <input
                  aria-label="canonical_id"
                  value={form.state.canonical_id}
                  onChange={(e) => setField('canonical_id', e.target.value)}
                  disabled={form.mode === 'edit'}
                  placeholder="USD.MYDESK.7Y"
                  className="w-full px-3 py-1.5 text-sm font-mono border border-line-strong rounded-lg focus:outline-none focus:border-accent disabled:bg-surface-sunken disabled:text-fg-disabled"
                />
                {form.mode === 'edit' ? (
                  <p className="text-[10px] text-fg-disabled mt-0.5">The canonical ID cannot be changed.</p>
                ) : (
                  <p className="text-[10px] text-fg-disabled mt-0.5">
                    Three parts, CURRENCY.NAME.TENOR (e.g. USD.MYDESK.7Y), or the six-part form
                    ASSET.FAMILY.CURRENCY.INSTRUMENT.TENOR.FIELD. Letters, digits and _ between the dots.
                  </p>
                )}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-fg-secondary mb-1">
                    Asset class <span className="text-error">*</span>
                  </label>
                  <input
                    aria-label="asset_class"
                    value={form.state.asset_class}
                    onChange={(e) => setField('asset_class', e.target.value)}
                    placeholder="RATES, INFLATION, VOL…"
                    className="w-full px-3 py-1.5 text-sm border border-line-strong rounded-lg focus:outline-none focus:border-accent"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-fg-secondary mb-1">
                    Currency <span className="text-error">*</span>
                  </label>
                  <input
                    aria-label="currency"
                    value={form.state.currency}
                    onChange={(e) => setField('currency', e.target.value)}
                    placeholder="USD, EUR…"
                    className="w-full px-3 py-1.5 text-sm border border-line-strong rounded-lg focus:outline-none focus:border-accent"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                {OPTIONAL_FIELDS.map(({ key, label, placeholder }) => (
                  <div key={key} className={key === 'description' ? 'col-span-2' : ''}>
                    <label className="block text-xs font-medium text-fg-secondary mb-1">{label}</label>
                    <input
                      aria-label={key}
                      value={form.state[key]}
                      onChange={(e) => setField(key, e.target.value)}
                      placeholder={placeholder}
                      className="w-full px-3 py-1.5 text-sm border border-line-strong rounded-lg focus:outline-none focus:border-accent"
                    />
                  </div>
                ))}
              </div>
              {formError && (
                <div className="p-2 rounded-lg bg-error-tint border border-error-line text-sm text-error">{formError}</div>
              )}
            </div>
            <div className="px-5 py-3 border-t border-line flex items-center justify-end gap-2">
              <button
                onClick={() => setForm(null)}
                disabled={saving}
                className="px-3 py-1.5 text-sm font-medium text-fg-secondary bg-surface-raised border border-line-strong rounded-lg hover:bg-surface-sunken"
              >
                Cancel
              </button>
              <button
                onClick={submitForm}
                disabled={saving}
                className="px-4 py-1.5 text-sm font-medium text-accent-fg bg-accent rounded-lg hover:bg-accent-hover disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {saving ? 'Saving…' : form.mode === 'create' ? 'Create series' : 'Save changes'}
              </button>
            </div>
          </div>
        </div>
      )}

      <RecentlyDeleted
        entityPath="/v1/market-data/series"
        plural="series"
        refreshKey={`${deletedTick}:${series.length}`}
        loadRows={loadDeletedSeries}
        restore={async (row) => {
          const result = await restoreSeries(row.id);
          if (!result.ok) throw new ApiError(result.envelope, result.httpStatus);
        }}
        onRestored={() => {
          setLastDeleted(null);
          void reload();
        }}
      />

      {/* Delete confirm dialog */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="Delete series">
          <div className="bg-surface-raised rounded-xl shadow-xl w-full max-w-md">
            <div className="px-5 py-4 border-b border-line">
              <h3 className="text-base font-semibold text-fg">Delete series?</h3>
            </div>
            <div className="px-5 py-4 space-y-2">
              <p className="text-sm text-fg-secondary">
                Delete <code className="font-mono text-fg">{deleteTarget.canonical_id}</code>?
              </p>
              <p className="text-sm text-fg-secondary">
                The series is hidden and stops resolving in curves and trades that refer to it. Its values are kept and come back
                if you restore it (from the notice or under Recently deleted).
              </p>
              {deleteError && (
                <div className="p-2 rounded-lg bg-error-tint border border-error-line text-sm text-error">{deleteError}</div>
              )}
            </div>
            <div className="px-5 py-3 border-t border-line flex items-center justify-end gap-2">
              <button
                onClick={() => setDeleteTarget(null)}
                disabled={deleting}
                className="px-3 py-1.5 text-sm font-medium text-fg-secondary bg-surface-raised border border-line-strong rounded-lg hover:bg-surface-sunken"
              >
                Cancel
              </button>
              <button
                onClick={confirmDelete}
                disabled={deleting}
                aria-label="confirm delete"
                className="px-4 py-1.5 text-sm font-medium text-white bg-error-solid rounded-lg hover:brightness-110 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {deleting ? 'Deleting…' : 'Delete series'}
              </button>
            </div>
          </div>
        </div>
      )}
    </PageShell>
  );
}

// ============================================================================
// Expanded row — value history (+ sparkline) + inline add-value.
// Reads history from the MD read path; writes a single manual quote through the
// orchestrator import endpoint (server tags source=manual).
// ============================================================================
/** The public feeds that have data on this install (only those). */
function LoadedFeeds() {
  const [feeds, setFeeds] = useState<string[] | null>(null);
  useEffect(() => {
    let alive = true;
    void fetchLoadedPublicFeeds().then(f => {
      if (alive) setFeeds(f);
    });
    return () => {
      alive = false;
    };
  }, []);
  if (feeds === null) return null;
  return (
    <span data-testid="quote-book-loaded-feeds">
      {feeds.length > 0 ? `— ${feeds.join(', ')} (updated daily).` : '— none loaded yet.'}
    </span>
  );
}

function ExpandedSeries({
  series,
  baseUrl,
  onValueAdded,
}: {
  series: MarketDataSeries;
  baseUrl: string;
  onValueAdded: () => void;
}) {
  const [points, setPoints] = useState<MdSeriesPoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [addDate, setAddDate] = useState('');
  const [addValue, setAddValue] = useState<number | null>(null);
  const rateLike = isRateLike(series);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [addNotice, setAddNotice] = useState<string | null>(null);

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const history = await getSeriesPoints(baseUrl, series.canonical_id, HISTORY_START, LATEST_AS_OF, 400);
      setPoints([...history].sort((a, b) => a.as_of.localeCompare(b.as_of)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load value history');
    } finally {
      setLoading(false);
    }
  }, [baseUrl, series.canonical_id]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  async function submitValue() {
    setAddError(null);
    setAddNotice(null);
    const date = addDate.trim();
    if (!date || addValue === null) {
      setAddError('A date and a value are both required.');
      return;
    }
    const num = addValue;
    setAdding(true);
    try {
      const result = await importMarketDataJson([
        { canonical_id: series.canonical_id, as_of: date, value: num },
      ]);
      if (!result.ok) {
        setAddError(result.envelope.error || 'The add failed. Please try again.');
        return;
      }
      const report = result.data;
      if (report.imported === 0) {
        const reason = report.errors[0]?.reason;
        setAddError(reason ? `Rejected: ${reason}` : 'The value was not imported.');
        return;
      }
      setAddNotice(`Added value for ${date} (source ${report.source}).`);
      setAddValue(null);
      await loadHistory();
      onValueAdded();
    } finally {
      setAdding(false);
    }
  }

  const renderChart = () => {
    if (points.length < 2) return <div className="text-xs text-fg-disabled">Not enough points to chart</div>;
    const values = points.map((p) => p.value);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const range = max - min || 1;

    // Clean, technical 2D line chart. Fixed, UNDISTORTED coordinate space (no
    // preserveAspectRatio="none" — that non-uniform stretch is what fattened the
    // old stroke into a soft, variable-width "3D" line). No area fill, no
    // gradient, no shadow/blur: just a thin flat solid stroke over a faint axis.
    const W = 640;
    const H = 168;
    const padL = 6;
    const padR = 6;
    const padT = 8;
    const baseY = 132; // x-axis / baseline (bottom of plot area)
    const plotW = W - padL - padR;
    const plotH = baseY - padT;

    const xAt = (i: number) => padL + (i / (points.length - 1)) * plotW;
    const yAt = (v: number) => padT + (1 - (v - min) / range) * plotH;

    const line = points.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p.value).toFixed(1)}`).join(' ');

    // 3–4 evenly spaced date ticks (first, thirds, last), de-duplicated.
    const tickCount = Math.min(4, points.length);
    const tickIdx = Array.from(
      new Set(Array.from({ length: tickCount }, (_, k) => Math.round((k / (tickCount - 1)) * (points.length - 1)))),
    );

    // Dark amber tone (~11:1 on the yellow/cream panel rgb(247,244,237)).
    const ink = '#453510';

    return (
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img" aria-label="Value history line chart">
        {/* faint horizontal gridlines (top / mid / baseline) */}
        {[0, 0.5, 1].map((g) => (
          <line
            key={`grid-${g}`}
            x1={padL}
            y1={padT + g * plotH}
            x2={W - padR}
            y2={padT + g * plotH}
            stroke={ink}
            strokeOpacity={0.15}
            strokeWidth={1}
          />
        ))}
        {/* baseline / x-axis */}
        <line x1={padL} y1={baseY} x2={W - padR} y2={baseY} stroke={ink} strokeOpacity={0.55} strokeWidth={1} />
        {/* value line — thin, flat, solid; no fill/gradient/shadow */}
        <polyline fill="none" stroke={ink} strokeWidth={1.3} strokeLinejoin="round" strokeLinecap="round" points={line} />
        {/* x-axis date ticks + labels */}
        {tickIdx.map((idx, k) => {
          const isFirst = k === 0;
          const isLast = k === tickIdx.length - 1;
          const anchor = isFirst ? 'start' : isLast ? 'end' : 'middle';
          const tx = isFirst ? padL : isLast ? W - padR : xAt(idx);
          return (
            <g key={`tick-${idx}`}>
              <line x1={xAt(idx)} y1={baseY} x2={xAt(idx)} y2={baseY + 4} stroke={ink} strokeOpacity={0.7} strokeWidth={1} />
              <text
                x={tx}
                y={baseY + 19}
                fontSize={13}
                fontFamily="ui-monospace, 'JetBrains Mono', monospace"
                fill={ink}
                textAnchor={anchor}
              >
                {points[idx].as_of.slice(0, 10)}
              </text>
            </g>
          );
        })}
      </svg>
    );
  };

  const recent = [...points].reverse().slice(0, 12);

  // Values the user added (manual / CSV) can be removed one by one; feed
  // values are protected by the API.
  const [removingPoint, setRemovingPoint] = useState<string | null>(null);
  const removePoint = async (date: string) => {
    if (!window.confirm(`Delete the value of ${date} from ${series.canonical_id}?`)) return;
    setRemovingPoint(date);
    setAddError(null);
    setAddNotice(null);
    try {
      const result = await deleteSeriesPoint(series.canonical_id, date);
      if (!result.ok) {
        setAddError(describeSeriesError(result.envelope));
        return;
      }
      setAddNotice(`Deleted the value of ${date}.`);
      await loadHistory();
      onValueAdded();
    } finally {
      setRemovingPoint(null);
    }
  };

  return (
    <>
    <div className="grid lg:grid-cols-3 gap-4">
      {/* History + chart */}
      <div className="lg:col-span-2">
        <div className="text-xs font-medium text-fg-muted mb-2">
          Value history — {series.description || series.canonical_id}
        </div>
        {loading ? (
          <div className="text-xs text-fg-disabled">Loading history…</div>
        ) : error ? (
          <div className="text-xs text-error">{error}</div>
        ) : points.length === 0 ? (
          <div className="text-xs text-fg-disabled">No values yet. Add one on the right.</div>
        ) : (
          <>
            <div className="mb-2">{renderChart()}</div>
            <div className="overflow-x-auto max-h-56 overflow-y-auto border border-line rounded-lg">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-surface-sunken">
                  <tr>
                    <th className="text-left px-3 py-1.5 text-xs font-semibold text-fg-muted uppercase tracking-wider">As-of</th>
                    <th className="text-right px-3 py-1.5 text-xs font-semibold text-fg-muted uppercase tracking-wider">Value</th>
                    <th className="text-left px-3 py-1.5 text-xs font-semibold text-fg-muted uppercase tracking-wider">Source</th>
                    <th className="px-3 py-1.5"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {recent.map((p) => (
                    <tr key={p.as_of} className="border-t border-line-subtle">
                      <td className="px-3 py-1.5 font-mono text-xs text-fg-secondary">{p.as_of.slice(0, 10)}</td>
                      <td className="px-3 py-1.5 text-right font-mono text-xs text-fg">{formatValue(series, p.value)}</td>
                      <td className="px-3 py-1.5">
                        <SourceChip source={p.source} />
                      </td>
                      <td className="px-3 py-1.5 text-right">
                        {p.source && isImported(p.source) ? (
                          <button
                            type="button"
                            className="text-xs text-fg-muted underline hover:text-error disabled:opacity-50"
                            disabled={removingPoint !== null}
                            onClick={() => void removePoint(p.as_of.slice(0, 10))}
                            aria-label={`Delete the value of ${p.as_of.slice(0, 10)}`}
                            data-testid="series-point-delete"
                          >
                            {removingPoint === p.as_of.slice(0, 10) ? 'Deleting…' : 'Delete'}
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-1 text-[10px] text-fg-disabled">
              Showing {recent.length} of {points.length} points ({points[0].as_of.slice(0, 10)} → {points[points.length - 1].as_of.slice(0, 10)}).
            </div>
          </>
        )}
      </div>

      {/* Inline add-value */}
      <div className="bg-surface-raised border border-line rounded-lg p-3 h-fit">
        <div className="text-xs font-medium text-fg-secondary mb-2">Add a value</div>
        <div className="space-y-2">
          <div>
            <label className="block text-[10px] font-medium text-fg-muted mb-0.5">Date</label>
            <input
              type="date"
              aria-label="add value date"
              value={addDate}
              onChange={(e) => setAddDate(e.target.value)}
              className="w-full px-2 py-1 text-sm border border-line-strong rounded-lg focus:outline-none focus:border-accent"
            />
          </div>
          <div>
            <label className="block text-[10px] font-medium text-fg-muted mb-0.5">
              {rateLike ? 'Value (percent)' : `Value${series.units ? ` (${series.units})` : ''}`}
            </label>
            <NumberField
              aria-label="add value amount"
              value={addValue}
              unit={rateLike ? '%' : ''}
              onChange={setAddValue}
              placeholder={rateLike ? '3.75' : ''}
              warn={(v) => (rateLike && Math.abs(v) > 0.5 ? `${(v * 100).toFixed(2)} % is unusual for a rate: check the scale.` : null)}
              size="sm"
            />
            {rateLike && addValue !== null ? (
              <p className="mt-0.5 text-[10px] text-fg-muted" data-testid="add-value-stored">Stored as {addValue}</p>
            ) : null}
          </div>
          <button
            onClick={submitValue}
            disabled={adding}
            className="w-full px-3 py-1.5 text-sm font-medium text-accent-fg bg-accent rounded-lg hover:bg-accent-hover disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {adding ? 'Adding…' : '+ Add value'}
          </button>
          {addError && (
            <div className="p-2 rounded-lg bg-error-tint border border-error-line text-xs text-error">{addError}</div>
          )}
          {addNotice && (
            <div className="p-2 rounded-lg bg-ok-tint border border-ok-line text-xs text-ok">{addNotice}</div>
          )}
          <p className="text-[10px] text-fg-disabled">
            Added values are tagged <span className="font-medium">manual</span> (via the same import path as the bulk screen).
          </p>
        </div>
      </div>
    </div>
    <div className="mt-4" data-testid="series-history">
      <HistoryPanel
        entityPath="/v1/market-data/series"
        entityId={series.canonical_id}
        restoreKeys={['description', 'family', 'tenor', 'field', 'frequency', 'units']}
        onRestored={() => onValueAdded()}
      />
    </div>
    </>
  );
}
