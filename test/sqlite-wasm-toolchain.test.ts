import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const SCRIPT = readFileSync(
	join(ROOT, "scripts", "build-sqlite-vector-wasm.sh"),
	"utf8",
);
const ASSETS_README = readFileSync(
	join(ROOT, "src", "vector", "sqlite", "assets", "README.md"),
	"utf8",
);

// emscripten/emsdk:7.0.5 multi-arch manifest list.
const EMSDK_7_0_5 =
	"emscripten/emsdk@sha256:b65cf3fb6a6737d45401458342164e1e5a1f20b5917bc4dc6c445bae6a0f10c1";

describe("SQLite WASM toolchain pin", () => {
	it("builds with the digest-pinned Emscripten 7.0.5 image", () => {
		expect(SCRIPT).toContain(`EMSDK_IMAGE=${EMSDK_7_0_5}\n`);
	});

	it("documents the same Emscripten version and digest it builds with", () => {
		expect(ASSETS_README).toContain(
			`| Emscripten | 7.0.5 | image \`${EMSDK_7_0_5}\` |`,
		);
	});

	// SQLite's build runs wasm-opt with --all-features. Binaryen 134 (emsdk
	// 7.x) then emits the compact-imports encoding (import kind 0x7f), which
	// no shipping browser can compile. The flag must come after --all-features.
	it("keeps the compact-imports encoding out of sqlite3.wasm", () => {
		expect(SCRIPT).toMatch(
			/exec \/emsdk\/upstream\/bin\/wasm-opt \\"\\\$@\\" --disable-compact-imports/,
		);
		expect(SCRIPT).toContain("bin.wasm-opt=/work/wasm-opt");
	});

	// Emscripten 6.0.2+ dropped wasmBinary from the default incoming Module
	// API. The Node entry (src/vector/sqlite/node.ts) and sqlite3.d.mts hand
	// the loader wasmBinary, so the build must opt back in for both outputs.
	it("keeps Module.wasmBinary in the loader's incoming API", () => {
		for (const build of ["vanilla", "bundler"]) {
			expect(SCRIPT).toContain(
				`"emcc.flags.${build}=-sINCOMING_MODULE_JS_API=$INCOMING_MODULE_JS_API"`,
			);
		}
		expect(SCRIPT).toMatch(/^INCOMING_MODULE_JS_API=.*\bwasmBinary\b/m);
	});

	it("strips with the image's own llvm-strip, not an apt-installed wabt", () => {
		expect(SCRIPT).toContain("bin.wasm-strip=/emsdk/upstream/bin/llvm-strip");
		expect(SCRIPT).not.toMatch(/apt-get/);
	});
});
