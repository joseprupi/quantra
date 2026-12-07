"""``GET /v1/trades/search``: one search over the nine product tables.

For the pick-trades dialog of a book and a global search: list rows only (the
trade summary of ``app.trade_summaries``), never the trade JSON. A portal
save's priced row is left out (the save lists it).
"""

from __future__ import annotations

from datetime import date
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.engines import get_app_ro_engine
from quantra_orchestrator.data.schemas import CountedPageMeta, TradeSearchPage, TradeSummary
from quantra_orchestrator.data.trade_lists import (
    TOTAL_CAP,
    TradeFilters,
    book_scope,
    books_of_trades,
    normalise_currency,
    parse_trade_sort,
    summary_where,
)
from quantra_orchestrator.portfolio.errors import BookNotFoundError
from quantra_orchestrator.portfolio.kinds import ProductKind
from quantra_orchestrator.schemas import error_responses

router = APIRouter(
    prefix="/v1/trades", tags=["portfolio", "trades"], responses=error_responses(401, 422, 503)
)

_COLUMNS: tuple[str, ...] = (
    "product_kind",
    "id",
    "name",
    "display_name",
    "trade_ref",
    "external_id",
    "counterparty",
    "currency",
    "notional",
    "start_date",
    "maturity_date",
    "trade_date",
    "summary_line",
    "created_at",
    "updated_at",
    "deleted_at",
)


@router.get(
    "/search",
    response_model=TradeSearchPage,
    responses=error_responses(404),
    summary="Search the caller's trades of every product",
    description=(
        "List rows (the trade summary, no trade JSON) of every product table, one row "
        "per trade, by name unless ``sort`` says otherwise. ``q``: case-insensitive "
        "substring of the display name, trade ref, external id, counterparty (or a "
        "bond's ISIN / CUSIP); ``product_kind`` (repeatable) narrows to some tables; "
        "``currency``, ``maturity_from`` / ``maturity_to``; ``book_id`` (+ "
        "``include_sub_books``) only trades held by that book, ``not_in_book_id`` only "
        "trades that book does not hold yet (the pick-trades dialog). ``page.total`` "
        "counts the matches (exact up to 100,000)."
    ),
)
async def search_trades(
    *,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    q: str | None = Query(default=None, max_length=200, description="Substring search."),
    product_kind: list[ProductKind] | None = Query(
        default=None, description="Only these product tables (repeat the parameter)."
    ),
    currency: str | None = Query(default=None, description="ISO currency code."),
    maturity_from: date | None = Query(default=None, description="Maturity on or after."),
    maturity_to: date | None = Query(default=None, description="Maturity on or before."),
    book_id: UUID | None = Query(default=None, description="Only trades held by this book."),
    include_sub_books: bool = Query(default=False, description="With book_id: books below."),
    not_in_book_id: UUID | None = Query(
        default=None, description="Leave out the trades this book already holds."
    ),
    sort: str | None = Query(
        default=None,
        description=(
            "name (default), created_at, updated_at, maturity, notional, currency, "
            "trade_ref or trade_date; '-' for descending."
        ),
    ),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> TradeSearchPage:
    filters = TradeFilters(
        q=q,
        currency=normalise_currency(currency),
        maturity_from=maturity_from,
        maturity_to=maturity_to,
    )
    filters.check()
    order_by = parse_trade_sort(sort) or ("display_name", False)
    clauses, binds = summary_where(filters, alias="s")
    clauses = ["s.owner_uid = :uid", "s.deleted_at IS NULL", "s.listed", *clauses]
    if product_kind:
        clauses.append("s.product_kind = ANY(:kinds)")
        binds["kinds"] = [str(k) for k in product_kind]
    for param, value, negate in (
        ("book_id", book_id, False),
        ("not_in_book_id", not_in_book_id, True),
    ):
        if value is None:
            continue
        scope = await book_scope(
            ro, ctx.uid, value, include_sub_books=include_sub_books and not negate
        )
        if scope is None:
            raise BookNotFoundError(str(value), field=param)
        clauses.append(
            f"{'NOT ' if negate else ''}EXISTS (SELECT 1 FROM app.positions AS p "  # noqa: S608
            "WHERE p.trade_id = s.id AND p.product_kind = s.product_kind "
            "AND p.owner_uid = s.owner_uid AND p.deleted_at IS NULL "
            f"AND p.book_id = ANY(CAST(:{param}_scope AS uuid[])))"
        )
        binds[f"{param}_scope"] = scope
    column, descending = order_by
    order = f"s.{column} {'DESC' if descending else 'ASC'}, s.product_kind, s.id"
    where = " AND ".join(clauses)
    projection = ", ".join("s.id::text AS id" if c == "id" else f"s.{c}" for c in _COLUMNS)
    params: dict[str, Any] = {**binds, "uid": ctx.uid, "limit": limit + 1, "offset": offset}
    async with ro.connect() as conn:
        rows = [
            dict(r)
            for r in (
                await conn.execute(
                    text(
                        f"SELECT {projection} FROM app.trade_summaries AS s "  # noqa: S608
                        f"WHERE {where} ORDER BY {order} LIMIT :limit OFFSET :offset"
                    ),
                    params,
                )
            )
            .mappings()
            .all()
        ]
        has_more = len(rows) > limit
        rows = rows[:limit]
        if offset == 0 and not has_more:
            total = len(rows)
        else:
            total = int(
                (
                    await conn.execute(
                        text(
                            "SELECT count(*) FROM (SELECT 1 FROM app.trade_summaries AS s "  # noqa: S608
                            f"WHERE {where} LIMIT :cap) AS c"
                        ),
                        {**params, "cap": TOTAL_CAP},
                    )
                ).scalar_one()
            )
    books = await books_of_trades(
        ro, ctx.uid, [(str(r["product_kind"]), str(r["id"])) for r in rows]
    )
    items = [
        TradeSummary.model_validate(
            {
                **r,
                "books": (held := books.get((str(r["product_kind"]), str(r["id"])), [])),
                "book_ids": [b.id for b in held],
            }
        )
        for r in rows
    ]
    return TradeSearchPage(
        items=items,
        page=CountedPageMeta(
            limit=limit,
            offset=offset,
            has_more=has_more,
            total=total,
            total_exact=total < TOTAL_CAP,
        ),
    )


__all__ = ["router"]
