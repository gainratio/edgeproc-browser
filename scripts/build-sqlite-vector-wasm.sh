#!/bin/sh
set -eu

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
WORK=$(mktemp -d "${TMPDIR:-/tmp}/edgeproc-sqlite-vector.XXXXXX")
trap 'rm -rf "$WORK"' EXIT INT TERM

SQLITE_URL=https://www.sqlite.org/2026/sqlite-src-3550000.zip
SQLITE_SHA3=1f452f4ec87773effe57e6cb21a437383b90837d4ad68873de3cecca3c193f0f
VECTOR_COMMIT=00c2ccece3687380c4ceff14b15d033573ee5c89
# emscripten/emsdk:7.0.5 (2026-12-11), multi-arch manifest-list digest.
EMSDK_IMAGE=emscripten/emsdk@sha256:b65cf3fb6a6737d45401458342164e1e5a1f20b5917bc4dc6c445bae6a0f10c1
# Emscripten 7.0.5's default incoming Module API plus wasmBinary, which 6.0.2
# dropped from the default; the Node entry passes the wasm bytes through it.
INCOMING_MODULE_JS_API=ENVIRONMENT,arguments,canvas,dynamicLibraries,elementPointerLock,instantiateWasm,locateFile,monitorRunDependencies,noExitRuntime,noInitialRun,onAbort,onExit,onRuntimeInitialized,postRun,preInit,preRun,print,printErr,setStatus,statusMessage,stderr,stdin,stdout,thisProgram,wasm,websocket,wasmBinary
JS_SHA256=58c482ed2f7cdeae54c05695e234e0f141475457ca47dd71213068e2ad641c8c
WASM_SHA256=69fa92880e27393036d200aaa9962708aeb3f3dc5fb32398d99c8cc591eecd75
OPFS_PROXY_SHA256=72262ee70b64c574ee549dcee4b93d45ef0a894026e50cb1beb8ad72614b98fd
# After the local patch set (src/vector/sqlite/assets/README.md, "Local patches").
PATCHED_JS_SHA256=e865c9d0f6ea7f2b7d3cfbea643b6ace4a8a948fc6b31113cb729a4ee202771f
PATCHED_OPFS_PROXY_SHA256=94a0f58ad35924c377151da51264b2f699cf65d374dacbf401a2f0ed56d284e0

curl --fail --location --silent --show-error "$SQLITE_URL" \
	--output "$WORK/sqlite-src.zip"
ACTUAL_SQLITE_SHA3=$(openssl dgst -sha3-256 "$WORK/sqlite-src.zip" | awk '{print $NF}')
test "$ACTUAL_SQLITE_SHA3" = "$SQLITE_SHA3"
unzip -q "$WORK/sqlite-src.zip" -d "$WORK"

git clone --quiet https://github.com/sqliteai/sqlite-vector.git "$WORK/sqlite-vector"
git -C "$WORK/sqlite-vector" checkout --quiet "$VECTOR_COMMIT"
test "$(git -C "$WORK/sqlite-vector" rev-parse HEAD)" = "$VECTOR_COMMIT"

cat > "$WORK/sqlite-src-3550000/ext/wasm/sqlite3_vector_wasm_init.c" <<'EOF'
#include "sqlite3.h"
#include "sqlite-vector.h"

int sqlite3_wasm_extra_init(const char *unused) {
  (void)unused;
  return sqlite3_auto_extension((void (*)(void))sqlite3_vector_init);
}
EOF

docker run --rm --platform linux/amd64 \
	-v "$WORK:/work" \
	-e INCOMING_MODULE_JS_API="$INCOMING_MODULE_JS_API" \
	"$EMSDK_IMAGE" \
	sh -ec '
		# SQLite runs wasm-opt with --all-features; binaryen 133 then emits
		# the compact-imports encoding (import kind 0x7f) that no shipping
		# browser compiles. Appending the opt-out keeps the MVP import section.
		printf "#!/bin/sh\nexec /emsdk/upstream/bin/wasm-opt \"\$@\" --disable-compact-imports\n" \
			> /work/wasm-opt
		chmod +x /work/wasm-opt
		cd /work/sqlite-src-3550000
		./configure --with-emsdk=/emsdk --disable-tcl
		make -j2 sqlite3.c
		cd ext/wasm
		make clean
		make -j2 emcc_opt=-Oz \
			bin.wasm-strip=/emsdk/upstream/bin/llvm-strip \
			bin.wasm-opt=/work/wasm-opt \
			"emcc.flags.vanilla=-sINCOMING_MODULE_JS_API=$INCOMING_MODULE_JS_API" \
			"emcc.flags.bundler=-sINCOMING_MODULE_JS_API=$INCOMING_MODULE_JS_API" \
			"sqlite3_wasm_extra_init.c=sqlite3_vector_wasm_init.c /work/sqlite-vector/src/sqlite-vector.c /work/sqlite-vector/src/distance-cpu.c" \
			"cflags.wasm_extra_init=-DSQLITE_WASM_EXTRA_INIT -DSQLITE_CORE -include strings.h -I/work/sqlite-vector/src -I/work/sqlite-vector/libs" \
			b-bundler
	'

OUT=$WORK/sqlite-src-3550000/ext/wasm/jswasm
# SQLite's bundler target leaves the wasm beside the build, not in jswasm/.
WASM_OUT=$WORK/sqlite-src-3550000/ext/wasm/jswasm/bundler/sqlite3-bundler-friendly.wasm
test "$(openssl dgst -sha256 "$OUT/sqlite3-bundler-friendly.mjs" | awk '{print $NF}')" = "$JS_SHA256"
test "$(openssl dgst -sha256 "$WASM_OUT" | awk '{print $NF}')" = "$WASM_SHA256"
test "$(openssl dgst -sha256 "$OUT/sqlite3-opfs-async-proxy.js" | awk '{print $NF}')" = "$OPFS_PROXY_SHA256"

install -m 0644 "$OUT/sqlite3-bundler-friendly.mjs" \
	"$ROOT/src/vector/sqlite/assets/sqlite3.mjs"
install -m 0644 "$WASM_OUT" \
	"$ROOT/src/vector/sqlite/assets/sqlite3.wasm"
install -m 0644 "$OUT/sqlite3-opfs-async-proxy.js" \
	"$ROOT/src/vector/sqlite/assets/sqlite3-opfs-async-proxy.js"

# Local patches: the OPFS async proxy is spawned inline (no network fetch) and
# the installer's zombie timer guards only the Worker load, not OPFS init.
# SQLite 3.55.0 includes the sahpool backports this script previously applied
# (0002-0005); they were dropped when the pin moved to 3.55.0.
for patch in "$ROOT"/scripts/sqlite-wasm-patches/*.patch; do
	git -C "$ROOT" apply --whitespace=nowarn "$patch"
done
test "$(openssl dgst -sha256 "$ROOT/src/vector/sqlite/assets/sqlite3.mjs" | awk '{print $NF}')" = "$PATCHED_JS_SHA256"
test "$(openssl dgst -sha256 "$ROOT/src/vector/sqlite/assets/sqlite3-opfs-async-proxy.js" | awk '{print $NF}')" = "$PATCHED_OPFS_PROXY_SHA256"
node "$ROOT/scripts/generate-opfs-proxy-source.mjs"

echo "Rebuilt the pinned SQLite + sqlite-vector browser runtime."
