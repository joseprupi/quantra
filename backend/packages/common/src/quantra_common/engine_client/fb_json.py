# ruff: noqa: ANN401
# (The converter is generic over every engine table: values are ``Any`` by design.)
"""Engine JSON shape <-> vendored FlatBuffers object API, schema-driven.

The engine's HTTP API speaks JSON (snake_case keys, enum member names, a
``<field>_type`` discriminator next to every union field); the orchestrator
speaks gRPC with FlatBuffers. Most routes build their FlatBuffers objects by
hand from typed request models. The equity-vol routes carry engine payloads
the platform must not reinterpret (option quote sheets, the vol surfaces
``/calibrate-vol-surface`` returns, the validation report), so they go through
this converter instead: one generic mapping, driven by the engine's own JSON
schema (``_generated/engine_json_schema.py``, vendored with the bindings).

* :func:`from_json` turns an engine-shaped dict into the generated ``*T``
  object of a schema definition. Unknown keys, wrong types and unknown enum
  names raise :class:`FbJsonError` with the JSON path, never a silent drop.
* :func:`to_json` renders a ``*T`` object (typically a decoded response) back
  into the engine's JSON shape: every field the object carries, enum names,
  absent optional scalars left out.
* Objects built by :func:`from_json` keep PRESENCE when packed, with any
  builder (:func:`pack` or a route's own ``ForceDefaults(True)`` builder): a
  field absent in the JSON is left off the wire, a field that was present is
  written even when it equals the schema default (``unit: "Days"`` is enum
  value 0). The engine's rule "omitted is not defaulted" therefore holds for
  converted payloads exactly as it does over HTTP. Objects not built by
  :func:`from_json` (the translator's ``PricingT``) keep the
  ``ForceDefaults(True)`` behaviour every other route uses.
"""

from __future__ import annotations

import importlib
from collections.abc import Callable, Mapping, Sequence
from functools import cache
from types import ModuleType
from typing import Any, Final

import flatbuffers

from quantra_common.engine_client._generated.engine_json_schema import DEFINITIONS

_PKG: Final[str] = "quantra_common.engine_client._generated"
_REF_PREFIX: Final[str] = "#/definitions/"
_TYPE_SUFFIX: Final[str] = "_type"
_ENUMS_DEPTH: Final[int] = 2  # quantra_enums_<Name>: "enums" is the 2nd name part


class FbJsonError(ValueError):
    """An engine-shaped value does not fit the engine schema."""

    def __init__(self, path: str, message: str) -> None:
        super().__init__(f"{path or '<root>'}: {message}")
        self.path = path or "<root>"
        self.message = message


# ---------------------------------------------------------------------------
# Schema helpers
# ---------------------------------------------------------------------------


def _definition(name: str) -> dict[str, Any]:
    try:
        body: dict[str, Any] = DEFINITIONS[name]
    except KeyError:
        raise FbJsonError("", f"unknown engine schema definition {name!r}") from None
    return body


def _ref_name(prop: Mapping[str, Any]) -> str | None:
    ref = prop.get("$ref")
    if isinstance(ref, str) and ref.startswith(_REF_PREFIX):
        return ref[len(_REF_PREFIX) :]
    return None


def _is_enum(name: str) -> bool:
    return "enum" in _definition(name)


def definition_name(table: str) -> str:
    """``"OptionQuoteSheet"`` → ``"quantra_OptionQuoteSheet"`` (validated)."""

    name = table if table.startswith("quantra_") else f"quantra_{table}"
    _definition(name)
    return name


@cache
def _module(name: str) -> ModuleType:
    # quantra_enums_TimeUnit -> quantra.enums.TimeUnit ; quantra_SviSlice -> quantra.SviSlice
    parts = name.split("_")
    if len(parts) > _ENUMS_DEPTH and parts[1] == "enums":
        dotted = f"quantra.enums.{'_'.join(parts[2:])}"
    else:
        dotted = f"quantra.{'_'.join(parts[1:])}"
    return importlib.import_module(f"{_PKG}.{dotted}")


def _short(name: str) -> str:
    parts = name.split("_")
    return (
        "_".join(parts[2:])
        if len(parts) > _ENUMS_DEPTH and parts[1] == "enums"
        else "_".join(parts[1:])
    )


@cache
def _enum_members(name: str) -> dict[str, int]:
    cls = getattr(_module(name), _short(name))
    return {
        k: int(v)
        for k, v in vars(cls).items()
        if not k.startswith("_") and isinstance(v, int) and not isinstance(v, bool)
    }


@cache
def _enum_names(name: str) -> dict[int, str]:
    return {v: k for k, v in _enum_members(name).items()}


def _camel(snake: str) -> str:
    head, *rest = snake.split("_")
    return head + "".join(p[:1].upper() + p[1:] for p in rest)


@cache
def _attr_names(name: str) -> dict[str, str]:
    """JSON property → object-API attribute, checked against a fresh ``*T``."""

    obj = _new_object(name)
    mapping: dict[str, str] = {}
    for prop in _definition(name).get("properties", {}):
        attr = _camel(prop)
        if not hasattr(obj, attr):
            folded = {a.lower(): a for a in vars(obj)}
            attr = folded.get(prop.replace("_", "").lower(), attr)
        if not hasattr(obj, attr):
            raise FbJsonError("", f"{name}.{prop}: no attribute {attr!r} on the bindings")
        mapping[prop] = attr
    return mapping


def _new_object(name: str) -> Any:
    cls = getattr(_module(name), f"{_short(name)}T")
    return cls()


class _SlotRecorder:
    """Stands in for a builder to read the slot index a generated ``Add`` uses."""

    def __init__(self) -> None:
        self.slot: int | None = None

    def __getattr__(self, attr: str) -> Callable[..., None]:
        def record(slot: int, *_args: object) -> None:
            self.slot = slot

        return record


@cache
def _slots(name: str) -> dict[str, int]:
    """JSON property → vtable slot of the table (from the generated ``Add`` functions)."""

    module = _module(name)
    short = _short(name)
    slots: dict[str, int] = {}
    for prop, attr in _attr_names(name).items():
        adder = getattr(module, f"{short}Add{attr[:1].upper()}{attr[1:]}", None)
        if adder is None:
            raise FbJsonError("", f"{name}.{prop}: no generated Add function")
        recorder = _SlotRecorder()
        adder(recorder, 0)
        if recorder.slot is None:
            raise FbJsonError("", f"{name}.{prop}: Add function wrote no slot")
        slots[prop] = recorder.slot
    return slots


# ---------------------------------------------------------------------------
# JSON -> object API
# ---------------------------------------------------------------------------


def from_json(
    table: str, value: Any, *, path: str = "", objects: Mapping[str, Any] | None = None
) -> Any:
    """Build the generated ``*T`` object of ``table`` from an engine-shaped dict.

    ``objects`` sets top-level fields to objects the caller already built
    (e.g. the translator's ``PricingT``): they count as present and are
    packed as given.
    """

    return _table_from_json(definition_name(table), value, path, objects or {})


def _table_from_json(
    name: str, value: Any, path: str, objects: Mapping[str, Any] | None = None
) -> Any:
    if not isinstance(value, Mapping):
        raise FbJsonError(path, f"expected an object ({_short(name)}), got {_kind(value)}")
    schema = _definition(name)
    props: dict[str, Any] = schema.get("properties", {})
    prebuilt = dict(objects or {})
    for key in prebuilt:
        if key not in props or key in value:
            raise FbJsonError(_join(path, key), f"cannot preset {key!r} on {_short(name)}")
    value = {**value, **dict.fromkeys(prebuilt, True)}
    unknown = [k for k in value if k not in props]
    if unknown:
        raise FbJsonError(
            _join(path, unknown[0]),
            f"unknown field for {_short(name)} (fields: {', '.join(props)})",
        )
    for required in schema.get("required", []):
        if value.get(required) is None:
            raise FbJsonError(_join(path, required), f"{_short(name)}.{required} is required")

    obj = _new_object(name)
    attrs = _attr_names(name)
    present: set[str] = set()
    for key, raw in value.items():
        if raw is None or (key.endswith(_TYPE_SUFFIX) and key[: -len(_TYPE_SUFFIX)] in props):
            continue
        prop = props[key]
        if key in prebuilt:
            setattr(obj, attrs[key], prebuilt[key])
            present.add(key)
            continue
        if "anyOf" in prop:
            tag = value.get(key + _TYPE_SUFFIX)
            setattr(obj, attrs[key], _union_from_json(name, key, tag, raw, _join(path, key)))
            type_attr = attrs[key + _TYPE_SUFFIX]
            setattr(obj, type_attr, _union_tag(name, key, tag, _join(path, key + _TYPE_SUFFIX)))
            present.update({key, key + _TYPE_SUFFIX})
            continue
        setattr(obj, attrs[key], _value_from_json(prop, raw, _join(path, key)))
        present.add(key)
    absent = frozenset(prop for prop in props if prop not in present)
    _install_presence(obj, name, absent)
    return obj


def _union_tag_def(table: str, key: str) -> str:
    tag_prop = _definition(table)["properties"].get(key + _TYPE_SUFFIX, {})
    ref = _ref_name(tag_prop)
    if ref is None:
        raise FbJsonError(key, f"union {key!r} has no {key}{_TYPE_SUFFIX} discriminator")
    return ref


def _union_tag(table: str, key: str, tag: Any, path: str) -> int:
    return _enum_from_json(_union_tag_def(table, key), tag, path)


def _union_from_json(table: str, key: str, tag: Any, raw: Any, path: str) -> Any:
    if tag is None:
        raise FbJsonError(path, f"{key}{_TYPE_SUFFIX} is required next to {key}")
    tag_def = _union_tag_def(table, key)
    value = _enum_from_json(tag_def, tag, path + _TYPE_SUFFIX)
    member = _enum_names(tag_def)[value]
    if member == "NONE":
        raise FbJsonError(path, f"{key}{_TYPE_SUFFIX} NONE cannot carry a value")
    return _table_from_json(f"quantra_{member}", raw, path)


def _enum_from_json(name: str, raw: Any, path: str) -> int:
    members = _enum_members(name)
    if isinstance(raw, str):
        if raw in members:
            return members[raw]
        raise FbJsonError(
            path, f"{raw!r} is not a {_short(name)} (one of {', '.join(sorted(members))})"
        )
    if isinstance(raw, int) and not isinstance(raw, bool) and raw in _enum_names(name):
        return raw
    raise FbJsonError(path, f"expected a {_short(name)} name, got {_kind(raw)}")


def _value_from_json(  # noqa: PLR0911, PLR0912 - one branch per schema type
    prop: Mapping[str, Any], raw: Any, path: str
) -> Any:
    ref = _ref_name(prop)
    if ref is not None:
        if _is_enum(ref):
            return _enum_from_json(ref, raw, path)
        return _table_from_json(ref, raw, path)
    kind = prop.get("type")
    if kind == "array":
        if not isinstance(raw, Sequence) or isinstance(raw, (str, bytes)):
            raise FbJsonError(path, f"expected an array, got {_kind(raw)}")
        item = prop.get("items", {})
        return [_value_from_json(item, v, f"{path}[{i}]") for i, v in enumerate(raw)]
    if kind == "string":
        if not isinstance(raw, str):
            raise FbJsonError(path, f"expected a string, got {_kind(raw)}")
        return raw
    if kind == "boolean":
        if not isinstance(raw, bool):
            raise FbJsonError(path, f"expected true/false, got {_kind(raw)}")
        return raw
    if kind == "integer":
        if isinstance(raw, bool) or not isinstance(raw, (int, float)) or raw != int(raw):
            raise FbJsonError(path, f"expected an integer, got {_kind(raw)}")
        value = int(raw)
        low, high = prop.get("minimum"), prop.get("maximum")
        if (low is not None and value < low) or (high is not None and value > high):
            raise FbJsonError(path, f"{value} is out of range [{low}, {high}]")
        return value
    if kind == "number":
        if isinstance(raw, bool) or not isinstance(raw, (int, float)):
            raise FbJsonError(path, f"expected a number, got {_kind(raw)}")
        return float(raw)
    raise FbJsonError(path, f"unsupported schema type {kind!r}")


def _kind(value: Any) -> str:
    if value is None:
        return "null"
    return type(value).__name__


def _join(path: str, key: str) -> str:
    return f"{path}.{key}" if path else key


# ---------------------------------------------------------------------------
# Presence-keeping pack
# ---------------------------------------------------------------------------


# Presence works with ANY builder (the per-product ``engine_io`` builders run
# ``ForceDefaults(True)``): a converted object's ``Pack`` is wrapped to publish
# "table X is being packed, these fields are absent" for its builder, and the
# generated ``X Add<Field>`` functions of a converted table are wrapped to skip
# an absent field. Children are packed (and restore the entry) before the
# parent's own ``Add`` calls, so the entry seen by an ``Add`` is always its
# own table's. Packing is synchronous, entries are keyed by the builder and
# removed in ``finally``.
_PACKING: dict[int, tuple[Any, str, frozenset[str]]] = {}


def _install_presence(obj: Any, name: str, absent: frozenset[str]) -> None:
    """Wrap ``obj.Pack`` so the table's ``Add`` functions skip ``absent`` fields."""

    _patch_adders(name)
    original = type(obj).Pack

    def pack(builder: Any) -> int:
        key = id(builder)
        previous = _PACKING.get(key)
        _PACKING[key] = (builder, name, absent)
        try:
            result: int = original(obj, builder)
        finally:
            if previous is None:
                _PACKING.pop(key, None)
            else:
                _PACKING[key] = previous
        return result

    object.__setattr__(obj, "Pack", pack)


@cache
def _patch_adders(name: str) -> None:
    module = _module(name)
    short = _short(name)
    for prop, attr in _attr_names(name).items():
        adder_name = f"{short}Add{attr[:1].upper()}{attr[1:]}"
        original = getattr(module, adder_name)
        setattr(module, adder_name, _presence_adder(original, name, prop))


def _presence_adder(original: Any, name: str, prop: str) -> Any:
    def add(builder: Any, value: Any) -> None:
        entry = _PACKING.get(id(builder))
        if entry is not None and entry[0] is builder and entry[1] == name and prop in entry[2]:
            return
        original(builder, value)

    return add


def pack(root: Any, *, initial_size: int = 4096) -> bytes:
    """Serialize a root ``*T`` object (``ForceDefaults``; converted subtrees keep presence)."""

    builder = flatbuffers.Builder(initial_size)
    builder.ForceDefaults(True)
    builder.Finish(root.Pack(builder))
    return bytes(builder.Output())


# ---------------------------------------------------------------------------
# object API -> JSON
# ---------------------------------------------------------------------------


def to_json(table: str, obj: Any) -> Any:
    """Render a ``*T`` object of ``table`` in the engine's JSON shape."""

    return _table_to_json(definition_name(table), obj)


def _table_to_json(name: str, obj: Any) -> dict[str, Any]:
    props: dict[str, Any] = _definition(name).get("properties", {})
    attrs = _attr_names(name)
    out: dict[str, Any] = {}
    for key, prop in props.items():
        if key.endswith(_TYPE_SUFFIX) and key[: -len(_TYPE_SUFFIX)] in props:
            continue
        raw = getattr(obj, attrs[key], None)
        if raw is None:
            continue
        if "anyOf" in prop:
            tag = int(getattr(obj, attrs[key + _TYPE_SUFFIX]))
            member = _enum_names(_union_tag_def(name, key)).get(tag)
            if member is None or member == "NONE":
                continue
            out[key + _TYPE_SUFFIX] = member
            out[key] = _table_to_json(f"quantra_{member}", raw)
            continue
        out[key] = _value_to_json(prop, raw)
    return out


def _value_to_json(prop: Mapping[str, Any], raw: Any) -> Any:  # noqa: PLR0911
    ref = _ref_name(prop)
    if ref is not None:
        if _is_enum(ref):
            value = int(raw)
            return _enum_names(ref).get(value, value)
        return _table_to_json(ref, raw)
    kind = prop.get("type")
    if kind == "array":
        item = prop.get("items", {})
        return [_value_to_json(item, v) for v in raw]
    if kind == "string":
        return raw.decode("utf-8") if isinstance(raw, (bytes, bytearray)) else str(raw)
    if kind == "boolean":
        return bool(raw)
    if kind == "integer":
        return int(raw)
    if kind == "number":
        return float(raw)
    return raw


def decode(table: str, buf: bytes) -> dict[str, Any]:
    """Decode a finished FlatBuffers buffer of ``table`` to the engine JSON shape.

    Reads the buffer through the generated reader and keeps PRESENCE: a field
    the engine did not write is absent from the result (the object API would
    report its schema default instead). That matters beyond cosmetics: a
    surface ``/calibrate-vol-surface`` returns must be sent back exactly as
    returned, and the engine rejects e.g. an SVI payload whose ``base.shape``
    is present.
    """

    name = definition_name(table)
    reader = getattr(_module(name), _short(name)).GetRootAs(bytearray(buf), 0)
    return _reader_to_json(name, reader)


def _accessor(name: str, prop: str) -> str:
    attr = _attr_names(name)[prop]
    return attr[:1].upper() + attr[1:]


def _reader_to_json(name: str, reader: Any) -> dict[str, Any]:
    props: dict[str, Any] = _definition(name).get("properties", {})
    slots = _slots(name)
    tab = reader._tab
    out: dict[str, Any] = {}
    for key, prop in props.items():
        if key.endswith(_TYPE_SUFFIX) and key[: -len(_TYPE_SUFFIX)] in props:
            continue
        if tab.Offset(4 + 2 * slots[key]) == 0:
            continue
        getter = getattr(reader, _accessor(name, key))
        if "anyOf" in prop:
            tag = int(getattr(reader, _accessor(name, key + _TYPE_SUFFIX))())
            member = _enum_names(_union_tag_def(name, key)).get(tag)
            if member is None or member == "NONE":
                continue
            table = getter()
            member_def = f"quantra_{member}"
            child = getattr(_module(member_def), _short(member_def))()
            child.Init(table.Bytes, table.Pos)
            out[key + _TYPE_SUFFIX] = member
            out[key] = _reader_to_json(member_def, child)
            continue
        if prop.get("type") == "array":
            length = getattr(reader, f"{_accessor(name, key)}Length")()
            item = prop.get("items", {})
            out[key] = [_reader_value(item, getter(i)) for i in range(length)]
            continue
        out[key] = _reader_value(prop, getter())
    return out


def _reader_value(prop: Mapping[str, Any], raw: Any) -> Any:
    ref = _ref_name(prop)
    if ref is not None:
        if _is_enum(ref):
            value = int(raw)
            return _enum_names(ref).get(value, value)
        return _reader_to_json(ref, raw)
    return _scalar_to_json(prop.get("type"), raw)


def _scalar_to_json(kind: Any, raw: Any) -> Any:
    if kind == "string":
        return raw.decode("utf-8") if isinstance(raw, (bytes, bytearray)) else str(raw)
    if kind == "boolean":
        return bool(raw)
    if kind == "integer":
        return int(raw)
    if kind == "number":
        return float(raw)
    return raw


__all__ = [
    "FbJsonError",
    "decode",
    "definition_name",
    "from_json",
    "pack",
    "to_json",
]
