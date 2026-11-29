// The saved option sheets (Market Data → Option sheets) as the Quotes step's
// source: a visible, searchable list (name, kind, underlying, as-of, lines),
// "Load" on each row; the `?sheet=` / just-saved sheet is highlighted. Sheets
// are managed (created, renamed, deleted) on their own page.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import OptionSheetKindBadge from '../../../../components/ui/OptionSheetKindBadge';
import { formStyles } from '../../../../components/ui/formStyles';
import type { OptionSheetSummary } from '../../../../lib/api/optionSheets';

export function filterSheets(sheets: OptionSheetSummary[], search: string): OptionSheetSummary[] {
  const q = search.trim().toLowerCase();
  if (!q) return sheets;
  return sheets.filter((s) =>
    [s.name, s.kind, s.underlying_id, s.as_of_date, s.provenance?.source ?? ''].some((v) => String(v).toLowerCase().includes(q)),
  );
}

const TH = 'px-2 py-1.5 text-left font-medium';

export default function SheetEntityPicker({
  sheets,
  highlightId,
  onLoad,
  loadingId,
  loadedId,
}: {
  sheets: OptionSheetSummary[];
  /** The `?sheet=` or just-saved sheet. */
  highlightId: string;
  onLoad: (sheet: OptionSheetSummary) => void;
  /** Id of the sheet being loaded. */
  loadingId: string | null;
  /** Id of the saved sheet currently loaded in the workbench. */
  loadedId: string | null;
}) {
  const [search, setSearch] = useState('');
  const shown = useMemo(() => {
    const list = filterSheets(sheets, search);
    // Keep the highlighted sheet in the list while searching.
    const hl = sheets.find((s) => s.id === highlightId);
    return hl && !list.includes(hl) ? [hl, ...list] : list;
  }, [sheets, search, highlightId]);

  if (sheets.length === 0) {
    return (
      <div className="text-xs text-fg-secondary" data-testid="eq-sheets-empty">
        No saved option sheets.{' '}
        <Link className="text-accent hover:underline" to="/market-data/option-sheets">
          Create one in Market Data → Option sheets
        </Link>{' '}
        or paste a sheet here and save it.
      </div>
    );
  }
  return (
    <div className="space-y-2" data-testid="eq-sheet-picker">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[260px]">
          <label className={formStyles.label}>Search</label>
          <input
            className={formStyles.input}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="name, kind, underlying, date"
            data-testid="eq-sheet-search"
          />
        </div>
        <span className="text-[11px] text-fg-muted pb-2" data-testid="eq-sheet-count">{shown.length} of {sheets.length} sheets</span>
        <Link className="text-[11px] text-accent hover:underline pb-2 ml-auto" to="/market-data/option-sheets">Manage option sheets</Link>
      </div>
      <div className="max-h-64 overflow-y-auto border border-line rounded-lg">
        <table className="w-full text-xs tabular-nums" data-testid="eq-sheet-list">
          <thead className="bg-surface text-fg-secondary sticky top-0">
            <tr>
              <th className={TH}>Name</th>
              <th className={TH}>Kind</th>
              <th className={TH}>Underlying</th>
              <th className={TH}>As of</th>
              <th className={`${TH} text-right`}>Lines</th>
              <th className={TH} />
            </tr>
          </thead>
          <tbody>
            {shown.map((s) => {
              const highlighted = s.id === highlightId;
              const loaded = s.id === loadedId;
              return (
                <tr
                  key={s.id}
                  className={`border-t border-line-subtle ${highlighted ? 'outline outline-1 outline-[#b89352] bg-surface-sunken' : ''}`}
                  aria-current={highlighted ? 'true' : undefined}
                  data-testid={`eq-sheet-row-${s.id}`}
                  data-highlighted={highlighted ? 'true' : undefined}
                >
                  <td className="px-2 py-1.5 text-fg font-medium">{s.name}</td>
                  <td className="px-2 py-1.5"><OptionSheetKindBadge kind={s.kind} /></td>
                  <td className="px-2 py-1.5 font-mono text-fg-secondary">{s.underlying_id}</td>
                  <td className="px-2 py-1.5 text-fg-secondary">{s.as_of_date}</td>
                  <td className="px-2 py-1.5 text-right text-fg-secondary">{s.lines.toLocaleString('en-US')}</td>
                  <td className="px-2 py-1 text-right whitespace-nowrap">
                    <button
                      type="button"
                      className={loaded ? formStyles.secondaryButton : formStyles.primaryButton}
                      onClick={() => onLoad(s)}
                      disabled={loadingId !== null}
                      data-testid={`eq-load-sheet-${s.id}`}
                    >
                      {loadingId === s.id ? 'Loading…' : loaded ? 'Reload' : 'Load'}
                    </button>
                  </td>
                </tr>
              );
            })}
            {shown.length === 0 && (
              <tr>
                <td colSpan={6} className="px-2 py-3 text-fg-muted">No sheet matches “{search}”.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
