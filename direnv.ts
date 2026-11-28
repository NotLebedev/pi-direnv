/**
 * pi-direnv — direnv environment integration for the pi coding agent.
 *
 * What it does:
 * - Loads the project's direnv environment (`direnv export json`) and injects
 *   it into every bash tool call via a `spawnHook` (the built-in `bash` tool is
 *   overridden with an identical tool whose spawn env carries the dev shell).
 * - Registers a `direnv_reload` tool so the agent can refresh the environment
 *   after editing flake.nix / flake.lock / .envrc. The reload reports which
 *   variables and commands appeared, so the model immediately knows what new
 *   packages became available.
 * - Nudges the model: tool results of `edit`/`write` touching flake.nix,
 *   flake.lock, devshell.toml or .envrc are annotated with a reminder to call
 *   `direnv_reload`. A file watcher marks the environment stale in the status
 *   footer when those files change on disk.
 * - `/direnv` command: status, manual reload, and `direnv allow`.
 * - `!`/`!!` user bash commands also run with the direnv environment.
 *
 * The export is run with a scrubbed environment (HOME, PATH, XDG_*, ...) so
 * the resulting JSON diff is the *complete* dev shell environment, independent
 * of the environment pi itself was started in. direnv bookkeeping variables
 * (DIRENV_*) are filtered out of the injected overlay.
 *
 * When pi is launched from a shell where direnv had already loaded (the common
 * case: cd into the project, then start pi), process.env.PATH carries a frozen
 * snapshot of the *launch-time* dev shell. Without intervention that snapshot
 * would persist in every spawned command forever, even after packages are
 * removed from the flake. pi inherits the launching shell's DIRENV_DIFF, a
 * record of exactly what direnv added, so the extension can scrub those
 * launch-time additions from the base PATH and unset launch-time variables
 * that the current export no longer produces: system packages (git, ...) stay,
 * removed dev-shell packages (cowsay, ...) disappear on reload — the same
 * semantics as reloading direnv in a normal shell.
 *
 * Requires: direnv (and nix, for `use flake` projects) in PATH, an `.envrc`
 * in the project root that has been approved with `direnv allow`.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createBashTool, createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, realpathSync, watch, type FSWatcher } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Files whose modification invalidates the loaded direnv environment. */
const WATCHED_FILES = [".envrc", "flake.nix", "flake.lock", "devshell.toml"];

/** Safety timeout for `direnv export json` (nix may rebuild the dev shell). */
const EXPORT_TIMEOUT_MS = 30 * 60 * 1000;

/** Cap for captured `direnv export json` stdout. */
const MAX_EXPORT_BYTES = 16 * 1024 * 1024;

/** Max number of new command names reported to the model. */
const MAX_REPORTED_COMMANDS = 40;

/** Max number of PATH directories reported to the model. */
const MAX_REPORTED_DIRS = 15;

/** Env vars passed through to the direnv export subprocess. */
const ENV_ALLOWLIST = [
	"HOME",
	"USER",
	"SHELL",
	"TERM",
	"LANG",
	"PATH",
	"TMPDIR",
	"XDG_DATA_HOME",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"NIX_REMOTE",
	"NIX_SSL_CERT_FILE",
];

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

/**
 * Env var this extension injects into every spawned command. Lets scripts
 * detect the dev shell env, and lets the extension self-check that the bash
 * tool really applies it.
 */
const SENTINEL_VAR = "PI_DIRENV";

// ---------------------------------------------------------------------------
// State (scoped to the current session; extensions are re-instantiated on
// /reload, /new, /resume, so module-level state is fine)
// ---------------------------------------------------------------------------

type DirenvState = "disabled" | "loading" | "loaded" | "stale" | "error";

let state: DirenvState = "disabled";
let overlay: Record<string, string> = {};
let removedKeys = new Set<string>();
let loadedCwd: string | null = null;
let lastError = "";
let varCount = 0;
let toolsRegistered = false;
let watchers: FSWatcher[] = [];
let staleNotifyShown = false;
/** Non-null when another extension owns the bash tool, which silently disables all env injection. */
let bashOwner: string | null = null;
let ownerNotifyShown = false;
/** Resolves once the initial session load attempt has finished (success or not). */
let initialLoadDone: Promise<unknown> = Promise.resolve();
/** Serializes direnv exports so concurrent reloads cannot interleave. */
let reloadChain: Promise<unknown> = Promise.resolve();

interface LoadResult {
	status: "loaded" | "blocked" | "error" | "disabled";
	variablesAdded: string[];
	variablesChanged: string[];
	variablesRemoved: string[];
	pathAdded: string[];
	pathRemoved: string[];
	newCommands: string[];
	totalVars: number;
	firstLoad: boolean;
	summary: string;
	errorMessage?: string;
}

// ---------------------------------------------------------------------------
// Launch-time direnv state (DIRENV_DIFF)
// ---------------------------------------------------------------------------

/**
 * The diff direnv applied to the shell pi was launched from: p = pristine
 * environment before .envrc, n = environment after it. pi inherited this via
 * process.env.DIRENV_DIFF (urlsafe-base64 of zlib-deflated JSON).
 */
interface LaunchDiff {
	p: Record<string, string>;
	n: Record<string, string>;
}

let launchDiffCache: LaunchDiff | null | undefined; // undefined = not decoded yet
let launchKeysCache: string[] | undefined;

/** Decodes DIRENV_DIFF, or null when absent/malformed (pi launched outside direnv). */
function decodeLaunchDiff(): LaunchDiff | null {
	if (launchDiffCache !== undefined) return launchDiffCache;
	launchDiffCache = null;
	const raw = process.env.DIRENV_DIFF;
	if (typeof raw !== "string" || raw.length === 0) return launchDiffCache;
	try {
		const b64 = raw.replace(/-/g, "+").replace(/_/g, "/");
		const parsed = JSON.parse(inflateSync(Buffer.from(b64, "base64")).toString("utf8"));
		if (parsed && typeof parsed === "object" && parsed.p && typeof parsed.p === "object" && parsed.n && typeof parsed.n === "object") {
			launchDiffCache = { p: parsed.p as Record<string, string>, n: parsed.n as Record<string, string> };
		}
	} catch {
		/* malformed or not a direnv diff: fall back to using process.env as-is */
	}
	return launchDiffCache;
}

/** PATH entries the launching shell's direnv added (the frozen launch-time dev shell). */
function launchAddedPathDirs(): Set<string> {
	const diff = decodeLaunchDiff();
	if (!diff) return new Set();
	const pristine = new Set(((diff.p.PATH as string | undefined) ?? "").split(":").filter(Boolean));
	const added = ((diff.n.PATH as string | undefined) ?? "").split(":").filter(Boolean);
	return new Set(added.filter((dir) => !pristine.has(dir)));
}

/**
 * Variable names direnv added to the launching shell (and that pi's environment
 * still carries with the exact value direnv set — anything since overridden is
 * left alone). These may need to be unset from spawned commands when the
 * current export no longer produces them.
 */
function launchDirenvKeys(): string[] {
	if (launchKeysCache !== undefined) return launchKeysCache;
	launchKeysCache = [];
	const diff = decodeLaunchDiff();
	if (!diff) return launchKeysCache;
	for (const key of Object.keys(diff.n)) {
		if (key in diff.p) continue;
		const value = diff.n[key];
		if (typeof value !== "string") continue;
		if (process.env[key] !== value) continue; // redefined after launch: leave it
		launchKeysCache.push(key);
	}
	return launchKeysCache;
}

// ---------------------------------------------------------------------------
// direnv export runner
// ---------------------------------------------------------------------------

interface ExportRaw {
	exitCode: number | null;
	stdout: string;
	stderrTail: string;
	notFound?: boolean;
}

/** Minimal environment for the direnv subprocess (no DIRENV_*, no stale shell vars). */
function scrubbedEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const key of ENV_ALLOWLIST) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	// pi is often launched from a shell where direnv had already loaded the
	// project: process.env.PATH then contains a frozen snapshot of that
	// launch-time dev shell. Scrub exactly what direnv added back then (per the
	// inherited DIRENV_DIFF) so the export is computed against the pristine
	// system PATH: system packages survive, removed dev-shell packages do not.
	// Subtraction (not wholesale replacement with the pristine PATH) keeps any
	// PATH entries added after the direnv load, e.g. by pi launch wrappers.
	const launchAdded = launchAddedPathDirs();
	if (launchAdded.size > 0 && env.PATH) {
		env.PATH = env.PATH
			.split(":")
			.filter((dir) => dir && !launchAdded.has(dir))
			.join(":");
	}
	return env;
}

function runDirenvExport(
	cwd: string,
	options: { signal?: AbortSignal; onStderrLine?: (line: string) => void } = {},
): Promise<ExportRaw> {
	return new Promise((resolvePromise) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn("direnv", ["export", "json"], {
				cwd,
				env: scrubbedEnv(),
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (err) {
			resolvePromise({ exitCode: null, stdout: "", stderrTail: String(err) });
			return;
		}

		let stdout = "";
		let stderrBuf = "";
		let stderrTail = "";
		let settled = false;

		const finish = (result: ExportRaw) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			resolvePromise(result);
		};

		const timer = setTimeout(() => {
			child.kill("SIGTERM");
			setTimeout(() => child.kill("SIGKILL"), 5000);
		}, EXPORT_TIMEOUT_MS);

		const onAbort = () => {
			child.kill("SIGTERM");
			setTimeout(() => child.kill("SIGKILL"), 5000);
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdout.length < MAX_EXPORT_BYTES) stdout += chunk.toString("utf8");
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			stderrBuf += chunk.toString("utf8");
			stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4000);
			let newline = stderrBuf.indexOf("\n");
			while (newline >= 0) {
				const line = stderrBuf.slice(0, newline).trim();
				stderrBuf = stderrBuf.slice(newline + 1);
				if (line) options.onStderrLine?.(line.replace(ANSI_RE, ""));
				newline = stderrBuf.indexOf("\n");
			}
		});

		child.on("error", (err: NodeJS.ErrnoException) => {
			if (err.code === "ENOENT") {
				finish({ exitCode: null, stdout: "", stderrTail: "direnv: command not found in PATH", notFound: true });
			} else {
				finish({ exitCode: null, stdout: "", stderrTail: String(err) });
			}
		});

		child.on("close", (code) => {
			const leftover = stderrBuf.trim();
			if (leftover) options.onStderrLine?.(leftover.replace(ANSI_RE, ""));
			finish({ exitCode: code, stdout, stderrTail });
		});
	});
}

// ---------------------------------------------------------------------------
// Environment diffing and reporting helpers
// ---------------------------------------------------------------------------

function diffEnv(oldEnv: Record<string, string>, newEnv: Record<string, string>) {
	const added: string[] = [];
	const changed: string[] = [];
	const removed: string[] = [];
	for (const key of Object.keys(newEnv)) {
		if (key in oldEnv) {
			if (oldEnv[key] !== newEnv[key]) changed.push(key);
		} else {
			added.push(key);
		}
	}
	for (const key of Object.keys(oldEnv)) {
		if (!(key in newEnv)) removed.push(key);
	}
	return { added, changed, removed };
}

function diffPaths(oldPath: string | undefined, newPath: string | undefined) {
	const oldEntries = new Set((oldPath ?? "").split(":").filter(Boolean));
	const newEntries = new Set((newPath ?? "").split(":").filter(Boolean));
	const added: string[] = [];
	for (const dir of newEntries) if (!oldEntries.has(dir)) added.push(dir);
	const removed: string[] = [];
	for (const dir of oldEntries) if (!newEntries.has(dir)) removed.push(dir);
	return { added, removed };
}

function collectCommands(dirs: string[], limit: number): string[] {
	const names: string[] = [];
	for (const dir of dirs.slice(0, 30)) {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.startsWith(".")) names.push(entry);
		}
		if (names.length > 500) break;
	}
	const unique = [...new Set(names)].sort();
	return unique.slice(0, limit);
}

function buildSummaryText(result: LoadResult): string {
	const lines: string[] = [];
	if (result.status === "loaded") {
		lines.push(
			result.firstLoad
				? `direnv environment loaded (${result.totalVars} variables).`
				: `direnv environment reloaded (${result.totalVars} variables).`,
		);
		const parts: string[] = [];
		if (result.variablesAdded.length) parts.push(`${result.variablesAdded.length} added`);
		if (result.variablesChanged.length) parts.push(`${result.variablesChanged.length} changed`);
		if (result.variablesRemoved.length) parts.push(`${result.variablesRemoved.length} removed`);
		if (!result.firstLoad && parts.length) lines.push(`Variables since last load: ${parts.join(", ")}.`);
		if (result.variablesAdded.length) {
			lines.push(`Added variables: ${result.variablesAdded.slice(0, 20).join(", ")}`);
		}
		if (result.pathAdded.length) {
			lines.push(`PATH: ${result.pathAdded.length} new director${result.pathAdded.length === 1 ? "y" : "ies"}:`);
			for (const dir of result.pathAdded.slice(0, MAX_REPORTED_DIRS)) lines.push(`  ${dir}`);
			if (result.pathAdded.length > MAX_REPORTED_DIRS) lines.push(`  ...and ${result.pathAdded.length - MAX_REPORTED_DIRS} more`);
		}
		if (result.pathRemoved.length) {
			lines.push(`PATH: ${result.pathRemoved.length} directories removed from the environment.`);
		}
		if (result.newCommands.length) {
			lines.push(
				`New commands available in the bash tool: ${result.newCommands.join(", ")}` +
					(result.newCommands.length >= MAX_REPORTED_COMMANDS ? " (list truncated)" : ""),
			);
		}
		lines.push("The bash tool now runs with this environment.");
	} else if (result.status === "blocked") {
		lines.push(
			"`.envrc` changed and is blocked by direnv.",
			"It must be approved by the user before the environment can be reloaded:",
			"  - the user runs `direnv allow` in their terminal, or",
			"  - the user runs the /direnv allow command in pi.",
			"The bash tool still uses the previously loaded environment.",
		);
	} else if (result.status === "disabled") {
		lines.push("No `.envrc` found in the project; direnv integration is inactive.");
	} else {
		lines.push(`direnv reload failed: ${result.errorMessage ?? "unknown error"}`);
	}
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Status footer
// ---------------------------------------------------------------------------

function notify(ctx: ExtensionContext, message: string, severity: "info" | "warning" | "error") {
	if (!ctx.hasUI) return;
	ctx.ui.notify(message, severity);
}

function updateStatus(ctx: ExtensionContext, extra?: string) {
	if (!ctx.hasUI) return;
	let text: string;
	switch (state) {
		case "disabled":
			text = "direnv: off";
			break;
		case "loading":
			text = "direnv: loading…";
			break;
		case "loaded":
			text = `direnv: ${varCount} vars`;
			break;
		case "stale":
			text = `direnv: stale (${varCount} vars) — direnv_reload`;
			break;
		case "error":
			text = `direnv: error — ${lastError.slice(0, 60)}`;
			break;
	}
	if (bashOwner) text = `${text} — env NOT applied (bash: ${bashOwner})`;
	ctx.ui.setStatus("direnv", extra ? `${text} ${extra}` : text);
}

// ---------------------------------------------------------------------------
// bash tool ownership check
// ---------------------------------------------------------------------------

/** This extension's own file path, or null when import.meta is unavailable. */
function ownModulePath(): string | null {
	try {
		const url = import.meta.url;
		if (typeof url !== "string" || !url.startsWith("file:")) return null;
		return realpathSync(fileURLToPath(url));
	} catch {
		return null;
	}
}

/**
 * Env injection only works while this extension owns the `bash` tool. pi
 * resolves same-name extension tools first-registered-wins, so another
 * extension that also overrides `bash` (e.g. an SSH workspace wrapper)
 * silently steals it and every command runs without the dev shell.
 *
 * Returns a short description of the current owner, or null when the registry
 * bash is ours (or ownership cannot be verified statically — the
 * direnv_reload self-check covers that case functionally).
 */
function detectBashOwner(pi: ExtensionAPI): string | null {
	try {
		const tools = (pi.getAllTools?.() ?? []) as Array<{
			name: string;
			sourceInfo?: { path?: string; source?: string };
		}>;
		const bash = tools.find((t) => t.name === "bash");
		if (!bash) return "no bash tool";
		const ownerPath = bash.sourceInfo?.path ?? "";
		if (ownerPath.startsWith("builtin:")) return "built-in bash";
		const own = ownModulePath();
		if (!own) return null; // cannot verify statically
		let registered: string;
		try {
			registered = realpathSync(ownerPath);
		} catch {
			registered = ownerPath;
		}
		if (registered === own) return null;
		return bash.sourceInfo?.source ?? ownerPath;
	} catch {
		return null;
	}
}

/**
 * Verifies end-to-end that the bash tool the agent uses actually carries the
 * dev shell env: runs `printenv PI_DIRENV` through the registry's bash and
 * checks for the sentinel. Returns the owning extension on failure, null on
 * success.
 */
async function selfCheckBashEnv(
	ctx: { tools?: ReadonlyArray<{ name: string; execute: Function }> },
	pi: ExtensionAPI,
	signal?: AbortSignal,
): Promise<string | null> {
	try {
		const registryBash = (ctx.tools ?? []).find((t) => t.name === "bash");
		if (!registryBash) return "no bash tool";
		const out = (await registryBash.execute(
			`direnv-selfcheck-${Date.now()}`,
			{ command: `printenv ${SENTINEL_VAR}` },
			signal,
			undefined,
			undefined,
		)) as { content?: Array<{ text?: string }> } | undefined;
		const text = (out?.content ?? []).map((c) => c?.text ?? "").join("");
		if (text.trim() === "1") return null;
		return detectBashOwner(pi) ?? "unknown";
	} catch {
		return null; // self-check itself failed — do not warn
	}
}

// ---------------------------------------------------------------------------
// Environment loading
// ---------------------------------------------------------------------------

function makeLoadResult(status: LoadResult["status"], extra: Partial<LoadResult> = {}): LoadResult {
	const result: LoadResult = {
		status,
		variablesAdded: [],
		variablesChanged: [],
		variablesRemoved: [],
		pathAdded: [],
		pathRemoved: [],
		newCommands: [],
		totalVars: varCount,
		firstLoad: Object.keys(overlay).length === 0,
		summary: "",
		...extra,
	};
	result.summary = buildSummaryText(result);
	return result;
}

async function loadDirenv(
	ctx: ExtensionContext,
	options: { signal?: AbortSignal; onStderrLine?: (line: string) => void } = {},
): Promise<LoadResult> {
	const cwd = ctx.cwd;

	if (!existsSync(resolve(cwd, ".envrc"))) {
		state = "disabled";
		updateStatus(ctx);
		return makeLoadResult("disabled");
	}

	const raw = await runDirenvExport(cwd, options);

	if (raw.notFound) {
		state = "error";
		lastError = "direnv not found in PATH";
		updateStatus(ctx);
		return makeLoadResult("error", { errorMessage: lastError });
	}

	if (raw.exitCode !== 0 && /is blocked/i.test(raw.stderrTail)) {
		state = "error";
		lastError = ".envrc needs `direnv allow`";
		updateStatus(ctx);
		return makeLoadResult("blocked", { errorMessage: ".envrc is blocked (run `direnv allow`)" });
	}

	if (raw.exitCode !== 0) {
		state = "error";
		lastError = raw.stderrTail.trim().split("\n").slice(-3).join(" ").replace(ANSI_RE, "") || `direnv exited with ${raw.exitCode}`;
		updateStatus(ctx);
		return makeLoadResult("error", { errorMessage: lastError });
	}

	let parsed: unknown;
	try {
		const text = raw.stdout.trim();
		parsed = text ? JSON.parse(text) : null;
	} catch {
		state = "error";
		lastError = "could not parse `direnv export json` output";
		updateStatus(ctx);
		return makeLoadResult("error", { errorMessage: lastError });
	}

	const firstLoad = Object.keys(overlay).length === 0;
	const oldOverlay = overlay;
	const oldPath = oldOverlay.PATH;

	// Build the new overlay: string values are applied; null values mark
	// variables direnv wants to unset; DIRENV_* bookkeeping is dropped.
	const newOverlay: Record<string, string> = {};
	const unsetFromExport = new Set<string>();
	if (parsed && typeof parsed === "object") {
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (key.startsWith("DIRENV_")) continue;
			if (value === null || value === undefined) {
				unsetFromExport.add(key);
				continue;
			}
			if (typeof value !== "string") continue;
			newOverlay[key] = value;
		}
	}

	// Sentinel so spawned commands (and the reload self-check) can verify
	// the dev shell env is really applied.
	newOverlay[SENTINEL_VAR] = "1";

	const { added, changed, removed } = diffEnv(oldOverlay, newOverlay);
	const pathDiff = diffPaths(oldPath, newOverlay.PATH);

	// Variables that we previously injected but that no longer exist must be
	// deleted from spawned environments.
	const nextRemoved = new Set<string>(removed);
	for (const key of unsetFromExport) nextRemoved.add(key);

	// Variables pi inherited from the launch-time direnv session that the
	// current export no longer produces must likewise be deleted from spawned
	// environments; otherwise e.g. a variable removed from flake.nix would
	// persist for the whole session after pi is (re)launched in a shell where
	// direnv was already loaded.
	for (const key of launchDirenvKeys()) {
		if (!(key in newOverlay)) nextRemoved.add(key);
	}

	overlay = newOverlay;
	removedKeys = nextRemoved;
	varCount = Object.keys(newOverlay).length;
	loadedCwd = cwd;
	state = "loaded";
	staleNotifyShown = false;
	updateStatus(ctx);

	// Which commands became available that were not there before?
	let newCommands: string[] = [];
	if (pathDiff.added.length) {
		newCommands = collectCommands(pathDiff.added, MAX_REPORTED_COMMANDS);
	} else if (firstLoad && newOverlay.PATH) {
		// First load: report commands from dev shell dirs that pi's own PATH lacks.
		const procPath = new Set((process.env.PATH ?? "").split(":"));
		const freshDirs = (newOverlay.PATH as string).split(":").filter((d) => !procPath.has(d));
		newCommands = collectCommands(freshDirs, MAX_REPORTED_COMMANDS);
	}

	return makeLoadResult("loaded", {
		variablesAdded: added,
		variablesChanged: changed,
		variablesRemoved: removed,
		pathAdded: pathDiff.added,
		pathRemoved: pathDiff.removed,
		newCommands,
		totalVars: varCount,
		firstLoad,
	});
}

function enqueueLoad(
	ctx: ExtensionContext,
	options: { signal?: AbortSignal; onStderrLine?: (line: string) => void } = {},
): Promise<LoadResult> {
	const run = reloadChain.then(() => loadDirenv(ctx, options));
	reloadChain = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

// ---------------------------------------------------------------------------
// Environment application
// ---------------------------------------------------------------------------

function applyDirenv(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
	if (state !== "loaded" && state !== "stale") return env;
	if (!cwd || !loadedCwd) return env;
	if (resolve(cwd) !== resolve(loadedCwd)) return env;
	if (Object.keys(overlay).length === 0) return env;

	const next: NodeJS.ProcessEnv = { ...env };
	for (const key of removedKeys) delete next[key];
	Object.assign(next, overlay);
	return next;
}

// ---------------------------------------------------------------------------
// File watchers
// ---------------------------------------------------------------------------

function stopWatchers() {
	for (const w of watchers) {
		try {
			w.close();
		} catch {
			/* ignore */
		}
	}
	watchers = [];
}

function startWatchers(ctx: ExtensionContext) {
	stopWatchers();
	let debounce: ReturnType<typeof setTimeout> | undefined;
	for (const file of WATCHED_FILES) {
		const fullPath = resolve(ctx.cwd, file);
		if (!existsSync(fullPath)) continue;
		try {
			const w = watch(fullPath, { persistent: false }, () => {
				clearTimeout(debounce);
				debounce = setTimeout(() => {
					if (state !== "loaded") return;
					state = "stale";
					updateStatus(ctx);
					if (!staleNotifyShown) {
						staleNotifyShown = true;
						notify(ctx, 
							`direnv: ${file} changed — environment is stale. The agent should call direnv_reload.`,
							"info",
						);
					}
				}, 400);
			});
			watchers.push(w);
		} catch {
			/* file may disappear between check and watch */
		}
	}
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	// --- bash tool override ----------------------------------------------

	function registerDirenvTools(ctx: ExtensionContext) {
		if (toolsRegistered) return;
		toolsRegistered = true;

		const bashTool = createBashTool(ctx.cwd, {
			spawnHook: ({ command, cwd, env }) => ({
				command,
				cwd,
				env: applyDirenv(env, cwd),
			}),
		});

		// Overrides the built-in `bash` tool (same name). The built-in renderer
		// and prompt metadata are inherited from the spread definition.
		pi.registerTool({
			...bashTool,
			promptGuidelines: [
				...(bashTool.promptGuidelines ?? []),
				"This project uses direnv (see .envrc, typically `use flake`): the bash tool already runs with the nix flake dev shell environment applied, so dev shell packages are directly callable.",
				"After flake.nix, flake.lock, devshell.toml, or .envrc is edited, the bash tool environment is stale: call the direnv_reload tool (before running commands that depend on the change) so packages from the updated flake become available.",
			],
			async execute(toolCallId, params, signal, onUpdate, toolCtx) {
				// Block the very first bash call until the initial direnv load
				// attempt has finished, so commands see the dev shell env.
				await initialLoadDone.catch(() => undefined);
				return bashTool.execute(toolCallId, params, signal, onUpdate, toolCtx);
			},
		});

		// --- direnv_reload tool ------------------------------------------

		pi.registerTool({
			name: "direnv_reload",
			label: "Reload direnv",
			description:
				"Reload the project's direnv environment by running `direnv export json` (which re-evaluates .envrc, rebuilding the nix flake dev shell if flake.nix/flake.lock changed) and apply it to the bash tool. Can take a while when nix needs to build. Returns which variables, PATH directories, and commands changed. Call this after editing flake.nix, flake.lock, devshell.toml, or .envrc, and before running commands that rely on the updated environment.",
			promptSnippet: "Reload the project's direnv/nix dev shell environment after flake or .envrc changes",
			promptGuidelines: [
				"Use direnv_reload after editing flake.nix, flake.lock, devshell.toml, or .envrc, and before running commands that need packages from the updated flake: the bash tool keeps using the old environment until direnv_reload succeeds.",
			],
			parameters: Type.Object({}),
			outputSchema: Type.Object({
				status: StringEnum(["loaded", "blocked", "error", "disabled"]),
				variables_added: Type.Array(Type.String()),
				variables_changed: Type.Array(Type.String()),
				variables_removed: Type.Array(Type.String()),
				path_added: Type.Array(Type.String()),
				new_commands: Type.Array(Type.String()),
				env_applied: Type.Optional(Type.Boolean()),
			}),
			async execute(_toolCallId, _params, signal, onUpdate, ctx) {
				// Stream direnv/nix progress lines as partial results.
				let pendingLine: string | null = null;
				const flush = () => {
					if (pendingLine) {
						onUpdate?.({
							content: [{ type: "text", text: pendingLine }],
							details: {},
						});
						pendingLine = null;
					}
				};
				const interval = setInterval(flush, 700);
				try {
					const result = await enqueueLoad(ctx, {
						signal,
						onStderrLine: (line) => {
							pendingLine = line;
						},
					});

					// Self-check: another extension that also overrides bash (e.g. an
					// SSH workspace wrapper) silently disables all env injection (see
					// README, Compatibility). Verify the env really reaches bash and
					// report loudly if not.
					let envWarning = "";
					let envApplied: boolean | undefined = undefined;
					if (result.status === "loaded") {
						const owner = await selfCheckBashEnv(ctx, pi, signal);
						bashOwner = owner;
						if (owner) {
							envApplied = false;
							envWarning =
								`\nWARNING: the dev shell env is NOT reaching the bash tool (bash is owned by ${owner}). ` +
								"Another extension that also overrides bash has disabled env injection — remove it or load this extension first (see README, Compatibility).";
						} else {
							envApplied = true;
						}
						updateStatus(ctx);
					}

					return {
						content: [{ type: "text", text: result.summary + envWarning }],
						structuredContent: {
							status: result.status,
							variables_added: result.variablesAdded,
							variables_changed: result.variablesChanged,
							variables_removed: result.variablesRemoved,
							path_added: result.pathAdded,
							new_commands: result.newCommands,
							...(envApplied !== undefined ? { env_applied: envApplied } : {}),
						},
						isError: result.status === "error",
						details: { status: result.status },
					};
				} finally {
					clearInterval(interval);
					flush();
				}
			},
		});
	}

	// --- session lifecycle ------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {

		if (!existsSync(resolve(ctx.cwd, ".envrc"))) {
			state = "disabled";
			updateStatus(ctx);
			return;
		}

		registerDirenvTools(ctx);
		startWatchers(ctx);

		state = "loading";
		updateStatus(ctx);

		// Initial load in the background: nix evaluation may take a while on
		// a cold cache. The overridden bash tool waits for this promise.
		const previousError = lastError;
		initialLoadDone = enqueueLoad(ctx).then((result) => {
			if (result.status === "loaded") {
				if (previousError) {
					notify(ctx, `direnv: environment loaded (${result.totalVars} variables)`, "info");
				}
			} else if (result.status === "blocked") {
				notify(ctx, "direnv: .envrc is blocked — run `direnv allow` (or /direnv allow)", "warning");
			} else if (result.status === "error") {
				notify(ctx, `direnv: ${result.errorMessage ?? "load failed"}`, "error");
			}
			return result;
		});

		// Detect another extension stealing the bash tool override: that
		// silently disables all env injection (see README, Compatibility).
		initialLoadDone
			.then(() => {
				const owner = detectBashOwner(pi);
				bashOwner = owner;
				updateStatus(ctx);
				if (owner && !ownerNotifyShown) {
					ownerNotifyShown = true;
					notify(
						ctx,
						`direnv: the bash tool is owned by ${owner}, not this extension — the dev shell env is NOT applied to bash commands. ` +
							"Remove the conflicting extension (or make sure this extension loads first).",
						"warning",
					);
				}
			})
			.catch(() => undefined);
	});

	pi.on("session_shutdown", async () => {
		stopWatchers();
	});

	// --- nudge the model when flake/envrc files are edited -----------------

	pi.on("tool_result", async (event) => {
		if (state === "disabled") return;
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		if (event.isError) return;
		const input = event.input as { path?: string } | undefined;
		if (!input?.path) return;
		const file = basename(input.path);
		if (!WATCHED_FILES.includes(file)) return;

		const note =
			`[direnv] ${file} was modified. The bash tool environment is now stale. ` +
			"Call the direnv_reload tool before running commands that depend on the new flake or .envrc; " +
			"new packages only become available after direnv_reload succeeds.";

		return {
			content: [...(event.content ?? []), { type: "text" as const, text: note }],
			// Preserve structured content (returning content alone would drop it).
			structuredContent: event.structuredContent,
		};
	});

	// --- user `!` / `!!` commands also get the environment -----------------

	pi.on("user_bash", (event, _ctx) => {
		if (state !== "loaded" && state !== "stale") return;
		if (Object.keys(overlay).length === 0) return;
		if (event.cwd && loadedCwd && resolve(event.cwd) !== resolve(loadedCwd)) return;

		const local = createLocalBashOperations();
		return {
			operations: {
				exec: (command: string, cwd: string, options: Parameters<typeof local.exec>[2]) =>
					local.exec(command, cwd, {
						...options,
						env: applyDirenv(options.env ?? process.env, cwd),
					}),
			},
		};
	});

	// --- /direnv command ---------------------------------------------------

	pi.registerCommand("direnv", {
		description: "direnv integration: status (default), reload, or allow",
		getArgumentCompletions: (prefix: string) => {
			const options = ["reload", "allow", "status"];
			const items = options
				.filter((o) => o.startsWith(prefix))
				.map((o) => ({ value: o, label: o }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const action = (args ?? "").trim();

			if (action === "allow") {
				if (!existsSync(resolve(ctx.cwd, ".envrc"))) {
					notify(ctx, "No .envrc in this project.", "info");
					return;
				}
				const result = await pi.exec("direnv", ["allow"], { cwd: ctx.cwd, timeout: 60_000 });
				if (result.code !== 0) {
					notify(ctx, `direnv allow failed (exit ${result.code}): ${result.stderr.trim()}`, "error");
					return;
				}
				notify(ctx, "direnv: .envrc approved. Reloading environment…", "info");
				const load = await enqueueLoad(ctx);
				notify(ctx, load.summary, load.status === "loaded" ? "info" : load.status === "error" ? "error" : "warning");
				return;
			}

			if (action === "reload") {
				const load = await enqueueLoad(ctx);
				notify(ctx, load.summary, load.status === "loaded" ? "info" : "error");
				return;
			}

			// status
			let text: string;
			switch (state) {
				case "disabled":
					text = "direnv integration: disabled (no .envrc in this project)";
					break;
				case "loading":
					text = "direnv integration: environment is loading…";
					break;
				case "loaded":
					text = `direnv integration: active, ${varCount} variables loaded from .envrc`;
					break;
				case "stale":
					text = `direnv integration: STALE — flake.nix/flake.lock/.envrc changed since the last load; run /direnv reload (or the direnv_reload tool)`;
					break;
				case "error":
					text = `direnv integration: error — ${lastError}`;
					break;
			}
			notify(ctx, text, "info");
		},
	});
}
