# The trade page (portal)

Every product editor in the portal (IR swaps, swaptions, inflation swaps,
CDS, equity options, fixed-rate and floating-rate bonds, FX forwards,
commodity swaps) is the same page. The frame is in
`frontend/src/components/products/frame/` (plus the title bar in
`components/entity/EditorFrame.tsx`); a product page only supplies its trade
sections, its market pickers and the mapping of its result.

```
┌ Title bar ─────────────────────────────────────────────────────────────┐
│ ← Back to <list>   <name>  [New|Saved hh:mm|Edited since save] [Priced] │
│                    name · reason for change · Save · Save as… · ⋯      │
├ inputs (8 of 12 columns) ─────────────────┬ results (4, sticky) ───────┤
│ Pricing context                           │ Pricing results            │
│   As-Of [Follow workspace date] · snapshot│   NPV + currency + sign    │
│   pre-flight date check                   │   KPI grid (fair rate,     │
│   every market reference (dated pickers)  │   greeks, leg values …)    │
│ Trade sections (terms, schedule, legs …)  │   product details          │
│ Price bar                                 │                            │
├ detail (12 columns) ──────────────────────┴────────────────────────────┤
│ Cash flows (Leg tabs) · charts · curves built                          │
├────────────────────────────────────────────────────────────────────────┤
│ History | Valuations (tabs, saved trades)                              │
└────────────────────────────────────────────────────────────────────────┘
```

## Pieces

| Piece | File | What it does |
|---|---|---|
| Title bar | `entity/EditorFrame.tsx` (`trade` prop) | Status chip New / Saved hh:mm / Edited since save, "Priced hh:mm" chip, name, reason for change, Save, Save as…, ⋯ menu in a fixed order: Duplicate, Rename…, Download JSON, Copy request id, View trace, History, Valuations, Discard changes, Delete…. Leave guard, conflict reload, loading and not-found states. |
| Shells | `products/ProductEditorShell.tsx`, `entity/EntityEditorShell.tsx` | Map `useProductEditor` (trades saved as form + priced row) or `useEntityEditor` (one stored row per trade: commodity swaps, FX forwards) onto the title bar. Duplicate opens `<list>/new?from=<id>`: the saved trade's form as a new, unsaved trade. |
| Layout | `frame/layout.tsx` | `TradeLayout` (12-column grid, 16 px gutters: inputs, results, detail), `TradeSection` (the card of every section), `FieldGrid` (fields on a 16 px grid, 1/2/3–4 columns), `Field`, `FullRow`, `SubHeading`, `CheckField`, `OptionSelect`, `ReadOnlyValue`, `FieldNote`. |
| As-Of | `frame/useTradeAsOf.ts` | "Follow workspace date" (default on): the field mirrors the header date and is locked; the pre-flight's "Set As-Of to …" moves the workspace date. Off: the trade keeps its own date. A market snapshot locks the As-Of to its date either way. |
| Pricing context | `frame/PricingContextCard.tsx` | As-Of, market snapshot, the pre-flight date check, then every market reference the price reads: curves (`CurveSetSelector`), vol surface, credit curve, models, FX spot, commodity curve / spot price. Nothing market-related lives in the trade sections. |
| Dated pickers | `frame/DatedSelect.tsx`, `products/CurveSetSelector.tsx` | Entries dated on or before the As-Of first; later ones last, greyed, with the reason (still selectable: the pre-flight offers to move the As-Of). `exactDate` for entities that price only on their own date. |
| Shared trade fields | `frame/ScheduleFields.tsx` | `ScheduleFields` (start, tenor, maturity, frequency, calendar, date adjustment, maturity adjustment, date generation / stub), `PaymentFields` (lag, adjustment, calendar), `NotionalField` (currency in the label), `DayCountField`. |
| Price bar | `frame/PriceBar.tsx` | One Price button, disabled with the reason while an input is missing or the pre-flight holds; the unsaved-edits note; last run time and duration, request id, Copy, View trace, Request JSON. |
| Run state | `frame/usePriceRun.ts` | `start()` / `finish(...)` / `fail(...)`: loading, result, error, timing, request id, priced-at, request body. |
| Results | `products/ProductResult.tsx` | NPV with currency and the sign convention line, the KPI grid, product details; loading, error card (with the engine's message) and empty states. |
| History / Valuations | `entity/EditorFrame.tsx`, `products/HistoryPanel.tsx`, `products/ValuationsPanel.tsx` | Two tabs below a saved trade. History: the audit trail (versions, diff, restore). Valuations (`GET /v1/{product}/{id}/valuations`, loaded when the tab opens): the NPV on every date the trade was priced by reference (Price on the page, book runs) as a chart (runs filled, Price on the page hollow) and a table (change vs the previous date, source linked to the run, snapshot, status, version, measures, Investigate), date / source filters, "Last price of each day", Compare two rows, CSV. Refreshes after each Price. |
| Flows | `frame/FlowsCard.tsx` | Cash flows / observations with Leg tabs and CSV download (`CashFlowsTable`), or a product table (`renderTable`, e.g. commodity flows that expand to pricing days). |

## Rules

- Labels: sentence case, units in brackets ("Fixed rate (%)", "Spread (bp)",
  "Notional (EUR)"); the same field has the same label on every product.
- Keyboard: tab order follows the layout; there is no `<form>`, so Enter in a
  field never submits.
- Colours only from the theme tokens (`--error`, `--warn`, `--ok-*`,
  `fg-*`, `surface-*`); no ad-hoc margins: cards and grids carry the spacing.
- The frame changes nothing in what is priced: a page builds its request
  exactly as before. When migrating a page, record the price request of a
  saved trade (by reference and inline) before and after and compare them.

## Adding a product page

1. Form state and the request builders (by reference and inline).
2. `useProductEditor` + `ProductEditorShell` (form + priced row) or
   `useEntityEditor` + `EntityEditorShell` with `trade` (one stored row).
3. `useTradeAsOf()`, `usePriceRun()`, `usePricingPreflight({ entities })`.
4. Render `TradeLayout`: `PricingContextCard` (market pickers as children),
   `TradeSection`s with `FieldGrid` and the shared fields, `PriceBar`;
   `ProductResult` in `results`; `FlowsCard` and charts in `detail`.
