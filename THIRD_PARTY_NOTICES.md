# Third-party notices

Quantra is licensed under the BSD 3-Clause licence (see `LICENSE`). This
repository and the images built from it also contain
the third-party material listed below, each under its own licence. Library
dependencies installed by `uv` (backend) and `npm` (portal) are not
redistributed in this repository; their licences ship with each package
inside the built images. They are under permissive licences (MIT, BSD,
Apache-2.0, ISC, 0BSD, BlueOak-1.0.0, Zlib, PSF, MPL-2.0, the QuantLib
licence, and CC-BY-4.0 for the browser-support data used at build time);
none is a GPL-family licence.

## 1. Quantra pricing engine: generated bindings, schema and example fixtures

Files:
- `backend/packages/common/src/quantra_common/engine_client/_generated/**`
  (FlatBuffers bindings and the engine JSON schema, generated from the
  engine's schema files)
- `backend/services/orchestrator/src/quantra_orchestrator/_vendor/quantra_client/**`
  (the engine's Python client, `clients/python/quantra_client/`
  `__init__.py`, `client.py`, `batch.py`, `blocks.py` and `_schema.py`, copied
  at engine tag `v0.17.5`
  by `backend/tools/regen_engine_bindings.sh`; each file carries a header
  naming the tag and the source path, the one scripted change points its
  bindings imports (incl. `importlib.import_module('quantra.X')`) at the
  generated bindings above; the engine licence is
  next to them in `LICENSE`, the tag, commit and file checksums in
  `VENDORED.json`)
- `backend/services/orchestrator/tests/fixtures/equity_vol/*.json` and
  `frontend/src/pages/market-data/vol-workbench/equity/fixtures/*.json`
  (synthetic example data from the engine's `examples/data`)

Source: https://github.com/joseprupi/quantraserver. Licence: BSD 3-Clause.

```
Copyright (c) the quantraserver authors. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

    Redistributions of source code must retain the above copyright notice,
    this list of conditions and the following disclaimer.

    Redistributions in binary form must reproduce the above copyright notice,
    this list of conditions and the following disclaimer in the documentation
    and/or other materials provided with the distribution.

    Neither the names of the copyright holders nor the names of quantra
    and its contributors may be used to endorse or promote products
    derived from this software without specific prior written permission.


THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDERS OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.```

## 2. QuantLib: published test data

Files: `backend/services/orchestrator/src/quantra_orchestrator/data/option_sheets/andreasen_huge_2010.json`
and `dax_sepp_2002.json`, and the scripts that rebuild them. The implied
volatility tables come from QuantLib's test suite
(`test-suite/andreasenhugevolatilityinterpl.cpp`, `test-suite/hestonmodel.cpp`),
which reproduce published data: J. Andreasen and B. Huge (2010),
"Volatility Interpolation", https://ssrn.com/abstract=1694972; and the DAX
option data (November 2002) of A. Sepp, "Pricing European-Style Options under
Jump Diffusion Processes with Stochastic Volatility: Applications of Fourier
Transform". The orchestrator image also installs the QuantLib
Python package under the same licence.

Source: https://www.quantlib.org. Licence: the QuantLib licence (modified BSD).
Copyright (C) 2000-2025 the QuantLib copyright holders, listed in
https://github.com/lballabio/QuantLib/blob/master/LICENSE.TXT
(`andreasenhugevolatilityinterpl.cpp`: Copyright (C) 2017, 2018 Klaus
Spanderen).

```
Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

    Redistributions of source code must retain the above copyright notice,
    this list of conditions and the following disclaimer.

    Redistributions in binary form must reproduce the above copyright notice,
    this list of conditions and the following disclaimer in the documentation
    and/or other materials provided with the distribution.

    Neither the names of the copyright holders nor the names of the QuantLib
    Group and its contributors may be used to endorse or promote products
    derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND
CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES,
INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDERS OR
CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF
USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED
AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT
LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN
ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.
```

## 3. Fonts

Files: `frontend/public/fonts/*.woff2` (latin and latin-ext subsets).

- Outfit: Copyright 2021 The Outfit Project Authors
  (https://github.com/Outfitio/Outfit-Fonts)
- JetBrains Mono: Copyright 2020 The JetBrains Mono Project Authors
  (https://github.com/JetBrains/JetBrainsMono)

Licence: SIL Open Font License 1.1, full text in
`frontend/public/fonts/OFL-1.1.txt` (also served with the portal).

## 4. Code of Conduct

`CODE_OF_CONDUCT.md` is adapted from the Contributor Covenant, version 2.1
(https://www.contributor-covenant.org), licensed under CC BY 4.0.
