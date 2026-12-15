import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { runDirenvExport } from "../src/process.ts";

async function makeFakeDirenv(
	t: { after: (fn: () => unknown) => void },
	script: string,
): Promise<NodeJS.ProcessEnv> {
	const dir = await mkdtemp(join(tmpdir(), "pi-direnv-bin-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const bin = join(dir, "direnv");
	await writeFile(bin, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
	return { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ""}` };
}

test("does not spawn direnv for an already-aborted signal", async () => {
	const controller = new AbortController();
	controller.abort();
	const result = await runDirenvExport("/definitely/not/a/project", {}, { signal: controller.signal });
	assert.equal(result.aborted, true);
	assert.equal(result.exitCode, null);
});

test("abort terminates direnv and descendants holding stdio open", { timeout: 3000 }, async (t) => {
	const env = await makeFakeDirenv(
		t,
		`
sleep 5 &
echo ready >&2
wait
`,
	);
	let markReady!: () => void;
	const ready = new Promise<void>((resolve) => {
		markReady = resolve;
	});
	const controller = new AbortController();
	const resultPromise = runDirenvExport(process.cwd(), env, {
		signal: controller.signal,
		onStderrLine: (line) => {
			if (line === "ready") markReady();
		},
	});
	await ready;
	const started = Date.now();
	controller.abort();
	const result = await resultPromise;
	assert.equal(result.aborted, true);
	assert.ok(Date.now() - started < 1500, "abort should settle promptly");
});

test("escalates to SIGKILL when direnv ignores SIGTERM", { timeout: 9000 }, async (t) => {
	const env = await makeFakeDirenv(
		t,
		`
trap '' TERM
echo ready >&2
sleep 10
`,
	);
	let markReady!: () => void;
	const ready = new Promise<void>((resolve) => {
		markReady = resolve;
	});
	const controller = new AbortController();
	const resultPromise = runDirenvExport(process.cwd(), env, {
		signal: controller.signal,
		onStderrLine: (line) => {
			if (line === "ready") markReady();
		},
	});
	await ready;
	const started = Date.now();
	controller.abort();
	const result = await resultPromise;
	const elapsed = Date.now() - started;
	assert.equal(result.aborted, true);
	assert.ok(elapsed >= 4500, `expected SIGTERM grace before SIGKILL, got ${elapsed}ms`);
	assert.ok(elapsed < 7500, `expected SIGKILL to terminate promptly, got ${elapsed}ms`);
});

test("times out a hanging export when timeoutMs elapses", { timeout: 3000 }, async (t) => {
	const env = await makeFakeDirenv(
		t,
		`
sleep 10
`,
	);
	const started = Date.now();
	const result = await runDirenvExport(process.cwd(), env, { timeoutMs: 50 });
	assert.equal(result.timedOut, true);
	assert.ok(Date.now() - started < 2000, "timeout should terminate promptly");
});
