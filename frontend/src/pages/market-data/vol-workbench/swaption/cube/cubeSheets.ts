/**
 * Swaption cubes as saved option sheets (`/v1/option-sheets`, kind
 * `swaption_cube`): list, load (`GET /{id}/sheet` → `{kind, as_of_date,
 * cube, option_sheet}`), save (`POST` with `cube`).
 */
import { createOptionSheet, getOptionSheetBody, listAllOptionSheets, type OptionSheetSummary } from '../../../../../lib/api/optionSheets';
import type { ApiErrorEnvelope } from '../../../../../lib/api/types';
import type { OrchestratorResult } from '../../../../../lib/api/types';
import { cubeSheetBody, type SwaptionCube } from './cube';

export const CUBE_KIND = 'swaption_cube' as const;

export interface CubeSheetRef {
  id: string;
  name: string;
  version?: number;
}

export function listCubeSheets(): Promise<OrchestratorResult<OptionSheetSummary[]>> {
  return listAllOptionSheets({ kind: CUBE_KIND });
}

export type CubeLoad = { ok: true; cube: SwaptionCube; sheet: CubeSheetRef } | { ok: false; envelope: ApiErrorEnvelope };

export async function loadCubeSheet(id: string): Promise<CubeLoad> {
  const res = await getOptionSheetBody(id);
  if (!res.ok) return { ok: false, envelope: res.envelope };
  const body = res.data as unknown as { kind?: string; cube?: SwaptionCube; option_sheet?: OptionSheetSummary };
  if (body.kind !== CUBE_KIND || !body.cube) {
    return { ok: false, envelope: { code: 'not_a_swaption_cube', error: `Option sheet ${id} is an equity option sheet, not a swaption cube: open it in the Equity area.` } };
  }
  const meta = body.option_sheet;
  return { ok: true, cube: body.cube, sheet: { id, name: meta?.name ?? id, version: meta?.version } };
}

export type CubeSave = { ok: true; sheet: CubeSheetRef } | { ok: false; envelope: ApiErrorEnvelope };

export async function saveCubeSheet(cube: SwaptionCube, name: string, currency: string, origin: string): Promise<CubeSave> {
  const res = await createOptionSheet(cubeSheetBody(cube, name, currency, `swaption cube ${origin} in the Vol workbench`) as never);
  if (!res.ok) return { ok: false, envelope: res.envelope };
  return { ok: true, sheet: { id: res.data.id, name: res.data.name, version: res.data.version } };
}
