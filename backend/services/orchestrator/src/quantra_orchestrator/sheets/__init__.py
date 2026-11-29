"""Option sheets: the bundled seed sheets and the synthetic-sheet generator.

* :mod:`quantra_orchestrator.sheets.bundled` — the licence-free sheets shipped in
  the package (seed sources of ``scripts/seed_option_sheets.py``).
* :mod:`quantra_orchestrator.sheets.generator` — the synthetic generator
  (QuantLib-python, optional extra ``sheets``).
* :mod:`quantra_orchestrator.sheets.curve_dfs` — the discount factors of a
  saved curve as the engine reads them (what ``generate`` prices on).

The entity itself (``app.option_sheets``) is served by
:mod:`quantra_orchestrator.api.option_sheets`.
"""
