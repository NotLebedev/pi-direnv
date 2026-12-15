import { existsSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { inflateSync } from "node:zlib";
import {
	MAX_REPORTED_COMMANDS,
	SENTINEL_VAR,
	type DirenvState,
	type LoadOptions,
	type LoadResult,
	type LoadStatus,
	type WatchEntry,
} from "./config.ts";
import { runDirenvExport, type ExportOptions, type ExportRaw } from "./process.ts";
import { buildSummary } from "./report.ts";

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

/** nix-direnv sets this marker and re-exports its cached environment when evaluation fails. */
const NIX_FALLBACK_MARKER = "NIX_DIRENV_DID_FALLBACK";

type Env = Record<string, string>;
type LaunchDiff = { p: Record<string, unknown>; n: Record<string, unknown> };
type ExportRunner = (cwd: string, env: NodeJS.ProcessEnv, options?: ExportOptions) => Promise<ExportRaw>;

function formatTimeout(timeoutMs: number): string {
	const seconds = timeoutMs / 1000;
	if (Number.isInteger(seconds) && seconds >= 60 && seconds % 60 === 0) {
		const minutes = seconds / 60;
		return `${minutes} minute${minutes === 1 ? "" : "s"}`;
	}
	return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** DIRENV_DIFF is urlsafe-base64 of zlib-deflated { p: pristine, n: new } JSON. */
export function decodeLaunchDiff(raw: string | undefined): LaunchDiff | null {
	if (!raw) return null;
	try {
		const base64 = raw.replace(/-/g, "+").replace(/_/g, "/");
		const parsed: unknown = JSON.parse(inflateSync(Buffer.from(base64, "base64")).toString("utf8"));
		if (!isRecord(parsed) || !isRecord(parsed.p) || !isRecord(parsed.n)) return null;
		return { p: parsed.p, n: parsed.n };
	} catch {
		return null;
	}
}

/**
 * DIRENV_WATCHES is urlsafe-base64 of zlib-deflated JSON: the exact files
 * direnv compares (path, whole-second mtime, existence) to decide whether the
 * environment is stale. Entries may live anywhere: `.envrc`, its allow/deny
 * markers, `watch_file`/`watch_dir` targets, nix-direnv's flake inputs and
 * cached profile rc. Returns null when direnv did not report a usable list.
 */
export function decodeWatches(raw: string | undefined): WatchEntry[] | null {
	if (!raw) return null;
	try {
		const base64 = raw.replace(/-/g, "+").replace(/_/g, "/");
		const parsed: unknown = JSON.parse(inflateSync(Buffer.from(base64, "base64")).toString("utf8"));
		if (!Array.isArray(parsed)) return null;
		const watches: WatchEntry[] = [];
		for (const item of parsed) {
			if (!isRecord(item)) return null;
			const { path, modtime, exists } = item;
			if (typeof path !== "string" || !path) return null;
			if (typeof modtime !== "number" || !Number.isFinite(modtime)) return null;
			if (typeof exists !== "boolean") return null;
			watches.push({ path, modtime: Math.floor(modtime), exists });
		}
		return watches;
	} catch {
		return null;
	}
}

/**
 * Extract a short reason from direnv's stderr. Diagnostics carry an `error:`
 * marker (nix's unprefixed, direnv's prefixed), while chatter (loading, cache
 * messages, the fallback notice) and caret blocks do not. Prefer diagnostic
 * lines; otherwise keep the tail so the message is never empty.
 */
function stderrDetail(stderrTail: string): string {
	const lines = stderrTail
		.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const errors = lines.filter((line) => /error:/i.test(line));
	return (errors.length ? errors.slice(-2) : lines.slice(-3)).join(" ");
}

function pathEntries(path: string | undefined): string[] {
	return (path ?? "").split(":").filter(Boolean);
}

/**
 * Walk up from `cwd` to the filesystem root and return the nearest directory
 * containing a `.envrc`, mirroring direnv's own discovery. Returns null when
 * no `.envrc` is found anywhere up the tree.
 */
export function findEnvrcDir(cwd: string): string | null {
	let dir = resolve(cwd);
	for (;;) {
		if (existsSync(join(dir, ".envrc"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

export function scrubbedEnv(baseEnv: NodeJS.ProcessEnv, diff: LaunchDiff | null): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const key of ENV_ALLOWLIST) {
		if (baseEnv[key] !== undefined) env[key] = baseEnv[key];
	}
	if (!diff || !env.PATH) return env;

	// Subtract only direnv's launch-time PATH additions, preserving entries added
	// by wrappers after direnv ran.
	const pristine = new Set(pathEntries(typeof diff.p.PATH === "string" ? diff.p.PATH : undefined));
	const launchPath = typeof diff.n.PATH === "string" ? diff.n.PATH : "";
	const added = new Set(pathEntries(launchPath).filter((dir) => !pristine.has(dir)));
	env.PATH = pathEntries(env.PATH)
		.filter((dir) => !added.has(dir))
		.join(":");
	return env;
}

export function diffEnv(oldEnv: Env, newEnv: Env) {
	const added: string[] = [];
	const changed: string[] = [];
	const removed: string[] = [];
	for (const key of Object.keys(newEnv)) {
		if (!Object.hasOwn(oldEnv, key)) added.push(key);
		else if (oldEnv[key] !== newEnv[key]) changed.push(key);
	}
	for (const key of Object.keys(oldEnv)) {
		if (!Object.hasOwn(newEnv, key)) removed.push(key);
	}
	return { added: added.sort(), changed: changed.sort(), removed: removed.sort() };
}

export function diffPaths(oldPath: string | undefined, newPath: string | undefined) {
	const oldEntries = new Set(pathEntries(oldPath));
	const newEntries = new Set(pathEntries(newPath));
	return {
		added: [...newEntries].filter((dir) => !oldEntries.has(dir)),
		removed: [...oldEntries].filter((dir) => !newEntries.has(dir)),
	};
}

async function commandNames(dirs: string[]): Promise<Set<string>> {
	const names = new Set<string>();
	for (const dir of dirs) {
		try {
			for (const entry of await readdir(dir)) {
				if (!entry.startsWith(".")) names.add(entry);
			}
		} catch {
			// PATH may contain missing or unreadable directories.
		}
	}
	return names;
}

async function discoverNewCommands(oldPath: string | undefined, pathAdded: string[]): Promise<string[]> {
	if (!pathAdded.length) return [];
	const [added, existing] = await Promise.all([commandNames(pathAdded), commandNames(pathEntries(oldPath))]);
	return [...added].filter((name) => !existing.has(name)).sort();
}

export interface EnvironmentOptions {
	baseEnv?: NodeJS.ProcessEnv;
	exportRunner?: ExportRunner;
}

/** Session-scoped direnv state. A null overlay means no environment was loaded. */
export class DirenvEnvironment {
	state: DirenvState = "disabled";
	lastError = "";
	loadedCwd: string | null = null;
	/** Snapshot from the last successful export; null when direnv reported none. */
	watches: WatchEntry[] | null = null;

	private overlay: Env | null = null;
	private removedKeys = new Set<string>();
	private launchRestore: Env = {};
	private changeRevision = 0;
	private reloadChain: Promise<unknown> = Promise.resolve();
	private readonly baseEnv: NodeJS.ProcessEnv;
	private readonly exportRunner: ExportRunner;
	private readonly launchDiff: LaunchDiff | null;

	constructor(options: EnvironmentOptions = {}) {
		this.baseEnv = options.baseEnv ?? process.env;
		this.exportRunner = options.exportRunner ?? runDirenvExport;
		this.launchDiff = decodeLaunchDiff(this.baseEnv.DIRENV_DIFF);
	}

	get varCount(): number {
		return Object.keys(this.overlay ?? {}).length;
	}

	get active(): boolean {
		return this.overlay !== null;
	}

	markStale(): boolean {
		this.changeRevision++;
		if (this.state !== "loaded") return false;
		this.state = "stale";
		return true;
	}

	/**
	 * Stat the files direnv reported and return those whose existence or
	 * whole-second mtime no longer matches the snapshot taken at export time.
	 * This is direnv's own staleness test, so it catches edits made by any tool
	 * (not just Pi) and needs no filesystem watchers.
	 */
	changedWatches(): WatchEntry[] {
		if (this.state !== "loaded" || !this.watches) return [];
		const changed: WatchEntry[] = [];
		for (const watch of this.watches) {
			let exists = false;
			let modtime = 0;
			try {
				exists = true;
				modtime = Math.floor(statSync(watch.path).mtimeMs / 1000);
			} catch {
				exists = false;
			}
			if (exists !== watch.exists || (exists && modtime !== watch.modtime)) changed.push(watch);
		}
		return changed;
	}

	/** True when `file` is one of the paths direnv reported watching. */
	isWatchedPath(file: string): boolean {
		if (!this.watches) return false;
		const target = resolve(file);
		return this.watches.some((watch) => resolve(watch.path) === target);
	}

	apply(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
		if (!this.overlay || !cwd || !this.loadedCwd) return env;
		// The loaded environment covers the whole tree rooted at the .envrc
		// directory, so apply it to any cwd inside that tree (direnv semantics).
		const resolvedCwd = resolve(cwd);
		const root = resolve(this.loadedCwd);
		if (resolvedCwd !== root && !resolvedCwd.startsWith(root + sep)) return env;
		const next = { ...env };
		for (const key of this.removedKeys) delete next[key];
		Object.assign(next, this.launchRestore, this.overlay);
		return next;
	}

	reload(cwd: string, options: LoadOptions = {}): Promise<LoadResult> {
		const externalSignal = options.signal;
		if (externalSignal?.aborted) return Promise.resolve(this.cancelledResult());

		const timeoutMs = options.timeoutMs;
		let timedOutMs: number | undefined;
		let timeoutController: AbortController | undefined;
		let timeout: NodeJS.Timeout | undefined;
		let signal = externalSignal;
		if (timeoutMs !== undefined) {
			timeoutController = new AbortController();
			signal = externalSignal
				? AbortSignal.any([externalSignal, timeoutController.signal])
				: timeoutController.signal;
			timeout = setTimeout(() => {
				timedOutMs = timeoutMs;
				timeoutController?.abort();
			}, timeoutMs);
		}

		let started = false;
		const run = this.reloadChain.then(async () => {
			if (signal?.aborted) return timedOutMs !== undefined ? this.timedOutResult(timedOutMs) : this.cancelledResult();
			started = true;
			const result = await this.load(cwd, { ...options, signal });
			if (timedOutMs !== undefined && result.errorMessage === "direnv export was cancelled") {
				return this.failure("error", this.timeoutMessage(timedOutMs));
			}
			return result;
		});
		this.reloadChain = run.catch(() => undefined);
		if (!signal) return run;

		const activeSignal = signal;
		return new Promise<LoadResult>((resolve, reject) => {
			let settled = false;
			const cleanup = () => {
				if (timeout) clearTimeout(timeout);
				activeSignal.removeEventListener("abort", onAbort);
			};
			const onAbort = () => {
				if (started || settled) return;
				settled = true;
				cleanup();
				resolve(timedOutMs !== undefined ? this.timedOutResult(timedOutMs) : this.cancelledResult());
			};
			activeSignal.addEventListener("abort", onAbort, { once: true });
			run.then(
				(result) => {
					if (settled) return;
					settled = true;
					cleanup();
					resolve(result);
				},
				(error: unknown) => {
					if (settled) return;
					settled = true;
					cleanup();
					reject(error);
				},
			);
		});
	}

	private result(status: LoadStatus, extra: Partial<LoadResult> = {}): LoadResult {
		const result: LoadResult = {
			status,
			variablesAdded: [],
			variablesChanged: [],
			variablesRemoved: [],
			pathAdded: [],
			pathRemoved: [],
			newCommands: [],
			commandsTruncated: false,
			totalVars: this.varCount,
			firstLoad: this.overlay === null,
			summary: "",
			...extra,
		};
		result.summary = buildSummary(result);
		return result;
	}

	private failure(status: "blocked" | "error", errorMessage: string): LoadResult {
		this.state = "error";
		this.lastError = errorMessage;
		return this.result(status, { errorMessage });
	}

	private timeoutMessage(timeoutMs: number): string {
		return `direnv export timed out after ${formatTimeout(timeoutMs)}`;
	}
	private timedOutResult(timeoutMs: number): LoadResult {
		return this.result("error", { errorMessage: this.timeoutMessage(timeoutMs) });
	}
	private cancelledResult(): LoadResult {
		return this.result("error", { errorMessage: "direnv export was cancelled" });
	}
	private async load(cwd: string, options: LoadOptions): Promise<LoadResult> {
		const envrcDir = findEnvrcDir(cwd);
		if (!envrcDir) {
			this.state = "disabled";
			this.lastError = "";
			this.overlay = null;
			this.loadedCwd = null;
			this.watches = null;
			this.removedKeys.clear();
			this.launchRestore = {};
			return this.result("disabled");
		}

		const startRevision = this.changeRevision;
		const raw = await this.exportRunner(envrcDir, scrubbedEnv(this.baseEnv, this.launchDiff), {
			signal: options.signal,
			onStderrLine: options.onStderrLine,
		});
		if (raw.notFound) return this.failure("error", "direnv not found in PATH");
		if (raw.aborted) return this.failure("error", "direnv export was cancelled");
		if (raw.timedOut) return this.failure("error", "direnv export timed out");
		if (raw.exitCode !== 0 && /is blocked/i.test(raw.stderrTail)) {
			return this.failure("blocked", ".envrc needs `direnv allow`");
		}
		if (raw.exitCode !== 0) {
			const detail = stderrDetail(raw.stderrTail);
			return this.failure("error", detail || `direnv exited with ${raw.exitCode ?? "unknown"}`);
		}
		if (raw.truncated) return this.failure("error", "`direnv export json` output exceeded 16 MiB");

		let parsed: unknown;
		try {
			parsed = raw.stdout.trim() ? JSON.parse(raw.stdout) : {};
		} catch {
			return this.failure("error", "could not parse `direnv export json` output");
		}
		if (!isRecord(parsed)) return this.failure("error", "`direnv export json` returned a non-object");

		// nix-direnv exits 0 and re-exports its cached environment when the dev
		// shell fails to evaluate. Every nix-direnv release that falls back this
		// way (>= 3.0.5) exports NIX_DIRENV_DID_FALLBACK=1 from the same branch
		// that prints its "Falling back" notice, so the exported marker is the
		// authoritative signal: it survives colouring and wording changes, and
		// there is no fallback path that prints the notice without the marker.
		// The payload is the previous environment, never a successful reload.
		if (parsed[NIX_FALLBACK_MARKER] === "1") {
			const detail = stderrDetail(raw.stderrTail);
			return this.failure(
				"error",
				detail
					? `dev shell failed to evaluate: ${detail}`
					: "dev shell failed to evaluate; nix-direnv fell back to the previous environment",
			);
		}

		// direnv's own watch list is the authority on what can make this
		// environment stale; null means direnv reported none (detection off).
		this.watches = typeof parsed.DIRENV_WATCHES === "string" ? decodeWatches(parsed.DIRENV_WATCHES) : null;

		const firstLoad = this.overlay === null;
		const oldOverlay = this.overlay ?? {};
		const newOverlay: Env = {};
		const unset = new Set<string>();
		for (const [key, value] of Object.entries(parsed)) {
			if (key.startsWith("DIRENV_") || key === NIX_FALLBACK_MARKER) continue;
			if (value === null || value === undefined) unset.add(key);
			else if (typeof value === "string") newOverlay[key] = value;
		}
		newOverlay[SENTINEL_VAR] = "1";

		const variables = diffEnv(oldOverlay, newOverlay);
		// On the first load, compare PATH and commands with the invoking process,
		// rather than presenting every system PATH entry as newly added.
		const previousPath = firstLoad ? this.baseEnv.PATH : oldOverlay.PATH;
		const paths = diffPaths(previousPath, newOverlay.PATH);
		const allNewCommands = await discoverNewCommands(previousPath, paths.added);

		const removed = new Set([...variables.removed, ...unset]);
		const restore: Env = {};
		if (this.launchDiff) {
			for (const [key, value] of Object.entries(this.launchDiff.n)) {
				if (key === "PATH" || typeof value !== "string" || this.baseEnv[key] !== value) continue;
				if (Object.hasOwn(newOverlay, key)) continue;
				const pristine = this.launchDiff.p[key];
				if (typeof pristine === "string") restore[key] = pristine;
				else removed.add(key);
			}
			if (!Object.hasOwn(newOverlay, "PATH")) {
				const cleanPath = scrubbedEnv(this.baseEnv, this.launchDiff).PATH;
				if (cleanPath !== undefined) restore.PATH = cleanPath;
			}
		}

		this.overlay = newOverlay;
		this.removedKeys = removed;
		this.launchRestore = restore;
		this.loadedCwd = envrcDir;
		this.state = this.changeRevision === startRevision ? "loaded" : "stale";
		this.lastError = "";
		const result = this.result("loaded", {
			variablesAdded: variables.added,
			variablesChanged: variables.changed,
			variablesRemoved: variables.removed,
			pathAdded: paths.added,
			pathRemoved: paths.removed,
			newCommands: allNewCommands.slice(0, MAX_REPORTED_COMMANDS),
			commandsTruncated: allNewCommands.length > MAX_REPORTED_COMMANDS,
			totalVars: this.varCount,
			firstLoad,
		});
		if (this.state === "stale") result.summary += "\nWatched files changed during the reload; run direnv_reload again.";
		return result;
	}
}