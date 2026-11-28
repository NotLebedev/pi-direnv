import assert from "node:assert/strict";
import { test } from "node:test";
import { runDirenvExport } from "../src/process.ts";

test("does not spawn direnv for an already-aborted signal", async () => {
	const controller = new AbortController();
	controller.abort();
	const result = await runDirenvExport("/definitely/not/a/project", {}, { signal: controller.signal });
	assert.equal(result.aborted, true);
	assert.equal(result.exitCode, null);
});
