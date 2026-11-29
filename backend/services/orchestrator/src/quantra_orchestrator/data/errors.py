"""Data-layer HTTPExceptions with stable ``code`` tokens.

The shared HTTPException handler in ``quantra_orchestrator.errors``
inspects each subclass's ``code`` class attribute, so raising one of
these directly emits the envelope with the right machine token
without per-route handler wiring.
"""

from __future__ import annotations

from typing import Final

from fastapi import HTTPException, status

NOT_FOUND_CODE: Final[str] = "not_found"
NAME_CONFLICT_CODE: Final[str] = "name_conflict"
VERSION_MISMATCH_CODE: Final[str] = "version_mismatch"
IN_USE_CODE: Final[str] = "in_use"


class NotFoundError(HTTPException):
    """404 for ``GET``/``PATCH``/``DELETE``/restore when no live row matches.

    The contract says soft-deleted rows are invisible (no leak of
    "the row exists but was deleted"). ``code="not_found"`` is the
    single token clients branch on for any missing-resource case.
    """

    code: Final[str] = NOT_FOUND_CODE

    def __init__(self, *, entity: str, resource_id: str) -> None:
        super().__init__(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"{entity} {resource_id} not found.",
        )


class NameConflictError(HTTPException):
    """409 when a create, rename or restore would duplicate ``(owner_uid, name)``.

    The partial unique index permits exactly one live row per
    ``(owner_uid, name)``. The message fits all three operations;
    ``details`` carries the entity, the name and the operation.
    """

    code: Final[str] = NAME_CONFLICT_CODE

    def __init__(self, *, entity: str, name: str, operation: str = "save") -> None:
        super().__init__(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f'Another {entity.replace("_", " ")} named "{name}" already exists. '
                "Choose a different name, or rename or delete the existing one."
            ),
        )
        self.details = [{"entity": entity, "name": name, "operation": operation}]


class VersionMismatchError(HTTPException):
    """412 when ``If-Match`` names a version that is no longer the latest."""

    code: Final[str] = VERSION_MISMATCH_CODE

    def __init__(self, *, entity: str, expected: int, current: int | None) -> None:
        super().__init__(
            status_code=status.HTTP_412_PRECONDITION_FAILED,
            detail=(
                f"The {entity.replace('_', ' ')} was changed by someone else "
                f"(you edited version {expected}, the latest is {current}). "
                "Reload it and apply your change again."
            ),
        )
        self.details = [
            {"entity": entity, "expected_version": expected, "current_version": current}
        ]


class InUseError(HTTPException):
    """409 for ``DELETE ...?if_unused=true`` when other live entities reference the row."""

    code: Final[str] = IN_USE_CODE

    def __init__(self, *, entity: str, dependents: list[dict[str, str]]) -> None:
        super().__init__(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"The {entity.replace('_', ' ')} is used by {len(dependents)} other "
                "item(s); delete without if_unused=true to delete it anyway."
            ),
        )
        self.details = dependents


__all__ = [
    "InUseError",
    "NameConflictError",
    "NotFoundError",
    "VersionMismatchError",
]
