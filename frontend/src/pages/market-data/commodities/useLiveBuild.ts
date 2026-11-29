// The live build of a commodity curve: every valid edit sends the draft to
// `POST /v1/commodity-curves/build` after a pause (debounced), answers to
// older edits are dropped, and the last good build stays available (marked
// stale) while a refused build is shown. Nothing is stored by a build.
//
// When the engine says the quotes leave months open and no rule is set
// (`RuleRequired`), both rules are built as well so the page can overlay them
// before the user picks one.
import { useEffect, useRef, useState } from 'react';
import type { OrchestratorResult } from '../../../lib/api/types';
import {
  buildCommodityCurve,
  readBuildRefusal,
  readQuoteResolutionFailure,
  type BuildRefusal,
  type MissingLinkedQuote,
  type BuildRule,
  type CommodityCurveBody,
  type CommodityCurveBuildResponse,
} from '../../../lib/api/commodities';
import { ApiError } from '../../../lib/api/apiError';

export const BUILD_DEBOUNCE_MS = 500;

export interface RuleOption<R = CommodityCurveBuildResponse> {
  rule: BuildRule;
  result?: R;
  refusal?: BuildRefusal;
  error?: ApiError;
}

export interface LiveBuildState<R = CommodityCurveBuildResponse> {
  /** A request is waiting or in flight. */
  building: boolean;
  /** The latest good build (kept while later edits are refused). */
  result: R | null;
  /** True when `result` is not the build of the current draft. */
  stale: boolean;
  /** The current draft was refused by the engine. */
  refusal: BuildRefusal | null;
  /** Any other failure (network, validation of the request). */
  error: ApiError | null;
  /** `commodity_quote_resolution_failed`: the linked rows without a value (also in `error`). */
  missing: MissingLinkedQuote[] | null;
  /** `RuleRequired`: both rules built for the overlay. */
  ruleOptions: RuleOption<R>[] | null;
  /** Milliseconds of the last answer. */
  durationMs?: number;
  /** Request id of the last answer. */
  requestId?: string;
  /** Build the same draft again (re-reads the linked market data). */
  refresh: () => void;
}

/** Send one build: a body → the API result (the curve build by default; the spot build passes its own). */
export type BuildRunner<B, R> = (body: B, signal: AbortSignal) => Promise<OrchestratorResult<R>>;

/**
 * The curve build of a draft. A stored curve's id goes WITH the edited body:
 * the body is built and the id names it, so a base chain that comes back to
 * this curve reaches the edited body (`BasisCycle`, not `BaseNotContract`).
 */
export const curveRunner = (id?: string | null): BuildRunner<CommodityCurveBody, CommodityCurveBuildResponse> => (body, signal) =>
  buildCommodityCurve({ commodity_curve: body, ...(id ? { commodity_curve_id: id } : {}), include_details: true }, { signal });

async function buildOnce<B, R>(
  run: BuildRunner<B, R>,
  body: B,
  signal: AbortSignal,
): Promise<{ result?: R; refusal?: BuildRefusal; error?: ApiError; missing?: MissingLinkedQuote[]; durationMs: number; requestId?: string }> {
  const res = await run(body, signal);
  if (res.ok) return { result: res.data, durationMs: res.duration_ms, requestId: res.requestId };
  const refusal = readBuildRefusal(res.envelope);
  if (refusal) return { refusal, durationMs: res.duration_ms, requestId: res.requestId };
  const missing = readQuoteResolutionFailure(res.envelope) ?? undefined;
  return { error: new ApiError(res.envelope, res.httpStatus), missing, durationMs: res.duration_ms, requestId: res.requestId };
}

/**
 * Build `body` whenever its content changes (`key` = its stable JSON). `null`
 * body = not buildable yet (nothing is sent; the last result stays, stale).
 */
export function useLiveBuild(body: CommodityCurveBody | null, key: string, id?: string | null, delayMs = BUILD_DEBOUNCE_MS): LiveBuildState {
  return useLiveBuildWith(body, id ? `${id}|${key}` : key, curveRunner(id), delayMs);
}

/** The live build of any buildable body (`run` sends it; `{...body, rule}` is the body with a rule). */
export function useLiveBuildWith<B extends { rule?: unknown }, R>(body: B | null, key: string, run: BuildRunner<B, R>, delayMs = BUILD_DEBOUNCE_MS): LiveBuildState<R> {
  const [state, setState] = useState<Omit<LiveBuildState<R>, 'refresh'>>({ building: false, result: null, stale: false, refusal: null, error: null, missing: null, ruleOptions: null });
  const [nonce, setNonce] = useState(0);
  const seq = useRef(0);
  const bodyRef = useRef(body);
  bodyRef.current = body;
  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    const current = bodyRef.current;
    const mine = ++seq.current;
    if (!current) {
      setState(s => ({ ...s, building: false, stale: s.result !== null }));
      return;
    }
    setState(s => ({ ...s, building: true }));
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const send = runRef.current;
        const first = await buildOnce(send, current, controller.signal);
        if (mine !== seq.current) return;
        let ruleOptions: RuleOption<R>[] | null = null;
        if (first.refusal?.reason === 'RuleRequired') {
          ruleOptions = await Promise.all(
            (['Flat', 'Smooth'] as const).map(async rule => {
              const r = await buildOnce(send, { ...current, rule }, controller.signal);
              return { rule, result: r.result, refusal: r.refusal, error: r.error };
            }),
          );
          if (mine !== seq.current) return;
        }
        setState(s => ({
          building: false,
          result: first.result ?? s.result,
          stale: !first.result && (s.result !== null),
          refusal: first.refusal ?? null,
          error: first.error ?? null,
          missing: first.missing ?? null,
          ruleOptions,
          durationMs: first.durationMs,
          requestId: first.requestId,
        }));
      } catch (err) {
        if (mine !== seq.current || controller.signal.aborted) return;
        setState(s => ({ ...s, building: false, stale: s.result !== null, error: err instanceof ApiError ? err : new ApiError({ error: String(err), code: 'client_error' }) }));
      }
    }, delayMs);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // `key` is the stable JSON of `body`: rebuild only when the content changes (or on refresh).
  }, [key, delayMs, nonce]);

  return { ...state, refresh: () => setNonce(n => n + 1) };
}

/** The panel header: building, built, refused or failed (the last good curve stays below, dimmed). */
export function buildStateLine(build: Pick<LiveBuildState<unknown>, 'building' | 'refusal' | 'error' | 'missing' | 'durationMs' | 'result'>, blocked: boolean): { state: string; text: string; tone: string } {
  if (build.building) return { state: 'building', text: 'Building…', tone: 'text-fg-muted' };
  if (blocked) return { state: 'blocked', text: build.result ? 'Not built (last good curve shown)' : 'Not built', tone: 'text-fg-muted' };
  const ms = build.durationMs !== undefined ? ` (${build.durationMs.toFixed(0)} ms)` : '';
  if (build.refusal) return { state: 'refused', text: `Refused by the engine${ms}`, tone: 'text-error' };
  if (build.missing) return { state: 'failed', text: `Not built: market data missing${ms}`, tone: 'text-error' };
  if (build.error) return { state: 'failed', text: `Build failed${ms}`, tone: 'text-error' };
  if (build.durationMs !== undefined) return { state: 'built', text: `Built in ${build.durationMs.toFixed(0)} ms`, tone: 'text-fg-muted' };
  return { state: 'idle', text: '', tone: 'text-fg-muted' };
}
