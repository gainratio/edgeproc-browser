# Minimal SQLite + sqlite-vector browser runtime

These runtime files are shared by `@gainratio/browser/vector/sqlite` and
`@gainratio/browser/sqlite`:

- `sqlite3.mjs`: the official SQLite bundler-friendly JavaScript loader.
- `sqlite3.wasm`: SQLite 3.55.0 with only sqlite-vector 1.2.0 statically linked.
- `sqlite3-opfs-async-proxy.js`: SQLite's official OPFS proxy used by the
  multi-tab `opfs-wl` VFS. The vector adapter continues using its SAH pool.

The build intentionally excludes SQLiteAI sync, memory, and network modules. It
also excludes the stock SQLiteAI WASM bundle. `scripts/build-sqlite-vector-wasm.sh`
reproduces all three files with a digest-pinned Emscripten image.

## Pinned sources

| Input | Pin | Integrity |
| --- | --- | --- |
| SQLite | `sqlite-src-3550000.zip` (3.55.0) | SHA3-256 `1f452f4ec87773effe57e6cb21a437383b90837d4ad68873de3cecca3c193f0f` |
| sqlite-vector | commit `00c2ccece3687380c4ceff14b15d033573ee5c89` (1.2.0) | Git object ID |
| Emscripten | 7.0.5 | image `emscripten/emsdk@sha256:b65cf3fb6a6737d45401458342164e1e5a1f20b5917bc4dc6c445bae6a0f10c1` |

The build strips with the image's own `llvm-strip` (no apt packages, so the
image digest pins the whole toolchain). SQLite's makefile runs `wasm-opt
--all-features`; under Binaryen 133 that turns on the compact-imports
encoding (import kind `0x7f`), which no shipping browser can compile, so the
script appends `--disable-compact-imports`.

Emscripten 6.0.2 dropped `wasmBinary` from the loader's default incoming
Module API; the script passes `-sINCOMING_MODULE_JS_API` with the 7.0.5
default list plus `wasmBinary`, because the Node entry hands the loader the
wasm bytes that way.

### Build flags measured and left off (2026-10-04)

Measured on 720 x 384 (edge-reco) and 31,348 x 384 (aml-filter) synthetic
unit vectors with `vector_full_scan`, plus an FTS5 prefix `MATCH`, in
Playwright Chromium, Firefox and WebKit:

- **WASM SIMD (`-msimd128`)**: sqlite-vector's `distance-cpu.c` has scalar
  kernels only (its SIMD kernels are x86 SSE/AVX and ARM NEON files that
  this build does not compile), so SIMD only enables autovectorisation. It
  was 5-20% slower in Chromium and WebKit.
- **Relaxed SIMD (`-mrelaxed-simd`)**: byte-identical to the SIMD build; the
  compiler emits no relaxed instructions for this code.
- **`-O3`**: +79% wasm size (1.67 MB) for under 6% in Chromium and none in
  WebKit.
- **`-flto`**: 0.2% smaller, no measurable speed change.
- **Native WASM exceptions**: not applicable; SQLite is C with no
  `setjmp`/`longjmp` or C++ exceptions.

## Local patches

One patch in `scripts/sqlite-wasm-patches/` sits on top of the pinned upstream
files; the build script applies it after the Emscripten build, so the table
below lists the patched outputs.

SQLite 3.55.0 contains the four `opfs-sahpool` fixes this repository used to
backport as patches 0002-0005: check-ins
[ea1d55e202e6e](https://sqlite.org/src/info/ea1d55e202e6e),
[9e2caaa382](https://sqlite.org/src/info/9e2caaa382),
[c9dd4d88e4](https://sqlite.org/src/info/c9dd4d88e4) and
[ad1bbfc2bd](https://sqlite.org/src/info/ad1bbfc2bd). Those patches and their
`PATCHED_*_SHA256` checks were removed when the pin moved to 3.55.0. The
crash-recovery, locking, contention and pool-preservation proofs in
`src/sql/sahpool.test.ts`, `src/sql/sahpoolLocking.test.ts` and
`test/browser/hot-journal.spec.ts` now exercise the upstream code.

### 0001: the OPFS async proxy is inline and reports itself alive

`0001-opfs-async-proxy-inline-and-alive.patch`.

Why: `sqlite3.mjs` installs its `opfs` and `opfs-wl` VFSes by spawning
`sqlite3-opfs-async-proxy.js` as a nested Worker and gives that spawn 4 s (its
"zombie timer", a workaround for a Worker load that fails without resolving or
rejecting). Spawned from a URL that is a network fetch; on slow 4G under an
8-way chunk sync it lost the race, both VFSes were skipped with a console
warning, and `@gainratio/browser/sqlite` could not open its durable store.

1. `sqlite3.mjs`: honour `sqlite3ApiConfig.opfsProxyUri` (upstream's documented
   client-config hook) as the proxy Worker's URI, passing the VFS name as the
   Worker's `name`; fall back to the networked spawn if the browser refuses it.
2. `sqlite3.mjs` + proxy: the proxy posts `opfs-async-alive` as soon as it runs
   and the installer clears the zombie timer on it, so a slow OPFS root (a busy
   low-end device, or OPFS contended by other work) is waited on rather than
   mistaken for a dead Worker.
3. proxy: reads the VFS name from `globalThis.name` when the URL carries none
   (a Blob URL has no query string), and posts `opfs-unavailable` with the
   reason when `navigator.storage.getDirectory()` rejects. Upstream only logged
   that and left the zombie timer to fail the install 4 s later.

`opfsAsyncProxySource.ts` is generated from the patched proxy by
`scripts/generate-opfs-proxy-source.mjs`; both SQLite Workers hand it to the
loader as a same-origin Blob URL (`../opfsAsyncProxy.ts`). The Chromium proofs
are in `test/browser/opfs-install.spec.ts`.

## Expected outputs

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| `sqlite3.mjs` | 849,401 | `e865c9d0f6ea7f2b7d3cfbea643b6ace4a8a948fc6b31113cb729a4ee202771f` |
| `sqlite3.wasm` | 959,271 | `69fa92880e27393036d200aaa9962708aeb3f3dc5fb32398d99c8cc591eecd75` |
| `sqlite3-opfs-async-proxy.js` | 42,691 | `94a0f58ad35924c377151da51264b2f699cf65d374dacbf401a2f0ed56d284e0` |

SQLite is public domain; its blessing/license text is preserved in
`LICENSE.sqlite.md`. sqlite-vector 1.2.0 is Apache-2.0; its license is preserved
in `LICENSE.sqlite-vector.md`. `THIRD_PARTY_NOTICES.md` preserves the notices
for FP16, Emscripten, and the linked musl runtime.
