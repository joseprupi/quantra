// Small shared pieces of the equity-vol panels: step card, licence chip,
// verdict badge, run controls with elapsed time + cancel, error box, and a
// windowed table (large validation responses: only the visible rows render).
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import PricingTraceLink from '../../../../components/products/PricingTraceLink';
import type { ApiErrorEnvelope } from '../../../../lib/api/types';
import { verdictTone } from './mapping';
import { SHEET_KIND_LABEL } from './sheetKind';
import type { SheetKind } from './types';

export function StepCard({
  step,
  title,
  subtitle,
  requestId,
  children,
  testId,
}: {
  /** The pipeline step ("1".."5", "2a" for a sub-step). */
  step: number | string;
  title: string;
  subtitle?: string;
  requestId?: string;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <section className="bg-surface-raised border border-line rounded-xl p-4 space-y-3" data-testid={testId}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-fg">
            <span className="inline-flex items-center justify-center min-w-5 h-5 px-1 mr-2 rounded-full bg-accent text-accent-fg text-[11px]">{step}</span>
            {title}
          </h2>
          {subtitle && <p className="text-xs text-fg-muted mt-1">{subtitle}</p>}
        </div>
        {requestId && (
          <div className="flex items-center gap-2" data-testid={testId ? `${testId}-request-id` : undefined}>
            <span className="text-[10px] text-fg-disabled">request</span>
            <PricingTraceLink requestId={requestId} />
          </div>
        )}
      </div>
      {children}
    </section>
  );
}

export function LicenceChip({
  licensed,
  source,
  license,
  kind,
  edited,
}: {
  licensed: boolean;
  source?: string | null;
  license?: string | null;
  /** Saved sheets: 'synthetic' / 'published' are labelled so; absent: from `licensed`. */
  kind?: SheetKind;
  /** The quotes were edited in the Sheet lab. */
  edited?: boolean;
}) {
  const suffix = edited ? ' · edited in the lab' : '';
  if (!licensed && (kind === 'synthetic' || kind === 'published')) {
    return (
      <span
        className={`text-[11px] px-2 py-0.5 rounded-full border ${kind === 'synthetic' ? 'bg-info-tint border-info-line text-info' : 'bg-info-tint border-info-line text-info'}`}
        title={license ?? undefined}
        data-testid="licence-chip"
        data-kind={kind}
      >
        {SHEET_KIND_LABEL[kind]}{source ? ` · ${source}` : ''}{license && license !== SHEET_KIND_LABEL[kind] ? ` · ${license}` : ''}{suffix}
      </span>
    );
  }
  if (!licensed) {
    return (
      <span className="text-[11px] px-2 py-0.5 rounded-full bg-surface-sunken border border-line text-fg-secondary" data-testid="licence-chip">
        {source || 'pasted'} sheet · not licensed data{suffix}
      </span>
    );
  }
  return (
    <span
      className="text-[11px] px-2 py-0.5 rounded-full bg-warn-tint border border-warn-line text-warn font-medium"
      title="Licensed vendor quotes: internal use only, not for redistribution. Kept in this browser session only."
      data-testid="licence-chip"
    >
      licensed · {source || 'vendor'}{license ? ` · ${license}` : ''} · internal use only{suffix}
    </span>
  );
}

const TONE: Record<string, string> = {
  pass: 'bg-ok-tint border-ok-line text-ok',
  warn: 'bg-warn-tint border-warn-line text-warn',
  fail: 'bg-error-tint border-error-line text-error',
  unknown: 'bg-surface-sunken border-line text-fg-secondary',
};

export function VerdictBadge({ verdict, testId }: { verdict?: string; testId?: string }) {
  const tone = verdictTone(verdict);
  if (!verdict) return null;
  return (
    <div className={`text-xs px-2 py-1.5 rounded border ${TONE[tone]}`} data-testid={testId} data-verdict={tone}>
      {verdict}
    </div>
  );
}

export function Flag({ ok, label }: { ok: boolean | undefined; label: string }) {
  const tone = ok === undefined ? 'unknown' : ok ? 'pass' : 'fail';
  return (
    <span className={`text-[11px] px-2 py-0.5 rounded border ${TONE[tone]}`} data-flag={tone}>
      {label}: {ok === undefined ? 'not reported' : ok ? 'pass' : 'fail'}
    </span>
  );
}

export function describeEnvelope(env: ApiErrorEnvelope): string {
  if (env.code === 'aborted') return 'Cancelled.';
  if (env.code === 'option_quotes_unavailable') {
    return 'No licensed quotes on this deployment; paste a sheet instead.';
  }
  const paths = (env.details ?? [])
    .map((d) => (typeof d.path === 'string' ? d.path : typeof d.field === 'string' ? d.field : ''))
    .filter(Boolean);
  return paths.length > 0 ? `${env.error} (at ${paths.join(', ')})` : env.error;
}

export function ErrorBox({ envelope, message }: { envelope?: ApiErrorEnvelope | null; message?: string | null }) {
  if (!envelope && !message) return null;
  return (
    <div className="p-2 text-xs bg-error-tint border border-error-line rounded text-error whitespace-pre-wrap" role="alert">
      {envelope ? (
        <>
          <span className="font-mono text-[10px] mr-2">{envelope.code}</span>
          {describeEnvelope(envelope)}
          {envelope.request_id && <div className="mt-1"><PricingTraceLink requestId={envelope.request_id} /></div>}
        </>
      ) : message}
    </div>
  );
}

/** A long call with elapsed time and cancel (AbortController). */
export function useLongCall() {
  const [running, setRunning] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const ctrl = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => () => {
    ctrl.current?.abort();
    if (timer.current) clearInterval(timer.current);
  }, []);

  const run = useCallback(async <R,>(fn: (signal: AbortSignal) => Promise<R>): Promise<R> => {
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    const started = Date.now();
    setElapsedMs(0);
    setRunning(true);
    if (timer.current) clearInterval(timer.current);
    timer.current = setInterval(() => setElapsedMs(Date.now() - started), 250);
    try {
      return await fn(c.signal);
    } finally {
      if (timer.current) clearInterval(timer.current);
      timer.current = null;
      setElapsedMs(Date.now() - started);
      if (ctrl.current === c) setRunning(false);
    }
  }, []);

  const cancel = useCallback(() => ctrl.current?.abort(), []);
  return { running, elapsedMs, run, cancel };
}

export function RunButton({
  label,
  running,
  elapsedMs,
  onRun,
  onCancel,
  disabled,
  testId,
}: {
  label: string;
  running: boolean;
  elapsedMs: number;
  onRun: () => void;
  onCancel: () => void;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        className="px-4 py-2 text-sm font-medium text-accent-fg bg-accent rounded-lg hover:bg-accent-hover disabled:opacity-40"
        onClick={onRun}
        disabled={disabled || running}
        data-testid={testId}
      >
        {running ? 'Running…' : label}
      </button>
      {running && (
        <>
          <span className="text-xs text-fg-secondary tabular-nums" role="status">{(elapsedMs / 1000).toFixed(1)} s</span>
          <button type="button" className="text-xs px-2 py-1 border border-line-strong rounded bg-surface-raised hover:bg-surface-sunken" onClick={onCancel}>
            Cancel
          </button>
        </>
      )}
      {!running && elapsedMs > 0 && <span className="text-[11px] text-fg-disabled tabular-nums">last run {(elapsedMs / 1000).toFixed(1)} s</span>}
    </div>
  );
}

export interface Column<T> {
  key: string;
  label: string;
  render: (row: T) => ReactNode;
  className?: string;
}

/** Windowed table: fixed row height, renders only the rows in view. */
export function VirtualTable<T>({
  rows,
  columns,
  height = 320,
  rowHeight = 26,
  rowClassName,
  testId,
}: {
  rows: T[];
  columns: Column<T>[];
  height?: number;
  rowHeight?: number;
  rowClassName?: (row: T) => string;
  testId?: string;
}) {
  const [scrollTop, setScrollTop] = useState(0);
  const visible = Math.ceil(height / rowHeight) + 6;
  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - 3);
  const end = Math.min(rows.length, start + visible);
  const slice = rows.slice(start, end);
  return (
    <div className="border border-line rounded-lg text-xs" data-testid={testId} data-rows={rows.length}>
      <div className="flex bg-surface border-b border-line font-medium text-fg-secondary">
        {columns.map((c) => (
          <div key={c.key} className={`px-2 py-1.5 flex-1 min-w-0 truncate ${c.className ?? ''}`}>{c.label}</div>
        ))}
      </div>
      <div style={{ height: Math.min(height, Math.max(rowHeight, rows.length * rowHeight)), overflowY: 'auto' }} onScroll={(e) => setScrollTop((e.target as HTMLDivElement).scrollTop)}>
        <div style={{ height: rows.length * rowHeight, position: 'relative' }}>
          {slice.map((row, i) => (
            <div
              key={start + i}
              className={`flex border-b border-line-subtle ${rowClassName ? rowClassName(row) : ''}`}
              style={{ position: 'absolute', top: (start + i) * rowHeight, height: rowHeight, left: 0, right: 0 }}
              data-row
            >
              {columns.map((c) => (
                <div key={c.key} className={`px-2 py-1 flex-1 min-w-0 truncate tabular-nums ${c.className ?? ''}`}>{c.render(row)}</div>
              ))}
            </div>
          ))}
        </div>
      </div>
      {rows.length === 0 && <div className="px-2 py-2 text-fg-disabled">No rows.</div>}
    </div>
  );
}

export const fmt = (v: number | undefined | null, digits = 4): string =>
  v === undefined || v === null || !Number.isFinite(v) ? '—' : v.toFixed(digits);
export const pct = (v: number | undefined | null, digits = 2): string =>
  v === undefined || v === null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(digits)}%`;
export const volPts = (v: number | undefined | null, digits = 2): string =>
  v === undefined || v === null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(digits)} pts`;

// --- form layout shared by the Forwards, Calibrate and Validate steps --------
//
// Every field = a label row of fixed height + the control; fields sit on a grid
// aligned to the top, so the controls of a row share one top whatever comes
// under them (a hint, a warning). Checkboxes go on their own row; the run
// buttons on a last row, aligned left.

/** 4 columns at desktop, 2 at medium, 1 at narrow; tops aligned. */
export const FIELD_GRID = 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-x-3 gap-y-3 items-start';
/** The label row: one line, fixed height (a long label is cut, the full text in the title). */
export const FIELD_LABEL = 'block h-5 leading-5 mb-1 text-xs text-fg-muted font-medium truncate';

export function Field({
  label,
  span = 1,
  children,
  testId,
}: {
  label: string;
  /** Columns taken at sm and above (1 or 2). */
  span?: 1 | 2;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <div className={`min-w-0 ${span === 2 ? 'sm:col-span-2' : ''}`} data-testid={testId}>
      <label className={FIELD_LABEL} title={label}>{label}</label>
      {children}
    </div>
  );
}

/** A row of checkboxes, vertically centred on one line (wraps at narrow widths). */
export function CheckRow({ children, testId }: { children: ReactNode; testId?: string }) {
  return <div className="flex flex-wrap items-center gap-x-6 gap-y-2 min-h-[2rem] text-xs text-fg-secondary" data-testid={testId}>{children}</div>;
}

/** The last row of a form: run buttons left, what the last run took beside them. */
export function ButtonRow({ children, testId }: { children: ReactNode; testId?: string }) {
  return <div className="flex flex-wrap items-center gap-3" data-testid={testId}>{children}</div>;
}

/**
 * Size of an element (ResizeObserver, rounded to whole pixels; null until
 * measured or where ResizeObserver does not exist, e.g. jsdom).
 */
export function useElementSize<T extends HTMLElement>(): [(el: T | null) => void, { width: number; height: number } | null] {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (!box) return;
      const next = { width: Math.round(box.width), height: Math.round(box.height) };
      setSize((prev) => (prev && prev.width === next.width && prev.height === next.height ? prev : next));
    });
    ro.observe(el);
    observer.current = ro;
  }, []);
  useEffect(() => () => observer.current?.disconnect(), []);
  return [ref, size];
}
