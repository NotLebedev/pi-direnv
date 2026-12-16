import assert from "node:assert/strict";
import { statSync, utimesSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { test } from "node:test";
import { DirenvEnvironment, decodeLaunchDiff, decodeWatches, diffEnv, scrubbedEnv } from "../src/environment.ts";
import type { ExportRaw } from "../src/process.ts";

async function makeProject(t: { after: (fn: () => unknown) => void }): Promise<string> {
	const cwd = await mkdtemp(join(tmpdir(), "pi-direnv-"));
	await writeFile(join(cwd, ".envrc"), "use flake\n");
	t.after(() => rm(cwd, { recursive: true, force: true }));
	return cwd;
}

function success(values: Record<string, string | null>): ExportRaw {
	return { exitCode: 0, stdout: JSON.stringify(values), stderrTail: "" };
}

function runner(results: ExportRaw[]) {
	return async () => {
		const result = results.shift();
		assert.ok(result, "unexpected direnv export");
		return result;
	};
}

/** Encode a DIRENV_WATCHES snapshot the way direnv does. */
function watchesBlob(value: unknown): string {
	return deflateSync(JSON.stringify(value)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
}

function snapshot(path: string) {
	return { path, modtime: Math.floor(statSync(path).mtimeMs / 1000), exists: true };
}

test("loads an overlay and applies exported unsets", async (t) => {
	const cwd = await makeProject(t);
	const env = new DirenvEnvironment({
		baseEnv: { PATH: "/usr/bin" },
		exportRunner: runner([success({ ADDED: "value", REMOVE_ME: null })]),
	});
	const result = await env.reload(cwd);
	assert.equal(result.status, "loaded");
	assert.equal(result.firstLoad, true);
	assert.equal(env.active, true);
	assert.deepEqual(env.apply({ REMOVE_ME: "old", KEEP: "yes" }, cwd), {
		KEEP: "yes",
		ADDED: "value",
		PI_DIRENV: "1",
	});
});

test("keeps the previous environment after blocked and failed reloads", async (t) => {
	const cwd = await makeProject(t);
	const env = new DirenvEnvironment({
		baseEnv: {},
		exportRunner: runner([
			success({ VALUE: "working" }),
			{ exitCode: 1, stdout: "", stderrTail: ".envrc is blocked" },
			{ exitCode: 1, stdout: "", stderrTail: "evaluation failed" },
		]),
	});
	await env.reload(cwd);
	assert.equal((await env.reload(cwd)).status, "blocked");
	assert.equal(env.apply({}, cwd).VALUE, "working");
	assert.equal((await env.reload(cwd)).status, "error");
	assert.equal(env.apply({}, cwd).VALUE, "working");
});

test("deletes variables removed by a successful reload", async (t) => {
	const cwd = await makeProject(t);
	const env = new DirenvEnvironment({
		baseEnv: {},
		exportRunner: runner([success({ OLD: "old", SHARED: "before" }), success({ SHARED: "after" })]),
	});
	await env.reload(cwd);
	const result = await env.reload(cwd);
	assert.deepEqual(result.variablesRemoved, ["OLD"]);
	assert.deepEqual(result.variablesChanged, ["SHARED"]);
	const applied = env.apply({ OLD: "inherited", SHARED: "inherited" }, cwd);
	assert.equal(applied.OLD, undefined);
	assert.equal(applied.SHARED, "after");
});

test("scrubs launch PATH additions and resets launch-time variables", async (t) => {
	const cwd = await makeProject(t);
	const diff = {
		p: { PATH: "/usr/bin", CHANGED: "system" },
		n: { PATH: "/dev/bin:/usr/bin", CHANGED: "dev", ADDED: "dev" },
	};
	const encoded = deflateSync(JSON.stringify(diff)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
	const baseEnv = {
		DIRENV_DIFF: encoded,
		PATH: "/dev/bin:/wrapper/bin:/usr/bin",
		CHANGED: "dev",
		ADDED: "dev",
	};
	let exportedEnv: NodeJS.ProcessEnv | undefined;
	const env = new DirenvEnvironment({
		baseEnv,
		exportRunner: async (_cwd, subprocessEnv) => {
			exportedEnv = subprocessEnv;
			return success({ PATH: "/fresh/bin:/usr/bin" });
		},
	});
	await env.reload(cwd);
	assert.equal(exportedEnv?.PATH, "/wrapper/bin:/usr/bin");
	const applied = env.apply(baseEnv, cwd);
	assert.equal(applied.PATH, "/fresh/bin:/usr/bin");
	assert.equal(applied.CHANGED, "system");
	assert.equal(applied.ADDED, undefined);
});

test("uses the scrubbed PATH when a reload no longer exports PATH", async (t) => {
	const cwd = await makeProject(t);
	const diff = { p: { PATH: "/usr/bin" }, n: { PATH: "/dev/bin:/usr/bin" } };
	const encoded = deflateSync(JSON.stringify(diff)).toString("base64");
	const baseEnv = { DIRENV_DIFF: encoded, PATH: "/dev/bin:/wrapper/bin:/usr/bin" };
	const env = new DirenvEnvironment({ baseEnv, exportRunner: runner([success({})]) });
	await env.reload(cwd);
	assert.equal(env.apply(baseEnv, cwd).PATH, "/wrapper/bin:/usr/bin");
});

test("reports only commands absent from the previous PATH", async (t) => {
	const cwd = await makeProject(t);
	const oldBin = join(cwd, "old-bin");
	const newBin = join(cwd, "new-bin");
	await mkdir(oldBin);
	await mkdir(newBin);
	await Promise.all([
		writeFile(join(oldBin, "existing"), ""),
		writeFile(join(newBin, "existing"), ""),
		writeFile(join(newBin, "genuinely-new"), ""),
	]);
	const env = new DirenvEnvironment({
		baseEnv: { PATH: oldBin },
		exportRunner: runner([success({ PATH: `${oldBin}:${newBin}` })]),
	});
	const result = await env.reload(cwd);
	assert.deepEqual(result.newCommands, ["genuinely-new"]);
	assert.deepEqual(result.pathAdded, [newBin]);
});

test("reload swaps packages and variables in one environment update", async (t) => {
	const cwd = await makeProject(t);
	const oldBin = join(cwd, "old-bin");
	const newBin = join(cwd, "new-bin");
	await mkdir(oldBin);
	await mkdir(newBin);
	await Promise.all([
		writeFile(join(oldBin, "cowsay"), ""),
		writeFile(join(newBin, "hello"), ""),
		writeFile(join(newBin, "jq"), ""),
	]);
	const env = new DirenvEnvironment({
		baseEnv: { PATH: "/usr/bin" },
		exportRunner: runner([
			success({ PATH: oldBin, SAMPLE_1: "qwe", SAMPLE_2: "rty" }),
			success({ PATH: newBin, SAMPLE_2: "updated", SAMPLE_3: "added" }),
		]),
	});

	await env.reload(cwd);
	assert.equal(env.apply({}, cwd).PATH, oldBin);
	const result = await env.reload(cwd);

	assert.deepEqual(result.variablesAdded, ["SAMPLE_3"]);
	assert.deepEqual(result.variablesChanged, ["PATH", "SAMPLE_2"]);
	assert.deepEqual(result.variablesRemoved, ["SAMPLE_1"]);
	assert.deepEqual(result.pathAdded, [newBin]);
	assert.deepEqual(result.pathRemoved, [oldBin]);
	assert.deepEqual(result.newCommands, ["hello", "jq"]);
	assert.deepEqual(env.apply({ SAMPLE_1: "inherited" }, cwd), {
		PATH: newBin,
		SAMPLE_2: "updated",
		SAMPLE_3: "added",
		PI_DIRENV: "1",
	});
});

test("marks an environment stale when files change during export", async (t) => {
	const cwd = await makeProject(t);
	const env = new DirenvEnvironment({
		baseEnv: {},
		exportRunner: async () => {
			env.markStale();
			return success({ VALUE: "loaded" });
		},
	});
	env.state = "loading";
	const result = await env.reload(cwd);
	assert.equal(result.status, "loaded");
	assert.equal(env.state, "stale");
	assert.match(result.summary, /changed during the reload/);
	assert.equal(env.apply({}, cwd).VALUE, "loaded");
});

test("deleting .envrc disables and clears the old overlay", async (t) => {
	const cwd = await makeProject(t);
	const env = new DirenvEnvironment({ baseEnv: {}, exportRunner: runner([success({ VALUE: "loaded" })]) });
	await env.reload(cwd);
	await rm(join(cwd, ".envrc"));
	assert.equal((await env.reload(cwd)).status, "disabled");
	assert.equal(env.active, false);
	assert.deepEqual(env.apply({ VALUE: "inherited" }, cwd), { VALUE: "inherited" });
});

test("discovers .envrc in a parent directory and applies it to the whole tree", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-direnv-tree-"));
	await writeFile(join(root, ".envrc"), "use flake\n");
	const sub = join(root, "packages", "app");
	await mkdir(sub, { recursive: true });
	t.after(() => rm(root, { recursive: true, force: true }));

	let exportedFrom: string | undefined;
	const env = new DirenvEnvironment({
		baseEnv: { PATH: "/usr/bin" },
		exportRunner: async (cwd) => {
			exportedFrom = cwd;
			return success({ VALUE: "loaded" });
		},
	});

	// Session cwd is the subdirectory; discovery walks up to the root.
	const result = await env.reload(sub);
	assert.equal(result.status, "loaded");
	assert.equal(exportedFrom, root);
	assert.equal(env.active, true);

	// The environment applies to any cwd inside the .envrc tree.
	assert.equal(env.apply({}, join(sub, "nested")).VALUE, "loaded");
	// ...but not outside it.
	const sibling = dirname(root);
	assert.equal(env.apply({}, sibling).VALUE, undefined);

	// Removing the parent .envrc disables the integration.
	await rm(join(root, ".envrc"));
	assert.equal((await env.reload(sub)).status, "disabled");
	assert.equal(env.active, false);
	assert.deepEqual(env.apply({}, sub), {});
});

test("a nested .envrc takes precedence over the parent", async (t) => {
	const parent = await mkdtemp(join(tmpdir(), "pi-direnv-nested-"));
	await writeFile(join(parent, ".envrc"), "use flake\n");
	const child = join(parent, "sub");
	await mkdir(child, { recursive: true });
	await writeFile(join(child, ".envrc"), "use flake\n");
	t.after(() => rm(parent, { recursive: true, force: true }));

	let exportedFrom: string | undefined;
	const env = new DirenvEnvironment({
		baseEnv: {},
		exportRunner: async (cwd) => {
			exportedFrom = cwd;
			return success({ NESTED: "yes" });
		},
	});
	await env.reload(child);
	assert.equal(exportedFrom, child);
	assert.equal(env.apply({}, child).NESTED, "yes");
});

test("environment helpers handle malformed diffs and deterministic variable diffs", () => {
	assert.equal(decodeLaunchDiff("not a diff"), null);
	assert.deepEqual(diffEnv({ SAME: "1", OLD: "1" }, { SAME: "1", NEW: "1" }), {
		added: ["NEW"],
		changed: [],
		removed: ["OLD"],
	});
	assert.deepEqual(scrubbedEnv({ HOME: "/home/test", SECRET: "hidden" }, null), { HOME: "/home/test" });
});

test("decodes direnv's watched-file snapshot", () => {
	const entries = [
		{ path: "/tmp/flake.nix", modtime: 1700000000, exists: true },
		{ path: "/tmp/deny-marker", modtime: 0, exists: false },
	];
	assert.deepEqual(decodeWatches(watchesBlob(entries)), entries);
	assert.equal(decodeWatches(undefined), null);
	assert.equal(decodeWatches(""), null);
	assert.equal(decodeWatches("not a snapshot"), null);
	assert.equal(decodeWatches(watchesBlob({ path: "/x" })), null);
	assert.equal(decodeWatches(watchesBlob([{ path: "/x", modtime: 1 }])), null);
	assert.equal(decodeWatches(watchesBlob([{ path: "", modtime: 1, exists: true }])), null);
});

test("detects staleness from direnv's own watch list, not a fixed set", async (t) => {
	const cwd = await makeProject(t);
	const extra = join(cwd, "nix", "extra.nix");
	await mkdir(join(cwd, "nix"));
	await writeFile(extra, "{}\n");
	const env = new DirenvEnvironment({
		baseEnv: {},
		exportRunner: runner([
			success({ VALUE: "one", DIRENV_WATCHES: watchesBlob([snapshot(join(cwd, ".envrc")), snapshot(extra)]) }),
		]),
	});
	await env.reload(cwd);
	assert.equal(env.watches?.length, 2);
	assert.equal(env.isWatchedPath(join(cwd, ".envrc")), true);
	assert.equal(env.isWatchedPath(join(cwd, "flake.nix")), false);
	assert.deepEqual(env.changedWatches(), []);

	const later = Math.floor(statSync(extra).mtimeMs / 1000) + 60;
	utimesSync(extra, later, later);
	assert.deepEqual(
		env.changedWatches().map((watch) => watch.path),
		[extra],
	);
	assert.equal(env.markStale(), true);
	assert.equal(env.state, "stale");
	// Checks are skipped once stale; the agent is nudged only once per load.
	assert.deepEqual(env.changedWatches(), []);
});

test("treats a newly created watch target as a change", async (t) => {
	const cwd = await makeProject(t);
	const lock = join(cwd, "flake.lock");
	const env = new DirenvEnvironment({
		baseEnv: {},
		exportRunner: runner([
			success({ DIRENV_WATCHES: watchesBlob([{ path: lock, modtime: 0, exists: false }]) }),
		]),
	});
	await env.reload(cwd);
	assert.deepEqual(env.changedWatches(), []);
	await writeFile(lock, "{}");
	assert.deepEqual(
		env.changedWatches().map((watch) => watch.path),
		[lock],
	);
});

test("does not report staleness from files rewritten during the reload", async (t) => {
	const cwd = await makeProject(t);
	// nix-direnv rewrites its cached profile rc while loading, then watches it.
	const profile = join(cwd, ".direnv", "flake-profile.rc");
	await mkdir(dirname(profile), { recursive: true });
	const env = new DirenvEnvironment({
		baseEnv: {},
		exportRunner: async () => {
			await writeFile(profile, "export A=2\n");
			return success({ A: "2", DIRENV_WATCHES: watchesBlob([snapshot(profile)]) });
		},
	});
	assert.equal((await env.reload(cwd)).status, "loaded");
	assert.equal(env.state, "loaded");
	assert.deepEqual(env.changedWatches(), []);
});

test("disables change detection when direnv reports no watch list", async (t) => {
	const cwd = await makeProject(t);
	const env = new DirenvEnvironment({ baseEnv: {}, exportRunner: runner([success({ VALUE: "loaded" })]) });
	await env.reload(cwd);
	assert.equal(env.watches, null);
	assert.deepEqual(env.changedWatches(), []);
	assert.equal(env.isWatchedPath(join(cwd, ".envrc")), false);
});

test("treats a nix-direnv fallback marker as a failed reload", async (t) => {
	const cwd = await makeProject(t);
	const env = new DirenvEnvironment({
		baseEnv: {},
		exportRunner: runner([
			success({ VALUE: "working" }),
			{
				exitCode: 0,
				stdout: JSON.stringify({ VALUE: "working", NIX_DIRENV_DID_FALLBACK: "1" }),
				stderrTail:
					"\x1b[0mdirenv: loading ~/proj/.envrc\n" +
					"\x1b[0mdirenv: using flake\n" +
					"error: syntax error, unexpected end of file\n" +
					"       at /tmp/flake.nix:2:1:\n" +
					"            1| { broken =\n" +
					"            2|\n" +
					"             | ^\n" +
					"\x1b[0mdirenv: nix-direnv: Evaluating current devShell failed. Falling back to previous environment!\n",
			},
		]),
	});
	await env.reload(cwd);
	const result = await env.reload(cwd);

	assert.equal(result.status, "error");
	// The message is nix's diagnostic, not caret art or the fallback notice.
	assert.equal(result.errorMessage, "dev shell failed to evaluate: error: syntax error, unexpected end of file");
	assert.equal(env.state, "error");
	// The cached environment nix-direnv re-exported must not replace the overlay.
	assert.equal(env.apply({}, cwd).VALUE, "working");
	assert.equal(env.apply({}, cwd).NIX_DIRENV_DID_FALLBACK, undefined);
	// Reporting must not claim a successful reload.
	assert.doesNotMatch(result.summary, /reloaded|loaded \(/);
	assert.match(result.summary, /still uses the previously loaded environment/);
});

test("does not report the fallback marker as an added variable", async (t) => {
	const cwd = await makeProject(t);
	const env = new DirenvEnvironment({
		baseEnv: {},
		exportRunner: runner([
			success({ VALUE: "one", NIX_DIRENV_DID_FALLBACK: "0" }),
			success({ VALUE: "two" }),
		]),
	});
	const first = await env.reload(cwd);
	assert.equal(first.status, "loaded");
	assert.ok(first.variablesAdded.includes("VALUE"));
	assert.ok(!first.variablesAdded.includes("NIX_DIRENV_DID_FALLBACK"));
	// A missing marker in the new payload is not reported as a removal either.
	const second = await env.reload(cwd);
	assert.equal(second.status, "loaded");
	assert.deepEqual(second.variablesAdded, []);
	assert.deepEqual(second.variablesChanged, ["VALUE"]);
	assert.deepEqual(second.variablesRemoved, []);
	assert.equal(env.apply({}, cwd).NIX_DIRENV_DID_FALLBACK, undefined);
});

test("does not run an already-aborted reload or mutate environment state", async (t) => {
	const cwd = await makeProject(t);
	let calls = 0;
	const env = new DirenvEnvironment({
		baseEnv: {},
		exportRunner: async () => {
			calls++;
			return success({ VALUE: "loaded" });
		},
	});
	const controller = new AbortController();
	controller.abort();
	const result = await env.reload(cwd, { signal: controller.signal });
	assert.equal(result.status, "error");
	assert.equal(result.errorMessage, "direnv export was cancelled");
	assert.equal(calls, 0);
	assert.equal(env.state, "disabled");
});

test("a newer reload supersedes the active reload and applies the latest result", async (t) => {
	const cwd = await makeProject(t);
	let calls = 0;
	let markFirstStarted!: () => void;
	const firstStarted = new Promise<void>((resolve) => {
		markFirstStarted = resolve;
	});
	const env = new DirenvEnvironment({
		baseEnv: {},
		exportRunner: async (_cwd, _env, options) => {
			calls++;
			if (calls === 1) {
				markFirstStarted();
				await new Promise<void>((resolve) => {
					if (options?.signal?.aborted) resolve();
					else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { exitCode: null, stdout: "", stderrTail: "", aborted: true };
			}
			return success({ VALUE: "latest" });
		},
	});

	const first = env.reload(cwd);
	await firstStarted;
	const second = await env.reload(cwd, { timeoutMs: 1000 });
	assert.equal(second.status, "loaded");
	assert.equal(env.state, "loaded");
	assert.equal(env.apply({}, cwd).VALUE, "latest");
	const firstResult = await first;
	assert.equal(firstResult.status, "error");
	assert.equal(firstResult.errorMessage, "direnv export was cancelled");
	assert.equal(calls, 2);
});

test("aborting an active reload reports cancellation and keeps the loaded environment", async (t) => {
	const cwd = await makeProject(t);
	let calls = 0;
	let markStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const env = new DirenvEnvironment({
		baseEnv: {},
		exportRunner: async (_cwd, _env, options) => {
			calls++;
			if (calls === 1) return success({ VALUE: "first" });
			markStarted();
			await new Promise<void>((resolve) => {
				options?.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { exitCode: null, stdout: "", stderrTail: "", aborted: true };
		},
	});
	assert.equal((await env.reload(cwd)).status, "loaded");
	const controller = new AbortController();
	const pending = env.reload(cwd, { signal: controller.signal });
	await started;
	controller.abort();
	const result = await pending;
	assert.equal(result.errorMessage, "direnv export was cancelled");
	assert.equal(env.state, "error");
	assert.equal(env.lastError, "direnv export was cancelled");
	assert.equal(env.apply({}, cwd).VALUE, "first");
});

test("times out an active reload and preserves the loaded environment", async (t) => {
	const cwd = await makeProject(t);
	let calls = 0;
	const env = new DirenvEnvironment({
		baseEnv: {},
		exportRunner: async (_cwd, _env, options) => {
			calls++;
			if (calls === 1) return success({ VALUE: "first" });
			await new Promise<void>((resolve) => {
				if (options?.signal?.aborted) resolve();
				else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { exitCode: null, stdout: "", stderrTail: "", aborted: true };
		},
	});
	assert.equal((await env.reload(cwd)).status, "loaded");
	const result = await env.reload(cwd, { timeoutMs: 20 });
	assert.equal(result.status, "error");
	assert.equal(result.errorMessage, "direnv export timed out after 0.02 seconds");
	assert.equal(env.state, "error");
	assert.equal(env.lastError, result.errorMessage);
	assert.equal(env.apply({}, cwd).VALUE, "first");
});

test("a newer reload replaces a pending reload without running it", async (t) => {
	const cwd = await makeProject(t);
	let releaseFirst!: () => void;
	const firstPending = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});
	let markFirstStarted!: () => void;
	const firstStarted = new Promise<void>((resolve) => {
		markFirstStarted = resolve;
	});
	let calls = 0;
	const env = new DirenvEnvironment({
		baseEnv: {},
		exportRunner: async (_cwd, _env, options) => {
			calls++;
			if (calls === 1) {
				markFirstStarted();
				await new Promise<void>((resolve) => {
					const finish = () => firstPending.then(resolve);
					if (options?.signal?.aborted) finish();
					else options?.signal?.addEventListener("abort", finish, { once: true });
				});
				return { exitCode: null, stdout: "", stderrTail: "", aborted: true };
			}
			return success({ VALUE: "latest" });
		},
	});

	const first = env.reload(cwd);
	await firstStarted;
	const second = env.reload(cwd);
	const third = env.reload(cwd, { timeoutMs: 1000 });
	const secondResult = await second;
	assert.equal(secondResult.status, "error");
	assert.equal(secondResult.errorMessage, "direnv export was cancelled");
	assert.equal(calls, 1);

	releaseFirst();
	const thirdResult = await third;
	assert.equal(thirdResult.status, "loaded");
	assert.equal(env.state, "loaded");
	assert.equal(env.apply({}, cwd).VALUE, "latest");
	assert.equal(calls, 2);
	const firstResult = await first;
	assert.equal(firstResult.errorMessage, "direnv export was cancelled");
});
