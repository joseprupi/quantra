"""trade lists at scale: summary columns, trade info, list indexes, trade_summaries view

The nine product tables (``swaps_ir``, ``swaptions``, ``bonds_fixed``,
``bonds_floating``, ``cds``, ``equity_options``, ``swaps_inflation``,
``fx_forwards``, ``commodity_swaps``) keep the whole trade in JSON. A list of
tens of thousands of trades cannot filter or sort on JSON, so each table gains:

* ``trade_info`` (JSONB, writable, default ``{}``): the booking identifiers of
  the trade, ``{trade_ref, external_id, counterparty, trade_date}``.
* Summary columns, written by a trigger on every insert and update (never by
  a client): ``display_name`` (the name a list shows: a portal save's
  ``request.name``, else the row name), ``trade_ref``, ``external_id``,
  ``counterparty``, ``trade_date`` (from ``trade_info``, else
  ``request.trade_info``, else the request's own ``trade_ref`` / ``trade_id`` /
  ``external_id`` / ``counterparty`` keys), ``currency``, ``notional``,
  ``start_date``, ``maturity_date`` and ``summary_line`` (a short description
  such as ``Payer 2.5% vs EURIBOR_6M``; from the trade's economics, see
  ``app.trade_summary_fill``), ``priced_row_id`` (a portal save: the row its
  ``request.appId`` names) and ``search_text`` (lower-case text ``q`` searches).
  A portal save takes its economics from the priced row it points at; an
  update of a priced row is copied to the saves that point at it.
* Partial indexes over the live rows for each list order and filter, and a
  trigram index on ``search_text`` when the ``pg_trgm`` extension can be
  created (a substring search then uses it; without it the same query scans).

``app.trade_summaries`` is a view: the summary of every row of the nine tables
with its ``product_kind``. ``listed`` (a column of each table, kept by the
triggers) is false for the priced row of a portal save: lists show the save,
and the list indexes cover the listed live rows only.

The ``updated_at`` trigger of these tables no longer fires for an update made
by another trigger (the copy from a priced row to its saves), so that copy
does not look like an edit.

Revision ID: 0025_trade_lists
Revises: 0024_portfolio
Create Date: 2026-11-20
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "0025_trade_lists"
down_revision: str | None = "0024_portfolio"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# Tables with a ``request`` column (portal saves live here too).
_REQUEST_TABLES: tuple[str, ...] = (
    "swaps_ir",
    "swaptions",
    "bonds_fixed",
    "bonds_floating",
    "cds",
    "equity_options",
    "swaps_inflation",
    "fx_forwards",
)
_TABLES: tuple[str, ...] = (*_REQUEST_TABLES, "commodity_swaps")

_SUMMARY_COLUMNS: tuple[tuple[str, str], ...] = (
    ("display_name", "text"),
    ("trade_ref", "text"),
    ("external_id", "text"),
    ("counterparty", "text"),
    ("currency", "text"),
    ("notional", "double precision"),
    ("start_date", "date"),
    ("maturity_date", "date"),
    ("trade_date", "date"),
    ("summary_line", "text"),
    ("priced_row_id", "uuid"),
    ("search_text", "text"),
)

# (index suffix, columns) of the partial btree indexes over live rows.
_LIVE_INDEXES: tuple[tuple[str, str], ...] = (
    ("display_name", "owner_uid, display_name, id"),
    ("maturity", "owner_uid, maturity_date, id"),
    ("currency", "owner_uid, currency, id"),
    ("notional", "owner_uid, notional, id"),
    ("created", "owner_uid, created_at, id"),
    ("updated", "owner_uid, updated_at, id"),
)

_HELPERS = r"""
CREATE OR REPLACE FUNCTION app.trade_try_date(v text) RETURNS date
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF v IS NULL OR v !~ '^\d{4}-\d{2}-\d{2}' THEN
    RETURN NULL;
  END IF;
  RETURN substr(v, 1, 10)::date;
EXCEPTION WHEN others THEN
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION app.trade_try_num(v text) RETURNS double precision
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF v IS NULL OR v !~ '^\s*[-+]?[0-9]*\.?[0-9]+([eE][-+]?[0-9]+)?\s*$' THEN
    RETURN NULL;
  END IF;
  RETURN v::double precision;
EXCEPTION WHEN others THEN
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION app.trade_try_uuid(v text) RETURNS uuid
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF v IS NULL
     OR v !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN NULL;
  END IF;
  RETURN v::uuid;
END $$;

-- Currency of a market object a trade references (by id; an index also by
-- its name or market id), owner-scoped. NULL when unknown.
CREATE OR REPLACE FUNCTION app.trade_ref_currency(owner text, kind text, ref text)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  rid uuid := app.trade_try_uuid(ref);
  cur text;
BEGIN
  IF ref IS NULL OR ref = '' THEN
    RETURN NULL;
  END IF;
  IF kind = 'index' THEN
    IF rid IS NOT NULL THEN
      SELECT currency INTO cur FROM app.indices WHERE id = rid AND owner_uid = owner;
    ELSE
      SELECT currency INTO cur FROM app.indices
       WHERE owner_uid = owner AND deleted_at IS NULL
         AND (name = ref OR body->>'local_id' = ref OR body->>'id' = ref OR body->>'index_id' = ref)
       ORDER BY created_at LIMIT 1;
    END IF;
  ELSIF rid IS NULL THEN
    RETURN NULL;
  ELSIF kind = 'curve_set' THEN
    SELECT currency INTO cur FROM app.curve_sets WHERE id = rid AND owner_uid = owner;
  ELSIF kind = 'curve' THEN
    SELECT currency INTO cur FROM app.curves WHERE id = rid AND owner_uid = owner;
  ELSIF kind = 'credit_curve' THEN
    SELECT currency INTO cur FROM app.credit_curves WHERE id = rid AND owner_uid = owner;
  END IF;
  RETURN NULLIF(upper(cur), '');
END $$;

-- Short label of a referenced index: its market id (``EURIBOR_6M``: the body's
-- ``local_id`` / ``id`` / ``index_id``), else its name.
CREATE OR REPLACE FUNCTION app.trade_index_label(owner text, ref text)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  rid uuid := app.trade_try_uuid(ref);
  label text;
BEGIN
  IF ref IS NULL OR ref = '' THEN
    RETURN NULL;
  END IF;
  IF rid IS NULL THEN
    RETURN ref;
  END IF;
  SELECT COALESCE(NULLIF(body->>'local_id', ''), NULLIF(body->>'id', ''),
                  NULLIF(body->>'index_id', ''), name) INTO label
    FROM app.indices WHERE id = rid AND owner_uid = owner;
  RETURN label;
END $$;

-- A rate as a percentage without trailing zeros (0.025 -> 2.5%).
CREATE OR REPLACE FUNCTION app.trade_pct(v text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  n double precision := app.trade_try_num(v);
BEGIN
  IF n IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN rtrim(rtrim(to_char(n * 100, 'FM9999990.0000'), '0'), '.') || '%';
END $$;

-- Currency from a trade's ``pricing`` block: index, inflation index, curve
-- set, discount curve, the curves list (discount role first), credit curve.
CREATE OR REPLACE FUNCTION app.trade_pricing_currency(owner text, pricing jsonb)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  cur text;
  entry jsonb;
BEGIN
  IF pricing IS NULL OR jsonb_typeof(pricing) <> 'object' THEN
    RETURN NULL;
  END IF;
  cur := COALESCE(
    app.trade_ref_currency(owner, 'index', COALESCE(pricing->>'index_id', pricing#>>'{index,id}')),
    app.trade_ref_currency(owner, 'index', pricing->>'inflation_index_id'),
    app.trade_ref_currency(owner, 'curve_set', pricing->>'curve_set_id'),
    app.trade_ref_currency(owner, 'curve', pricing->>'discount_curve_id')
  );
  IF cur IS NULL AND jsonb_typeof(pricing->'curves') = 'array' THEN
    FOR entry IN
      SELECT value FROM jsonb_array_elements(pricing->'curves')
       ORDER BY COALESCE(value->>'role' IN ('discount', 'nominal'), false) DESC
    LOOP
      cur := COALESCE(
        NULLIF(upper(entry->>'currency'), ''),
        app.trade_ref_currency(owner, 'curve', COALESCE(entry->>'curve_id', entry->>'id'))
      );
      EXIT WHEN cur IS NOT NULL;
    END LOOP;
  END IF;
  RETURN COALESCE(cur, app.trade_ref_currency(owner, 'credit_curve', pricing->>'credit_curve_id'));
END $$;

-- The economics of one trade (API shape of each product table).
CREATE OR REPLACE FUNCTION app.trade_economics(
  tbl text, owner text, src jsonb,
  OUT currency text, OUT notional double precision,
  OUT start_date date, OUT maturity_date date, OUT summary_line text
) LANGUAGE plpgsql STABLE AS $$
DECLARE
  inner_trade jsonb;
  idx text;
BEGIN
  IF src IS NULL OR jsonb_typeof(src) <> 'object' THEN
    RETURN;
  END IF;
  IF tbl = 'commodity_swaps' THEN
    notional := app.trade_try_num(src#>>'{leg1,quantity,value}');
    start_date := LEAST(app.trade_try_date(src#>>'{leg1,periods,start_date}'),
                        app.trade_try_date(src#>>'{leg2,periods,start_date}'));
    maturity_date := GREATEST(app.trade_try_date(src#>>'{leg1,periods,end_date}'),
                              app.trade_try_date(src#>>'{leg2,periods,end_date}'));
    currency := COALESCE(
      app.trade_ref_currency(owner, 'curve', src#>>'{leg1,discount_curve_id}'),
      app.trade_ref_currency(owner, 'curve', src#>>'{leg2,discount_curve_id}'));
    SELECT string_agg(
             concat_ws(' ', leg->>'pay_receive',
               CASE leg->>'price_type'
                 WHEN 'CommodityFixedPrice' THEN 'fixed ' || (leg#>>'{price,price}')
                 WHEN 'FuturesFloatingPrice' THEN 'futures'
                 WHEN 'SpotFloatingPrice' THEN 'spot'
                 ELSE lower(leg->>'price_type') END),
             ' / ' ORDER BY k)
      INTO summary_line
      FROM (VALUES (1, src->'leg1'), (2, src->'leg2')) AS legs(k, leg)
     WHERE jsonb_typeof(leg) = 'object';
    RETURN;
  END IF;
  idx := app.trade_index_label(owner, COALESCE(src#>>'{pricing,index_id}', src#>>'{pricing,index,id}'));
  IF tbl IN ('swaps_ir', 'swaptions') THEN
    notional := app.trade_try_num(src->>'notional');
    start_date := app.trade_try_date(src->>'effective_date');
    maturity_date := app.trade_try_date(src->>'termination_date');
    IF tbl = 'swaps_ir' THEN
      summary_line := concat_ws(' ', src->>'swap_type', app.trade_pct(src->>'fixed_rate'),
                                'vs ' || idx);
    ELSE
      summary_line := concat_ws(' ', src->>'exercise_type', src->>'swap_type',
                                app.trade_pct(src->>'strike'), 'vs ' || idx,
                                'exercise ' || (src->>'exercise_date'));
    END IF;
  ELSIF tbl IN ('bonds_fixed', 'bonds_floating') THEN
    notional := app.trade_try_num(COALESCE(src->>'face_amount', src->>'notional'));
    start_date := app.trade_try_date(COALESCE(src->>'issue_date', src->>'effective_date'));
    maturity_date := app.trade_try_date(COALESCE(src->>'termination_date', src->>'maturity_date'));
    IF tbl = 'bonds_fixed' THEN
      summary_line := concat_ws(' ', app.trade_pct(src->>'coupon_rate'), src->>'frequency');
    ELSE
      summary_line := concat_ws(' ', idx, '+ ' || round((app.trade_try_num(src->>'spread')
                                * 10000)::numeric, 1)::text || ' bp');
    END IF;
  ELSIF tbl = 'cds' THEN
    notional := app.trade_try_num(src->>'notional');
    start_date := app.trade_try_date(COALESCE(src#>>'{schedule,effective_date}', src->>'effective_date'));
    maturity_date := app.trade_try_date(
      COALESCE(src#>>'{schedule,termination_date}', src->>'termination_date'));
    summary_line := concat_ws(' ', 'Protection ' || lower(src->>'side'),
      round((app.trade_try_num(COALESCE(src->>'running_coupon', src->>'spread')) * 10000)::numeric,
            1)::text || ' bp');
  ELSIF tbl = 'equity_options' THEN
    inner_trade := COALESCE(src->'option', src->'options'->0, '{}'::jsonb);
    notional := app.trade_try_num(inner_trade->>'quantity')
              * COALESCE(app.trade_try_num(inner_trade->>'multiplier'), 1)
              * app.trade_try_num(inner_trade->>'strike');
    maturity_date := app.trade_try_date(inner_trade->>'expiry_date');
    summary_line := concat_ws(' ', inner_trade->>'exercise_type', inner_trade->>'option_type',
                              'K ' || (inner_trade->>'strike'),
                              COALESCE(inner_trade#>>'{underlying,underlying_id}',
                                       inner_trade->>'underlying_id'));
    currency := NULLIF(upper(COALESCE(inner_trade->>'currency',
                                      inner_trade#>>'{underlying,currency}')), '');
  ELSIF tbl = 'swaps_inflation' THEN
    SELECT value INTO inner_trade FROM jsonb_each(COALESCE(src->'swaps'->0, '{}'::jsonb)) LIMIT 1;
    IF inner_trade IS NULL OR jsonb_typeof(inner_trade) <> 'object' THEN
      inner_trade := src;
    END IF;
    notional := app.trade_try_num(inner_trade->>'notional');
    start_date := app.trade_try_date(inner_trade->>'start_date');
    maturity_date := app.trade_try_date(inner_trade->>'maturity_date');
    summary_line := concat_ws(' ', inner_trade->>'swap_type', app.trade_pct(inner_trade->>'fixed_rate'),
      CASE WHEN src->'swaps'->0 ? 'year_on_year_inflation_swap' THEN 'year-on-year'
           ELSE 'zero coupon' END,
      'on ' || (inner_trade->>'inflation_index_id'));
  ELSIF tbl = 'fx_forwards' THEN
    notional := app.trade_try_num(COALESCE(src->>'base_notional', src->>'notional'));
    maturity_date := app.trade_try_date(src->>'maturity_date');
    currency := NULLIF(upper(src->>'base_currency'), '');
    summary_line := concat_ws(' ',
      CASE src->>'direction' WHEN 'BuyBase' THEN 'Buy' WHEN 'SellBase' THEN 'Sell' END,
      (src->>'base_currency') || '/' || (src->>'quote_currency'),
      '@ ' || (src->>'forward_rate'));
  END IF;
  summary_line := NULLIF(summary_line, '');
  currency := COALESCE(NULLIF(upper(src->>'currency'), ''), currency,
                       app.trade_pricing_currency(owner, src->'pricing'));
END $$;

-- BEFORE INSERT OR UPDATE on the nine product tables: the summary columns.
CREATE OR REPLACE FUNCTION app.trade_summary_fill() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  tbl text := TG_TABLE_NAME;
  row_json jsonb := to_jsonb(NEW);
  req jsonb;
  info jsonb := COALESCE(NEW.trade_info, '{}'::jsonb);
  req_info jsonb;
  econ record;
  priced record;
BEGIN
  IF tbl = 'commodity_swaps' THEN
    req := jsonb_build_object('leg1', row_json->'leg1', 'leg2', row_json->'leg2');
  ELSE
    req := COALESCE(row_json->'request', '{}'::jsonb);
  END IF;
  IF jsonb_typeof(info) <> 'object' THEN
    info := '{}'::jsonb;
  END IF;

  NEW.currency := NULL; NEW.notional := NULL; NEW.start_date := NULL; NEW.maturity_date := NULL;
  NEW.trade_ref := NULL; NEW.external_id := NULL; NEW.counterparty := NULL; NEW.trade_date := NULL;
  NEW.summary_line := NULL;
  NEW.priced_row_id := NULL;

  IF req->>'__wrapper__' = 'true' THEN
    -- A portal save: the list shows its display name and the economics of
    -- the priced row it points at.
    NEW.display_name := COALESCE(NULLIF(req->>'name', ''), NEW.name);
    NEW.priced_row_id := app.trade_try_uuid(req->>'appId');
    IF NEW.priced_row_id IS NOT NULL THEN
      EXECUTE format(
        'SELECT currency, notional, start_date, maturity_date, trade_ref, external_id, '
        'counterparty, trade_date, summary_line FROM app.%I WHERE id = $1 AND owner_uid = $2', tbl)
        INTO priced USING NEW.priced_row_id, NEW.owner_uid;
      -- No such row: every field reads NULL.
      NEW.currency := priced.currency; NEW.notional := priced.notional;
      NEW.start_date := priced.start_date; NEW.maturity_date := priced.maturity_date;
      NEW.trade_ref := priced.trade_ref; NEW.external_id := priced.external_id;
      NEW.counterparty := priced.counterparty; NEW.trade_date := priced.trade_date;
      NEW.summary_line := priced.summary_line;
    END IF;
  ELSE
    NEW.display_name := NEW.name;
    SELECT * INTO econ FROM app.trade_economics(tbl, NEW.owner_uid, req);
    NEW.currency := econ.currency; NEW.notional := econ.notional;
    NEW.start_date := econ.start_date; NEW.maturity_date := econ.maturity_date;
    NEW.summary_line := econ.summary_line;
    req_info := CASE WHEN jsonb_typeof(req->'trade_info') = 'object'
                     THEN req->'trade_info' ELSE '{}'::jsonb END;
    NEW.trade_ref := COALESCE(NULLIF(req_info->>'trade_ref', ''), NULLIF(req->>'trade_ref', ''),
                              NULLIF(req->>'trade_id', ''), NULLIF(req#>>'{option,trade_id}', ''));
    NEW.external_id := COALESCE(NULLIF(req_info->>'external_id', ''), NULLIF(req->>'external_id', ''));
    NEW.counterparty := COALESCE(NULLIF(req_info->>'counterparty', ''),
                                 NULLIF(req->>'counterparty', ''));
    NEW.trade_date := app.trade_try_date(COALESCE(req_info->>'trade_date', req->>'trade_date'));
  END IF;

  -- The row's own trade_info wins over everything else.
  NEW.trade_ref := COALESCE(NULLIF(info->>'trade_ref', ''), NEW.trade_ref);
  NEW.external_id := COALESCE(NULLIF(info->>'external_id', ''), NEW.external_id);
  NEW.counterparty := COALESCE(NULLIF(info->>'counterparty', ''), NEW.counterparty);
  NEW.trade_date := COALESCE(app.trade_try_date(info->>'trade_date'), NEW.trade_date);

  NEW.search_text := lower(concat_ws(' ', NEW.display_name, NEW.trade_ref, NEW.external_id,
                                     NEW.counterparty, NEW.summary_line, req->>'isin',
                                     req->>'cusip'));

  -- Listed unless a portal save with the same visibility points at this row.
  IF tbl = 'commodity_swaps' OR NEW.priced_row_id IS NOT NULL THEN
    NEW.listed := true;
  ELSE
    EXECUTE format(
      'SELECT NOT EXISTS (SELECT 1 FROM app.%I AS w WHERE w.priced_row_id = $1 '
      'AND w.owner_uid = $2 AND (w.deleted_at IS NULL) = $3)', tbl)
      INTO NEW.listed USING NEW.id, NEW.owner_uid, NEW.deleted_at IS NULL;
  END IF;
  RETURN NEW;
END $$;

-- AFTER INSERT OR UPDATE of a portal save: its priced row (old and new) re-reads
-- ``listed`` (its BEFORE trigger recomputes it).
CREATE OR REPLACE FUNCTION app.trade_listed_sync() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  affected uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    affected := ARRAY[NEW.priced_row_id];
  ELSIF (NEW.priced_row_id, NEW.deleted_at IS NULL)
        IS DISTINCT FROM (OLD.priced_row_id, OLD.deleted_at IS NULL) THEN
    affected := ARRAY[OLD.priced_row_id, NEW.priced_row_id];
  ELSE
    RETURN NULL;
  END IF;
  affected := array_remove(affected, NULL);
  IF cardinality(affected) > 0 THEN
    EXECUTE format(
      'UPDATE app.%I SET listed = listed WHERE id = ANY($1) AND owner_uid = $2', TG_TABLE_NAME)
      USING affected, NEW.owner_uid;
  END IF;
  RETURN NULL;
END $$;

-- AFTER UPDATE of a priced row: copy its summary to the portal saves that
-- point at it (their BEFORE trigger re-reads it).
CREATE OR REPLACE FUNCTION app.trade_summary_propagate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.priced_row_id IS NULL AND (
       NEW.currency, NEW.notional, NEW.start_date, NEW.maturity_date,
       NEW.trade_ref, NEW.external_id, NEW.counterparty, NEW.trade_date, NEW.summary_line
     ) IS DISTINCT FROM (
       OLD.currency, OLD.notional, OLD.start_date, OLD.maturity_date,
       OLD.trade_ref, OLD.external_id, OLD.counterparty, OLD.trade_date, OLD.summary_line
     ) THEN
    EXECUTE format(
      'UPDATE app.%I SET priced_row_id = priced_row_id WHERE priced_row_id = $1 AND owner_uid = $2',
      TG_TABLE_NAME) USING NEW.id, NEW.owner_uid;
  END IF;
  RETURN NULL;
END $$;
"""


def _statements(sql: str) -> list[str]:
    """Split ``sql`` into its ``CREATE`` statements (asyncpg prepares one at a time).

    A statement starts at a line beginning with ``CREATE`` (with the comment
    lines right above it).
    """

    out: list[list[str]] = [[]]
    for line in sql.strip().splitlines():
        if line.startswith("-- ") and out[-1] and not out[-1][-1].startswith("-- "):
            out.append([])
        elif line.startswith("CREATE") and out[-1] and not out[-1][-1].startswith("-- "):
            out.append([])
        out[-1].append(line)
    return ["\n".join(chunk) for chunk in out if any(c.strip() for c in chunk)]


def _view_sql() -> str:
    branches = []
    for table in _TABLES:
        branches.append(
            f"SELECT '{table}'::text AS product_kind, t.id, t.owner_uid, t.name, "  # noqa: S608
            "t.display_name, t.trade_ref, t.external_id, t.counterparty, t.currency, "
            "t.notional, t.start_date, t.maturity_date, t.trade_date, t.summary_line, "
            "t.search_text, t.priced_row_id, "
            "t.created_at, t.updated_at, t.deleted_at, t.listed "
            f"FROM app.{table} AS t"
        )
    return "CREATE VIEW app.trade_summaries AS\n" + "\nUNION ALL\n".join(branches)


def upgrade() -> None:
    # pg_trgm when the role may create it (a trusted extension since PG 13);
    # the substring search works without it, by a scan.
    op.execute(
        """
        DO $$
        BEGIN
          CREATE EXTENSION IF NOT EXISTS pg_trgm;
        EXCEPTION WHEN others THEN
          RAISE NOTICE 'pg_trgm not available (%): trade search scans', SQLERRM;
        END $$;
        """
    )
    for table in _TABLES:
        op.execute(
            f"ALTER TABLE app.{table} "  # noqa: S608 -- fixed list
            "ADD COLUMN trade_info jsonb NOT NULL DEFAULT '{}'::jsonb, "
            "ADD COLUMN listed boolean NOT NULL DEFAULT true, "
            + ", ".join(f"ADD COLUMN {name} {sqltype}" for name, sqltype in _SUMMARY_COLUMNS)
        )
    for statement in _statements(_HELPERS):
        op.execute(statement)

    for table in _TABLES:
        op.execute(
            f"CREATE TRIGGER {table}_trade_summary BEFORE INSERT OR UPDATE ON app.{table} "
            "FOR EACH ROW EXECUTE FUNCTION app.trade_summary_fill()"
        )
        # An update made by another trigger (the copy to the portal saves) is
        # not an edit: keep updated_at.
        op.execute(f"DROP TRIGGER IF EXISTS {table}_set_updated_at ON app.{table}")
        op.execute(
            f"CREATE TRIGGER {table}_set_updated_at BEFORE UPDATE ON app.{table} "
            "FOR EACH ROW WHEN (pg_trigger_depth() < 1) EXECUTE FUNCTION app.set_updated_at()"
        )
    for table in _REQUEST_TABLES:
        op.execute(
            f"CREATE TRIGGER {table}_trade_listed AFTER INSERT OR UPDATE ON app.{table} "
            "FOR EACH ROW WHEN (NEW.priced_row_id IS NOT NULL OR pg_trigger_depth() < 1) "
            "EXECUTE FUNCTION app.trade_listed_sync()"
        )
        op.execute(
            f"CREATE TRIGGER {table}_trade_summary_propagate AFTER UPDATE ON app.{table} "
            "FOR EACH ROW WHEN (pg_trigger_depth() < 1) "
            "EXECUTE FUNCTION app.trade_summary_propagate()"
        )

    # Backfill: priced rows (and API trades) first, then the portal saves that
    # read them; updated_at is left alone.
    for table in _TABLES:
        op.execute(f"ALTER TABLE app.{table} DISABLE TRIGGER {table}_set_updated_at")
        if table in _REQUEST_TABLES:
            op.execute(
                f"UPDATE app.{table} SET trade_info = trade_info "  # noqa: S608
                "WHERE COALESCE(request->>'__wrapper__', '') <> 'true'"
            )
            op.execute(
                f"UPDATE app.{table} SET trade_info = trade_info "  # noqa: S608
                "WHERE request->>'__wrapper__' = 'true'"
            )
        else:
            op.execute(f"UPDATE app.{table} SET trade_info = trade_info")  # noqa: S608
        op.execute(f"ALTER TABLE app.{table} ENABLE TRIGGER {table}_set_updated_at")

    for table in _TABLES:
        for suffix, columns in _LIVE_INDEXES:
            op.execute(
                f"CREATE INDEX ix_{table}_live_{suffix} ON app.{table} ({columns}) "
                "WHERE deleted_at IS NULL AND listed"
            )
        op.execute(
            f"CREATE INDEX ix_{table}_deleted ON app.{table} (owner_uid, deleted_at) "
            "WHERE deleted_at IS NOT NULL"
        )
        op.execute(
            f"CREATE INDEX ix_{table}_priced_row ON app.{table} (priced_row_id) "
            "WHERE priced_row_id IS NOT NULL"
        )
        op.execute(
            f"""
            DO $$
            BEGIN
              IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
                EXECUTE 'CREATE INDEX ix_{table}_search_trgm ON app.{table} '
                        'USING gin (search_text gin_trgm_ops) WHERE deleted_at IS NULL AND listed';
              END IF;
            END $$;
            """
        )
    op.execute(_view_sql())
    op.execute("GRANT SELECT ON app.trade_summaries TO app_rw, app_ro")
    for table in _TABLES:
        op.execute(f"ANALYZE app.{table}")


def downgrade() -> None:
    op.execute("DROP VIEW IF EXISTS app.trade_summaries")
    for table in _TABLES:
        op.execute(f"DROP TRIGGER IF EXISTS {table}_trade_summary ON app.{table}")
        op.execute(f"DROP TRIGGER IF EXISTS {table}_trade_summary_propagate ON app.{table}")
        op.execute(f"DROP TRIGGER IF EXISTS {table}_trade_listed ON app.{table}")
        op.execute(f"DROP TRIGGER IF EXISTS {table}_set_updated_at ON app.{table}")
        op.execute(
            f"CREATE TRIGGER {table}_set_updated_at BEFORE UPDATE ON app.{table} "
            "FOR EACH ROW EXECUTE FUNCTION app.set_updated_at()"
        )
        op.execute(f"DROP INDEX IF EXISTS app.ix_{table}_search_trgm")
        op.execute(f"DROP INDEX IF EXISTS app.ix_{table}_priced_row")
        op.execute(f"DROP INDEX IF EXISTS app.ix_{table}_deleted")
        for suffix, _columns in _LIVE_INDEXES:
            op.execute(f"DROP INDEX IF EXISTS app.ix_{table}_live_{suffix}")
        op.execute(
            f"ALTER TABLE app.{table} DROP COLUMN trade_info, DROP COLUMN listed, "  # noqa: S608
            + ", ".join(f"DROP COLUMN {name}" for name, _type in _SUMMARY_COLUMNS)
        )
    for function in (
        "app.trade_listed_sync()",
        "app.trade_summary_propagate()",
        "app.trade_summary_fill()",
        "app.trade_economics(text, text, jsonb)",
        "app.trade_pricing_currency(text, jsonb)",
        "app.trade_pct(text)",
        "app.trade_index_label(text, text)",
        "app.trade_ref_currency(text, text, text)",
        "app.trade_try_uuid(text)",
        "app.trade_try_num(text)",
        "app.trade_try_date(text)",
    ):
        op.execute(f"DROP FUNCTION IF EXISTS {function}")
