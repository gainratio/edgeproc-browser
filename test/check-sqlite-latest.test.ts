// @vitest-environment node
//
// scripts/check-sqlite-latest.mjs is the weekly watchdog for the two native
// pins in scripts/build-sqlite-vector-wasm.sh. These tests cover its parsing,
// its comparison and its issue upsert with no network: every upstream response
// is a fixture, and the GitHub API is a recording fake.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
	assess,
	compareVersions,
	githubHeaders,
	ISSUE_TITLE,
	latestVector,
	parseBackports,
	parseEmsdkTags,
	parsePinned,
	parseSqliteDownloadPage,
	upsertIssue,
	versionFromSrcName,
} from "../scripts/check-sqlite-latest.mjs";

const BUILD_SCRIPT = readFileSync(
	fileURLToPath(
		new URL("../scripts/build-sqlite-vector-wasm.sh", import.meta.url),
	),
	"utf8",
);

const SHA3_A = "a".repeat(64);
const COMMIT_PINNED = "00c2ccece3687380c4ceff14b15d033573ee5c89";
const COMMIT_NEW = "1".repeat(40);

/** The shape sqlite.org ships: a CSV block inside an HTML comment. */
function downloadPage(rows: readonly string[]): string {
	return [
		"<html><body>",
		"<!-- Download product data for scripts to read",
		"PRODUCT,VERSION,RELATIVE-URL,SIZE-IN-BYTES,SHA3-HASH",
		...rows,
		"-->",
		"</body></html>",
	].join("\n");
}

const SRC_ROW = (code: string, version: string, sha3 = SHA3_A): string =>
	`PRODUCT,${version},2026/sqlite-src-${code}.zip,14557315,${sha3}`;

const DIGEST_PINNED = `sha256:${"d".repeat(64)}`;
const DIGEST_NEW = `sha256:${"e".repeat(64)}`;

const PINNED = {
	sqliteUrl: "https://www.sqlite.org/2026/sqlite-src-3550000.zip",
	sqliteVersion: "3.55.0",
	sqliteSha3: SHA3_A,
	vectorCommit: COMMIT_PINNED,
	emsdkDigest: DIGEST_PINNED,
};

const EMSDK_CURRENT = {
	tag: "7.0.5",
	digest: DIGEST_PINNED,
	pinnedTag: "7.0.5",
};

describe("versionFromSrcName", () => {
	it.each([
		["sqlite-src-3530400.zip", "3.53.4"],
		["sqlite-src-3540000.zip", "3.54.0"],
		["sqlite-src-3530401.zip", "3.53.4.1"],
		["sqlite-src-4000000.zip", "4.0.0"],
	])("decodes %s as %s", (name, version) => {
		expect(versionFromSrcName(name)).toBe(version);
	});

	it("refuses a name that is not a source archive", () => {
		expect(() => versionFromSrcName("sqlite-amalgamation-3530400.zip")).toThrow(
			/sqlite-src/,
		);
	});
});

describe("compareVersions", () => {
	it.each([
		["3.53.4", "3.54.0", -1, "behind"],
		["3.53.4", "3.53.4", 0, "equal"],
		["3.54.0", "3.53.4", 1, "ahead"],
		["3.53.4", "3.53.4.1", -1, "behind by a patch-of-patch"],
		["3.9.0", "3.10.0", -1, "numeric, not lexical"],
		["1.1.2", "v1.1.3", -1, "tolerates a v prefix"],
	])("compares %s with %s as %i (%s)", (a, b, expected) => {
		expect(compareVersions(a, b)).toBe(expected);
	});

	it.each(["", "3.53", "3.x.4", "latest"])("refuses malformed %j", (bad) => {
		expect(() => compareVersions(bad, "3.53.4")).toThrow(/version/i);
	});
});

describe("parseSqliteDownloadPage", () => {
	it("reads the source archive row from the CSV comment block", () => {
		const page = downloadPage([
			"PRODUCT,2026-07-31 22:45 UTC,snapshot/sqlite-snapshot-202607312245.tar.gz,3312178,ffff",
			SRC_ROW("3540000", "3.54.0"),
			`PRODUCT,3.54.0,2026/sqlite-amalgamation-3540000.zip,2946650,${"b".repeat(64)}`,
		]);
		expect(parseSqliteDownloadPage(page)).toEqual({
			version: "3.54.0",
			url: "https://www.sqlite.org/2026/sqlite-src-3540000.zip",
			sha3: SHA3_A,
		});
	});

	it("fails closed when the CSV header is gone", () => {
		expect(() => parseSqliteDownloadPage("<html>maintenance</html>")).toThrow(
			/format changed/,
		);
	});

	it("fails closed when no sqlite-src row is listed", () => {
		const page = downloadPage([
			`PRODUCT,3.54.0,2026/sqlite-amalgamation-3540000.zip,1,${SHA3_A}`,
		]);
		expect(() => parseSqliteDownloadPage(page)).toThrow(/sqlite-src/);
	});

	it("fails closed when the SHA3 column is not a SHA3-256 digest", () => {
		const page = downloadPage([SRC_ROW("3540000", "3.54.0", "not-a-hash")]);
		expect(() => parseSqliteDownloadPage(page)).toThrow(/SHA3/);
	});

	it("fails closed when the VERSION column disagrees with the file name", () => {
		const page = downloadPage([SRC_ROW("3540000", "3.53.9")]);
		expect(() => parseSqliteDownloadPage(page)).toThrow(/disagrees/);
	});
});

describe("parsePinned", () => {
	it("reads the real build script's pins", () => {
		const pinned = parsePinned(BUILD_SCRIPT);
		expect(pinned.sqliteUrl).toMatch(
			/^https:\/\/www\.sqlite\.org\/\d{4}\/sqlite-src-\d{7}\.zip$/,
		);
		expect(pinned.sqliteVersion).toMatch(/^\d+\.\d+\.\d+/);
		expect(pinned.sqliteSha3).toMatch(/^[0-9a-f]{64}$/);
		expect(pinned.vectorCommit).toMatch(/^[0-9a-f]{40}$/);
		expect(pinned.emsdkDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
	});

	it("fails closed when EMSDK_IMAGE is a tag, not a digest", () => {
		const script = BUILD_SCRIPT.replace(
			/^EMSDK_IMAGE=.*$/m,
			"EMSDK_IMAGE=emscripten/emsdk:latest",
		);
		expect(() => parsePinned(script)).toThrow(/EMSDK_IMAGE/);
	});

	it("fails closed when a pin is missing", () => {
		expect(() =>
			parsePinned(
				"SQLITE_URL=https://www.sqlite.org/2026/sqlite-src-3530400.zip",
			),
		).toThrow(/SQLITE_SHA3/);
	});
});

describe("parseEmsdkTags", () => {
	const tag = (name: string, digest: string) => ({ name, digest });

	it("picks the highest plain x.y.z tag, numerically, and names the pinned digest", () => {
		const page = {
			results: [
				tag("latest", DIGEST_NEW),
				tag("6.0.11-arm64", `sha256:${"f".repeat(64)}`),
				tag("6.0.9", DIGEST_PINNED),
				tag("6.0.11", DIGEST_NEW),
				tag("6.0.10", `sha256:${"0".repeat(64)}`),
			],
		};
		expect(parseEmsdkTags(page, DIGEST_PINNED)).toEqual({
			tag: "6.0.11",
			digest: DIGEST_NEW,
			pinnedTag: "6.0.9",
		});
	});

	it("reports an unlisted pinned digest as unknown rather than guessing", () => {
		const page = { results: [tag("6.0.11", DIGEST_NEW)] };
		expect(parseEmsdkTags(page, DIGEST_PINNED).pinnedTag).toBe("unknown");
	});

	it.each([
		["no results array", { detail: "rate limited" }],
		["no release tags", { results: [tag("latest", DIGEST_NEW)] }],
		["a release tag without a digest", { results: [{ name: "6.0.11" }] }],
	])("fails closed on %s", (_label, page) => {
		expect(() => parseEmsdkTags(page, DIGEST_PINNED)).toThrow(/emsdk/);
	});
});

describe("assess", () => {
	const latestVector = { tag: "1.2.0", commit: COMMIT_PINNED };

	it("is current when both pins equal upstream", () => {
		const result = assess(PINNED, {
			sqlite: { version: "3.55.0", url: PINNED.sqliteUrl, sha3: SHA3_A },
			vector: latestVector,
			emsdk: EMSDK_CURRENT,
		});
		expect(result.behind).toBe(false);
	});

	it("is current when the pin is AHEAD of the download page", () => {
		const result = assess(PINNED, {
			sqlite: { version: "3.54.0", url: "u", sha3: SHA3_A },
			vector: latestVector,
			emsdk: EMSDK_CURRENT,
		});
		expect(result.behind).toBe(false);
	});

	it("is behind on a newer SQLite, and the body names the new URL and SHA3", () => {
		const sha3 = "c".repeat(64);
		const url = "https://www.sqlite.org/2026/sqlite-src-3560000.zip";
		const result = assess(PINNED, {
			sqlite: { version: "3.56.0", url, sha3 },
			vector: latestVector,
			emsdk: EMSDK_CURRENT,
		});
		expect(result.behind).toBe(true);
		expect(result.body).toContain("3.55.0");
		expect(result.body).toContain("3.56.0");
		expect(result.body).toContain(url);
		expect(result.body).toContain(sha3);
	});

	it("is behind when the latest sqlite-vector release is another commit", () => {
		const result = assess(PINNED, {
			sqlite: { version: "3.55.0", url: PINNED.sqliteUrl, sha3: SHA3_A },
			vector: { tag: "1.3.0", commit: COMMIT_NEW },
			emsdk: EMSDK_CURRENT,
		});
		expect(result.behind).toBe(true);
		expect(result.body).toContain("1.3.0");
		expect(result.body).toContain(COMMIT_NEW);
	});
});

it("assess is behind when the latest emsdk release has another digest", () => {
	const result = assess(PINNED, {
		sqlite: { version: "3.55.0", url: PINNED.sqliteUrl, sha3: SHA3_A },
		vector: { tag: "1.2.0", commit: COMMIT_PINNED },
		emsdk: { tag: "7.0.6", digest: DIGEST_NEW, pinnedTag: "7.0.5" },
	});
	expect(result.behind).toBe(true);
	expect(result.body).toContain("7.0.6");
	expect(result.body).toContain(`emscripten/emsdk@${DIGEST_NEW}`);
});

const PATCHES_DIR = new URL("../scripts/sqlite-wasm-patches/", import.meta.url);
const BACKPORT_PATCH = "0002-sahpool-check-reserved-lock.patch";
const BACKPORT = { patch: BACKPORT_PATCH, checkIn: "ea1d55e202e6e" };
const backportHeader = (checkIn: string): string =>
	`Backport of SQLite check-in ${checkIn} (trunk), "Fix the OPFS SAHPool VFS"\n\n`;

describe("local upstream backports", () => {
	it.each([
		["0002-sahpool-check-reserved-lock.patch", "ea1d55e202e6e"],
		["0003-sahpool-lock-table.patch", "9e2caaa382"],
		["0004-sahpool-xsleep-noop.patch", "c9dd4d88e4"],
		["0005-sahpool-preserve-on-init-failure.patch", "ad1bbfc2bd"],
	])(
		"reads %s's upstream check-in, so its weekly issue names it too",
		(name, checkIn) => {
			expect(parseBackports([{ name, text: backportHeader(checkIn) }])).toEqual(
				[{ patch: name, checkIn }],
			);
		},
	);

	it("ignores a local patch that is not an upstream backport", () => {
		const name = "0001-opfs-async-proxy-inline-and-alive.patch";
		const text = readFileSync(new URL(name, PATCHES_DIR), "utf8");
		expect(parseBackports([{ name, text }])).toEqual([]);
	});

	it("tells a newer SQLite's issue to drop the backport once it is included", () => {
		const result = assess(
			PINNED,
			{
				sqlite: { version: "3.55.1", url: "u", sha3: SHA3_A },
				vector: { tag: "1.2.0", commit: COMMIT_PINNED },
				emsdk: EMSDK_CURRENT,
			},
			[BACKPORT],
		);
		expect(result.behind).toBe(true);
		expect(result.body).toContain(BACKPORT_PATCH);
		expect(result.body).toContain("https://sqlite.org/src/info/ea1d55e202e6e");
		expect(result.body).toMatch(/drop|delete/i);
	});

	it("does not open an issue for a backport alone while SQLite is current", () => {
		const result = assess(
			PINNED,
			{
				sqlite: { version: "3.55.0", url: PINNED.sqliteUrl, sha3: SHA3_A },
				vector: { tag: "1.2.0", commit: COMMIT_PINNED },
				emsdk: EMSDK_CURRENT,
			},
			[BACKPORT],
		);
		expect(result.behind).toBe(false);
	});
});

describe("githubHeaders", () => {
	it("authenticates with a token when one is available", () => {
		expect(githubHeaders("t0k")).toEqual({
			accept: "application/vnd.github+json",
			authorization: "Bearer t0k",
		});
	});

	it.each([undefined, ""])(
		"leaves the request unauthenticated for %j",
		(token) => {
			expect(githubHeaders(token)).toEqual({
				accept: "application/vnd.github+json",
			});
		},
	);
});

describe("latestVector", () => {
	const release = (tag: string) =>
		new Response(JSON.stringify({ tag_name: tag }), { status: 200 });
	const commit = (sha: string) =>
		new Response(JSON.stringify({ sha }), { status: 200 });

	it("sends GITHUB_TOKEN on both release and commit reads", async () => {
		const seen: { url: string; headers: Record<string, string> }[] = [];
		const fetchImpl = async (
			url: string,
			init: { headers?: Record<string, string> } = {},
		) => {
			seen.push({ url, headers: init.headers ?? {} });
			return url.endsWith("/releases/latest")
				? release("1.2.0")
				: commit(COMMIT_NEW);
		};
		await expect(latestVector({ token: "t0k", fetchImpl })).resolves.toEqual({
			tag: "1.2.0",
			commit: COMMIT_NEW,
		});
		expect(seen).toHaveLength(2);
		for (const call of seen) {
			expect(call.headers.authorization).toBe("Bearer t0k");
		}
	});

	it("still works unauthenticated for a local report-only run", async () => {
		const seen: Record<string, string>[] = [];
		const fetchImpl = async (
			url: string,
			init: { headers?: Record<string, string> } = {},
		) => {
			seen.push(init.headers ?? {});
			return url.endsWith("/releases/latest")
				? release("1.2.0")
				: commit(COMMIT_PINNED);
		};
		await expect(latestVector({ fetchImpl })).resolves.toEqual({
			tag: "1.2.0",
			commit: COMMIT_PINNED,
		});
		for (const headers of seen) expect(headers.authorization).toBeUndefined();
	});

	it("retries a rate-limit 403 on a read, then succeeds", async () => {
		let calls = 0;
		const fetchImpl = async (url: string) => {
			calls++;
			if (calls === 1) return new Response("rate limited", { status: 403 });
			return url.endsWith("/releases/latest")
				? release("1.2.0")
				: commit(COMMIT_NEW);
		};
		vi.useFakeTimers();
		try {
			const pending = latestVector({ token: "t0k", fetchImpl });
			await vi.runAllTimersAsync();
			await expect(pending).resolves.toEqual({
				tag: "1.2.0",
				commit: COMMIT_NEW,
			});
		} finally {
			vi.useRealTimers();
		}
		expect(calls).toBe(3);
	});

	it("fails closed after the retries are exhausted", async () => {
		let calls = 0;
		const fetchImpl = async (): Promise<Response> => {
			calls++;
			return new Response("still rate limited", { status: 403 });
		};
		vi.useFakeTimers();
		try {
			const pending = latestVector({ token: "t0k", fetchImpl });
			const assertion = expect(pending).rejects.toThrow(/403/);
			await vi.runAllTimersAsync();
			await assertion;
		} finally {
			vi.useRealTimers();
		}
		expect(calls).toBe(4);
	});

	it("does not retry a 401 refusal", async () => {
		let calls = 0;
		const fetchImpl = async (): Promise<Response> => {
			calls++;
			return new Response("bad credentials", { status: 401 });
		};
		await expect(latestVector({ token: "bad", fetchImpl })).rejects.toThrow(
			/401/,
		);
		expect(calls).toBe(1);
	});
});

interface Call {
	readonly method: string;
	readonly url: string;
	readonly body: unknown;
}

/** A recording fake of the three GitHub issue endpoints the script uses. */
function fakeGitHub(openIssues: readonly { number: number; title: string }[]) {
	const calls: Call[] = [];
	const fetchImpl = async (
		url: string,
		init: { method?: string; body?: string } = {},
	): Promise<Response> => {
		const method = init.method ?? "GET";
		calls.push({
			method,
			url,
			body: init.body === undefined ? undefined : JSON.parse(init.body),
		});
		const payload = method === "GET" ? openIssues : { number: 99 };
		return new Response(JSON.stringify(payload), { status: 200 });
	};
	return { calls, fetchImpl };
}

describe("upsertIssue", () => {
	const repo = "gainratio/edgeproc-browser";

	it("opens a new issue when none is open", async () => {
		const gh = fakeGitHub([{ number: 3, title: "something else" }]);
		await upsertIssue({ repo, token: "t", body: "b", fetchImpl: gh.fetchImpl });
		const writes = gh.calls.filter((c) => c.method !== "GET");
		expect(writes).toEqual([
			{
				method: "POST",
				url: `https://api.github.com/repos/${repo}/issues`,
				body: { title: ISSUE_TITLE, body: "b" },
			},
		]);
	});

	it("updates the open issue instead of opening a duplicate", async () => {
		const gh = fakeGitHub([{ number: 7, title: ISSUE_TITLE }]);
		await upsertIssue({
			repo,
			token: "t",
			body: "b2",
			fetchImpl: gh.fetchImpl,
		});
		const writes = gh.calls.filter((c) => c.method !== "GET");
		expect(writes).toEqual([
			{
				method: "PATCH",
				url: `https://api.github.com/repos/${repo}/issues/7`,
				body: { body: "b2" },
			},
		]);
	});

	it("fails closed immediately when the API refuses auth", async () => {
		const fetchImpl = async (): Promise<Response> =>
			new Response("nope", { status: 401 });
		await expect(
			upsertIssue({ repo, token: "t", body: "b", fetchImpl }),
		).rejects.toThrow(/401/);
	});

	it("retries a rate-limit 403 while listing open issues, then succeeds", async () => {
		let listCalls = 0;
		const fetchImpl = async (
			_url: string,
			init: { method?: string } = {},
		): Promise<Response> => {
			if ((init.method ?? "GET") === "GET") {
				listCalls++;
				if (listCalls === 1) return new Response("busy", { status: 403 });
				return new Response(JSON.stringify([]), { status: 200 });
			}
			return new Response(JSON.stringify({ number: 99 }), { status: 201 });
		};
		vi.useFakeTimers();
		try {
			const pending = upsertIssue({ repo, token: "t", body: "b", fetchImpl });
			await vi.runAllTimersAsync();
			await expect(pending).resolves.toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
		expect(listCalls).toBe(2);
	});

	it("retries a transient 5xx instead of failing the weekly run", async () => {
		let listCalls = 0;
		const fetchImpl = async (
			_url: string,
			init: { method?: string } = {},
		): Promise<Response> => {
			if ((init.method ?? "GET") === "GET") {
				listCalls++;
				if (listCalls === 1) return new Response("busy", { status: 503 });
				return new Response(JSON.stringify([]), { status: 200 });
			}
			return new Response(JSON.stringify({ number: 99 }), { status: 201 });
		};
		vi.useFakeTimers();
		try {
			const pending = upsertIssue({ repo, token: "t", body: "b", fetchImpl });
			await vi.runAllTimersAsync();
			await expect(pending).resolves.toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
		expect(listCalls).toBe(2);
	});

	it.each([403, 503])(
		"does not retry a POST that may already have opened the issue (%i)",
		async (status) => {
			let posts = 0;
			const fetchImpl = async (
				_url: string,
				init: { method?: string } = {},
			): Promise<Response> => {
				if ((init.method ?? "GET") === "GET") {
					return new Response(JSON.stringify([]), { status: 200 });
				}
				posts++;
				return new Response("busy", { status });
			};
			await expect(
				upsertIssue({ repo, token: "t", body: "b", fetchImpl }),
			).rejects.toThrow(new RegExp(String(status)));
			expect(posts).toBe(1);
		},
	);
});

it("pins the exact issue title the task promises", () => {
	expect(ISSUE_TITLE).toBe("SQLite/sqlite-vector update available");
});
