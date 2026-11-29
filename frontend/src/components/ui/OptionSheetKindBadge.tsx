import type { OptionSheetKind } from '../../lib/api/optionSheets';

export const OPTION_SHEET_KIND_LABEL: Record<OptionSheetKind, string> = {
  synthetic: 'Synthetic',
  published: 'Published',
  uploaded: 'Uploaded',
  pasted: 'Pasted',
  edited: 'Edited',
  licensed_copy: 'Licensed copy',
  swaption_cube: 'Swaption cube',
};

const TONE: Record<OptionSheetKind, string> = {
  synthetic: 'bg-info-tint border-info-line text-info',
  published: 'bg-info-tint border-info-line text-info',
  uploaded: 'bg-surface-sunken border-line text-fg-secondary',
  pasted: 'bg-surface-sunken border-line text-fg-secondary',
  edited: 'bg-ok-tint border-ok-line text-ok',
  licensed_copy: 'bg-warn-tint border-warn-line text-warn',
  swaption_cube: 'bg-surface-sunken border-accent text-fg',
};

/** Not a saved-sheet kind: a read-only row of the licensed option-quote table. */
export const LICENSED_TABLE_KIND = 'licensed';
const EXTRA_LABEL: Record<string, string> = { [LICENSED_TABLE_KIND]: 'Licensed' };
const EXTRA_TONE: Record<string, string> = { [LICENSED_TABLE_KIND]: 'bg-warn-tint border-warn-line text-warn' };

/** The kind of a saved option sheet (or of a licensed-table row), as a small badge. */
export default function OptionSheetKindBadge({ kind }: { kind: OptionSheetKind | string }) {
  const k = kind as OptionSheetKind;
  return (
    <span
      className={`inline-block text-[11px] px-2 py-0.5 rounded border whitespace-nowrap ${TONE[k] ?? EXTRA_TONE[kind] ?? TONE.pasted}`}
      data-testid="sheet-kind-badge"
      data-kind={kind}
    >
      {OPTION_SHEET_KIND_LABEL[k] ?? EXTRA_LABEL[kind] ?? kind}
    </span>
  );
}
