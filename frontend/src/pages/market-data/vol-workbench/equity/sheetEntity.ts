// Saved option sheets (`/v1/option-sheets`) as workbench sheets: the
// parse-shaped body from `GET /{id}/sheet` plus the summary's kind, curve
// references and filter, as an `entity` selection.
import {
  getOptionSheet,
  getOptionSheetBody,
  type OptionSheetSummary,
} from '../../../../lib/api/optionSheets';
import type { ApiErrorEnvelope } from '../../../../lib/api/types';
import type { SheetSelection } from './equityVolApi';
import { entitySheetKind } from './sheetKind';
import type { QuoteFilter, SheetResponse } from './types';

/** The workbench's sheet response from a saved sheet's body (source / licence filled from the summary). */
export function entitySheetResponse(summary: OptionSheetSummary, body: Partial<SheetResponse> & Pick<SheetResponse, 'as_of_date' | 'spot' | 'sheet'>): SheetResponse {
  const licensed = body.licensed ?? summary.kind === 'licensed_copy';
  const source = {
    source: summary.provenance?.source,
    license: summary.provenance?.license,
    spot_from: summary.spot_from ?? undefined,
    lines: summary.lines,
    ...(body.source ?? {}),
    licensed,
  };
  return { as_of_date: body.as_of_date, spot: body.spot, sheet: body.sheet, source, licensed };
}

export function entitySelection(summary: OptionSheetSummary, data: SheetResponse): Extract<SheetSelection, { kind: 'entity' }> {
  return {
    kind: 'entity',
    id: summary.id,
    name: summary.name,
    sheetKind: entitySheetKind(summary.kind),
    parsed: data,
    discountCurveId: summary.discount_curve_id ?? null,
    dividendCurveId: summary.dividend_curve_id ?? null,
    filter: (summary.filter as QuoteFilter | null | undefined) ?? null,
  };
}

export type EntityLoad =
  | { ok: true; selection: Extract<SheetSelection, { kind: 'entity' }>; data: SheetResponse }
  | { ok: false; envelope: ApiErrorEnvelope };

/**
 * Load a saved sheet by id. `GET /{id}/sheet` carries the summary as
 * `option_sheet`, so one call suffices; a given summary wins (list rows).
 */
export async function loadSheetEntity(id: string, summary?: OptionSheetSummary): Promise<EntityLoad> {
  const res = await getOptionSheetBody(id);
  if (!res.ok) return { ok: false, envelope: res.envelope };
  if ((res.data as unknown as { kind?: string }).kind === 'swaption_cube') {
    return { ok: false, envelope: { code: 'not_an_equity_sheet', error: `Option sheet ${id} is a swaption quote cube: open it in the Swaption area of the Vol workbench.` } };
  }
  let meta = summary ?? res.data.option_sheet;
  if (!meta) {
    // Older backends without `option_sheet` on the body: read the summary from the full row.
    const full = await getOptionSheet(id);
    if (!full.ok) return { ok: false, envelope: full.envelope };
    const { sheet: _sheet, ...rest } = full.data;
    meta = rest;
  }
  const data = entitySheetResponse(meta, res.data as unknown as SheetResponse);
  return { ok: true, selection: entitySelection(meta, data), data };
}
