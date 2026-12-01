import assert from "node:assert/strict";
import { test } from "node:test";
import { StaleNags, staleReminder } from "../src/nag.ts";

test("change nag fires once per stale episode", () => {
	const nags = new StaleNags();
	assert.equal(nags.takeChange(true), true);
	// Further edits while stale, and edits with nothing loaded, stay silent.
	assert.equal(nags.takeChange(false), false);
	assert.equal(nags.takeChange(true), false);
	nags.reset();
	assert.equal(nags.takeChange(true), true);
});

test("failure nag needs a stale environment and fires once", () => {
	const nags = new StaleNags();
	for (const state of ["loaded", "loading", "disabled", "error"] as const) {
		assert.equal(nags.takeFailure(state), false, state);
	}
	assert.equal(nags.takeFailure("stale"), true);
	assert.equal(nags.takeFailure("stale"), false);
	nags.reset();
	assert.equal(nags.takeFailure("stale"), true);
});

test("resetting one nag kind does not re-arm the other", () => {
	const nags = new StaleNags();
	assert.equal(nags.takeChange(true), true);
	assert.equal(nags.takeFailure("stale"), true);
	// A successful reload re-arms everything.
	nags.reset();
	assert.equal(nags.takeChange(true), true);
	assert.equal(nags.takeFailure("stale"), true);
});

test("reminder text carries the reason and an actionable instruction", () => {
	assert.equal(
		staleReminder("flake.nix changed."),
		"[direnv] flake.nix changed. Call direnv_reload before running commands that need the new environment.",
	);
	assert.equal(
		staleReminder("This command failed while the direnv environment is stale.", "Call direnv_reload and retry."),
		"[direnv] This command failed while the direnv environment is stale. Call direnv_reload and retry.",
	);
});
