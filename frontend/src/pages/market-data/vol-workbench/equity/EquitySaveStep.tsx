// Step 5 (equity): save each returned payload (one POST /v1/vol-surfaces per
// `save` entry, name and provenance as the engine call returned them). When
// the quotes are a saved option sheet, its id and name and the calibration's
// request id are added to the provenance, so "Validate" from the Vol
// surfaces list loads the same sheet.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { formStyles } from '../../../../components/ui/formStyles';
import type { ApiErrorEnvelope } from '../../../../lib/api/types';
import { refreshVolSurfaces } from '../../../../lib/storage/volSurfaces';
import { equityOptionPriceLink, saveSurface, type SheetSelection } from './equityVolApi';
import type { CalibrateResponse, SurfaceSaveBody } from './types';
import { ErrorBox, StepCard } from './ui';

export interface SessionSurfaceSave {
  /** `save[]` entry name → saved row id. */
  [name: string]: string;
}

/** The save body: the engine's entry, plus the saved sheet it was fitted on (when it is one). */
export function saveBody(entry: SurfaceSaveBody, name: string, sheet: SheetSelection | null | undefined, requestId: string | undefined): SurfaceSaveBody {
  const base = { ...entry, name };
  if (sheet?.kind !== 'entity') return base;
  return {
    ...base,
    payload: {
      ...entry.payload,
      provenance: {
        ...(entry.payload.provenance ?? {}),
        input_sheet_id: sheet.id,
        input_sheet_name: sheet.name,
        ...(requestId ? { engine_request_id: requestId } : {}),
      },
    },
  };
}

export default function EquitySaveStep({
  result,
  saved,
  onSaved,
  priceContext,
  sheet,
}: {
  result: CalibrateResponse | null;
  saved: SessionSurfaceSave;
  onSaved: (name: string, id: string) => void;
  priceContext: { asOf?: string; spot?: number; underlyingId?: string; discountCurveId?: string; dividendCurveId?: string | null };
  /** The sheet the calibration ran on (a saved sheet is recorded in the provenance). */
  sheet: SheetSelection | null;
}) {
  const [savingName, setSavingName] = useState<string | null>(null);
  // Names to save under (default: the returned name; editable, names are unique per user).
  const [names, setNames] = useState<Record<string, string>>({});
  const [error, setError] = useState<ApiErrorEnvelope | null>(null);

  const save = async (index: number) => {
    const entry = result?.save[index];
    if (!entry) return;
    setSavingName(entry.name);
    setError(null);
    const res = await saveSurface(saveBody(entry, (names[entry.name] ?? entry.name).trim() || entry.name, sheet, result?.request_id));
    setSavingName(null);
    if (!res.ok) {
      setError(res.envelope);
      return;
    }
    onSaved(entry.name, res.data.id);
    void refreshVolSurfaces();
  };

  return (
    <StepCard step={5} title="Save" subtitle="Save the calibrated payloads as surfaces (name editable), with where they come from: method, sheet, engine." testId="eq-save-step">
      {!result && <div className="text-xs text-fg-muted">Calibrate in step 2 first.</div>}
      <ErrorBox envelope={error} />
      {result && (
        <div className="space-y-2" data-testid="eq-save-list">
          {result.save.length === 0 && <div className="text-xs text-fg-muted">No equity payload returned.</div>}
          {sheet?.kind === 'entity'
            ? <div className="text-[11px] text-fg-muted" data-testid="eq-save-sheet">Fitted on the saved sheet “{sheet.name}”: recorded in the provenance (Validate from the Vol surfaces list loads it).</div>
            : <div className="text-[11px] text-fg-muted" data-testid="eq-save-sheet">The quotes are not a saved sheet: save them in step 1 to let Validate find them later.</div>}
          {result.save.map((entry, i) => {
            const id = saved[entry.name];
            const prov = entry.payload.provenance ?? {};
            return (
              <div key={entry.name} className="flex flex-wrap items-center gap-3 text-xs border border-line rounded-lg p-2">
                <input
                  className="text-xs border border-line-strong rounded px-2 py-1 w-80 font-medium"
                  value={names[entry.name] ?? entry.name}
                  onChange={(e) => setNames((n) => ({ ...n, [entry.name]: e.target.value }))}
                  disabled={!!id}
                  aria-label={`Name of the ${entry.kind} surface`}
                  data-testid={`eq-surface-name-${entry.kind}`}
                />
                <span className="text-fg-muted">{entry.kind}</span>
                <span className="text-fg-disabled">
                  {String(prov.method ?? '')} · as of {String(prov.as_of_date ?? '')} · spot {String(prov.spot ?? '')} · {quotesOrigin(Boolean(prov.licensed), sheet)} · engine {String(prov.engine_version ?? '')}
                </span>
                <button type="button" className={formStyles.secondaryButton} disabled={!!id || savingName !== null} onClick={() => void save(i)} data-testid={`eq-save-surface-${entry.kind}`}>
                  {id ? 'Saved' : savingName === entry.name ? 'Saving…' : 'Save surface'}
                </button>
                {id && (
                  <Link
                    className="underline text-info"
                    to={equityOptionPriceLink({ volSurfaceId: id, asOf: priceContext.asOf, spot: priceContext.spot, underlyingId: priceContext.underlyingId, discountCurveId: priceContext.discountCurveId, dividendCurveId: priceContext.dividendCurveId ?? undefined })}
                    data-testid={`eq-price-link-${entry.kind}`}
                  >
                    Price an option on it
                  </Link>
                )}
                {id && (
                  <Link className="underline text-info" to={`/vol-surfaces/${encodeURIComponent(id)}`} data-testid={`eq-open-in-list-${entry.kind}`}>
                    Open in Vol surfaces
                  </Link>
                )}
              </div>
            );
          })}
        </div>
      )}
    </StepCard>
  );
}

/** Where the calibrated quotes came from, for the Save card. */
export function quotesOrigin(licensed: boolean, sheet: { kind?: string; name?: string } | null | undefined): string {
  if (licensed) return 'from licensed quotes';
  if (sheet?.kind === 'entity') return sheet.name ? `from the saved sheet “${sheet.name}”` : 'from a saved sheet';
  return 'from pasted quotes';
}
