// The kind of a loaded option-quote sheet and its label. Every table and
// chart that shows quotes (or numbers fitted on them) carries this label;
// licensed sheets keep the licensed chip wherever they go.
import type { SheetSelection } from './equityVolApi';
import type { OptionSheetKind } from '../../../../lib/api/optionSheets';
import type { SheetKind, SheetResponse } from './types';

export const SHEET_KIND_LABEL: Record<SheetKind, string> = {
  licensed: 'licensed',
  synthetic: 'synthetic (Quantra)',
  published: 'published data',
  pasted: 'pasted',
  uploaded: 'uploaded',
  edited: 'edited',
};

/** The workbench label of a saved sheet's kind (`licensed_copy` keeps the licensed label). */
export function entitySheetKind(kind: OptionSheetKind | string | undefined): SheetKind {
  switch (kind) {
    case 'synthetic':
    case 'published':
    case 'uploaded':
    case 'pasted':
    case 'edited':
      return kind;
    case 'licensed_copy':
      return 'licensed';
    default:
      return 'pasted';
  }
}

/** The kind of a sheet from how it was loaded (the response's `licensed` wins). */
export function sheetKindOf(selection: SheetSelection | null | undefined, data: SheetResponse | null | undefined): SheetKind {
  if (data?.licensed || selection?.kind === 'table') return 'licensed';
  if (selection?.kind === 'entity') return selection.sheetKind;
  if (selection?.kind === 'edited') return selection.origin;
  return 'pasted';
}
