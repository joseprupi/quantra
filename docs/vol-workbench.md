# The Vol workbench (portal)

Swaption and equity volatility surfaces are built in the same workbench
(`/vol-workbench`, Volatility → Vol workbench), with the same five steps,
the same surface viewer and the same residual summary. The two areas differ
only in their input and their fitting methods.

```
1 Input ─► 2 Fit / edit ─► 3 Surface ─► 4 Validate ─► 5 Save
```

| Step | Swaption (default area) | Equity (`?area=equity`) |
|---|---|---|
| 1 Input | A quote cube: expiries × tenors × strikes as spreads from the ATM forward, one vol per node (ATM only = an ATM matrix). Pasted (CSV / TSV, one quote per line or an ATM matrix), read from a saved surface's grid, or a saved cube. Saved as an option sheet of kind `swaption_cube`. The table is editable (the cube lab). | An option-quote sheet: a saved option sheet, the licensed table (when the deployment has one), or pasted / uploaded. The Sheet lab edits it and refits. |
| 2 Fit / edit | The curve set (the forwards come from its curves), then: the cube as the surface (smile cube or ATM matrix), SABR calibration (`/v1/calibrate-swaption-vol`, α ρ ν per node, β fixed), or Hull-White on the saved surface (Models → Swaption models, opened with the surface selected). | Forwards (`/v1/calibrate-implied-forwards`, put-call parity), then SVI / eSSVI / Andreasen-Huge (`/v1/calibrate-vol-surface`). |
| 3 Surface | The surface read by the engine (`/v1/vol-surfaces/sample`) at the cube's expiries on a spread grid around the quotes, one tenor at a time. "Sample at my own grid" opens the saved surface in the sampler below the pipeline. | The calibrated grid the engine returned. |
| 4 Validate | The surface read at every quoted node, residual = model − quote. Arbitrage checks of swaption cubes are an engine request (no engine check yet). | `/v1/validate-vol-surface`: fit to the bid/ask, arbitrage (local vol), Monte Carlo repricing, and the same residual summary. |
| 5 Save | The surface with `provenance` {method, `input_sheet_id`, curve set, float / swap index, engine request id}; the cube is saved as a sheet first when it is not one. | The engine's save payloads; when the sheet is a saved sheet, `input_sheet_id`, its name and the calibration request id are added to the provenance. |

## Pieces

| Piece | File |
|---|---|
| Steps and the stepper | `vol-workbench/pipeline/steps.ts`, `pipeline/WorkbenchStepper.tsx` (status per step, `&step=<id>` in the address) |
| Surface viewer (both areas, and the sampler) | `vol-workbench/viewers/SurfaceViewer.tsx`: 3D or heatmap, fitted vs extrapolated nodes, the smile at an expiry and the term structure at a level (equity: moneyness K/F; swaption: a spread, or a tenor), hover previews and click locks. Axes are a `ViewerAxes` value. |
| Residual summary (both areas) | `pipeline/residuals.ts`, `pipeline/ResidualSummary.tsx` |
| Swaption cube | `swaption/cube/cube.ts` (parse, edit, cube ↔ surface), `cubeSheets.ts` (option sheets of kind `swaption_cube`), `sampleCube.ts` + `runSample.ts` (reading a surface at the nodes), `viewerGrid.ts` |
| Swaption pipeline | `swaption/pipeline/SwaptionPipeline.tsx`, `CubeInputPanel.tsx`, `CubeTable.tsx` |
| Equity pipeline | `equity/EquityVolWorkbench.tsx` and its panels |

How the swaption surface is read at a spread: the engine samples a smile
cube quoted on spreads directly on a `SpreadFromATM` axis. Every other
surface (ATM matrix, SABR) is an absolute-strike surface for the sampler,
so its strike for a spread *s* at node (expiry, tenor) is *F + s*. The
forwards *F* come from the engine: a probe smile cube on the same nodes,
sampled on `SpreadFromATM`, returns `atm_levels` for the curves of the
request (its vols are never read).

## Deep links

| Link | Opens |
|---|---|
| `/vol-workbench?sheet=<id>` | The swaption area with that saved cube in step 1. |
| `/vol-workbench?vol_surface=<id>&step=validate` | A saved swaption surface with the cube its provenance names, validated at once. |
| `/vol-workbench?area=equity&sheet=<id>` | The equity area with that saved sheet. |
| `/vol-workbench?area=equity&vol_surface=<id>&sheet=<id>&step=validate` | An equity fit selected in Validate, its sheet loaded and the discounting curve it was calibrated on selected. |
| `/vol-workbench?surface=<id>` | A saved surface in the editor and the sampler. |

The Vol surfaces page (`/vol-surfaces/<id>`) offers Validate for every
surface whose provenance names its input sheet, and for every equity fit.

## Rules

- Every number is the engine's; the portal reshapes and subtracts (residuals) only.
- A refactor of the workbench must put the same requests on the wire:
  `VolWorkbench.requests.test.tsx` (sampler, SABR calibrate),
  `equity/stepRequests.test.tsx` (every equity step) and
  `models/SwaptionModels.requests.test.tsx` (Hull-White) pin the bodies.
