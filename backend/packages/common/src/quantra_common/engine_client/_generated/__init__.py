"""Python bindings generated from the Quantra pricing engine's FlatBuffers schema.

The modules under ``quantra/`` are produced by ``flatc --python`` from the
engine's ``flatbuffers/fbs/*.fbs`` schema (engine v0.16.11,
https://github.com/joseprupi/quantraserver). They are generated code: do not
edit them by hand; regenerate with ``backend/scripts/regen_engine_bindings.sh``
when the engine schema changes. The script also rewrites the internal imports
from ``quantra.X`` to ``quantra_common.engine_client._generated.quantra.X`` so
the bindings are ordinary modules of this package.

``engine_json_schema.py`` is the engine's JSON schema
(``flatbuffers/json/*.schema.json``) at the same version, merged into one
dict by ``backend/scripts/vendor_engine_json_schema.py``; ``fb_json`` uses it
to convert between the engine's JSON shape and these bindings. Re-vendor it
whenever the bindings are regenerated.

Licence: the schema these files are generated from is part of the Quantra
engine, distributed under the BSD 3-Clause licence; the generated files keep
that licence (see the repository's third-party notices).
"""
