import {
	createBashToolDefinition,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { SENTINEL_VAR, type LoadOptions, type WatchEntry } from "./config.ts";
import { DirenvEnvironment, findEnvrcDir } from "./environment.ts";
import { StaleNags, staleReminder } from "./nag.ts";
import { footerText, resultSeverity, startReloadProgress, statusText } from "./report.ts";

/** Minimum gap between direnv watch-list stat passes. */
const CHECK_INTERVAL_MS = 500;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function resolveTimeoutMs(timeout: number | undefined): number {
	if (timeout === undefined) return DEFAULT_TIMEOUT_MS;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}
	const timeoutMs = timeout * 1000;
	if (timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
	}
	return timeoutMs;
}

function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

function ownModulePath(moduleUrl: string): string | null {
	try {
		return moduleUrl.startsWith("file:") ? canonicalPath(fileURLToPath(moduleUrl)) : null;
	} catch {
		return null;
	}
}

function detectBashOwner(pi: ExtensionAPI, ownPath: string | null): string | null {
	try {
		const bash = pi.getAllTools().find((tool) => tool.name === "bash");
		if (!bash) return "no bash tool";
		const ownerPath = bash.sourceInfo?.path ?? "";
		if (ownerPath.startsWith("builtin:")) return "built-in bash";
		if (!ownPath || canonicalPath(ownerPath) === ownPath) return null;
		return bash.sourceInfo?.source || ownerPath || "unknown";
	} catch {
		return null;
	}
}

async function selfCheckBashEnv(
	ctx: ExtensionToolContext,
	pi: ExtensionAPI,
	ownPath: string | null,
	signal: AbortSignal | undefined,
): Promise<string | null> {
	try {
		const result = await ctx.executeTool(
			"bash",
			{ command: `printf '%s' "$${SENTINEL_VAR}"` },
			{ signal },
		);
		const text = result.result.content.map((item) => (item.type === "text" ? item.text : "")).join("");
		if (!result.isError && text.trim() === "1") return null;
		return detectBashOwner(pi, ownPath) ?? "unknown";
	} catch {
		return detectBashOwner(pi, ownPath) ?? "unknown";
	}
}

export function registerDirenvExtension(pi: ExtensionAPI, moduleUrl: string): void {
	const env = new DirenvEnvironment();
	const ownPath = ownModulePath(moduleUrl);
	const localBash = createLocalBashOperations();
	let active = true;
	let toolsRegistered = false;
	let reloadToolRegistered = false;
	let initialLoadDone: Promise<unknown> = Promise.resolve();
	const userLoads = new Set<AbortController>();
	const sessionController = new AbortController();
	let staleNotifyShown = false;
	const nags = new StaleNags();
	let watchesWarnShown = false;
	let lastCheckAt = 0;
	let bashOwner: string | null = null;
	let ownerNotifyShown = false;

	function withSessionSignal(signal?: AbortSignal): AbortSignal {
		return signal ? AbortSignal.any([signal, sessionController.signal]) : sessionController.signal;
	}

	function startUserLoad(): { signal: AbortSignal; finish: () => void } {
		const controller = new AbortController();
		userLoads.add(controller);
		return {
			signal: AbortSignal.any([sessionController.signal, controller.signal]),
			finish: () => userLoads.delete(controller),
		};
	}

	function notify(ctx: ExtensionContext, message: string, severity: "info" | "warning" | "error"): void {
		if (active && ctx.hasUI) ctx.ui.notify(message, severity);
	}

	function updateStatus(ctx: ExtensionContext): void {
		if (!active || !ctx.hasUI) return;
		let text = footerText(env.state, env.varCount, env.lastError);
		if (bashOwner) text += ` — env NOT applied (bash: ${bashOwner})`;
		ctx.ui.setStatus("direnv", text);
	}

	function warnIfWatchesUnavailable(ctx: ExtensionContext): void {
		if (watchesWarnShown || env.watches !== null) return;
		watchesWarnShown = true;
		notify(
			ctx,
			"direnv: `direnv export json` reported no watched files (`DIRENV_WATCHES`); automatic change detection is disabled — call direnv_reload after editing dev-shell files.",
			"warning",
		);
	}

	async function reload(ctx: ExtensionContext, options: LoadOptions = {}) {
		const result = await env.reload(ctx.cwd, options);
		if (result.status === "loaded" && env.state === "loaded") {
			staleNotifyShown = false;
			nags.reset();
		}
		if (result.status === "loaded") warnIfWatchesUnavailable(ctx);
		updateStatus(ctx);
		if (result.status === "loaded" && env.state === "stale" && !staleNotifyShown) {
			staleNotifyShown = true;
			notify(ctx, "direnv: a watched file changed during reload; the environment is still stale.", "info");
		}
		return result;
	}

	async function reloadWithStatus(ctx: ExtensionContext, signal: AbortSignal) {
		env.state = "loading";
		updateStatus(ctx);
		const result = await reload(ctx, { signal });
		if (result.errorMessage === "direnv export was cancelled") {
			env.state = "error";
			env.lastError = result.errorMessage;
			updateStatus(ctx);
		}
		return result;
	}

	/** Marks the environment stale; returns true only on the transition. */
	function markStale(ctx: ExtensionContext, reason: string): boolean {
		if (!env.markStale()) return false;
		updateStatus(ctx);
		if (!staleNotifyShown) {
			staleNotifyShown = true;
			notify(ctx, `direnv: ${reason}; run /direnv reload to pick up the change.`, "info");
		}
		return true;
	}

	function describeChanged(changed: WatchEntry[]): string {
		return changed.length === 1 ? changed[0].path : `${changed.length} files direnv watches`;
	}

	/**
	 * Nag the model at most once per stale episode. A multi-file edit or a run
	 * of changed commands would otherwise append the same reminder to every
	 * result; the next successful reload starts a new episode.
	 */
	function nagStale(ctx: ExtensionContext, reason: string): string | null {
		if (!nags.takeChange(markStale(ctx, reason))) return null;
		return staleReminder(reason);
	}

	/**
	 * A command that fails while the environment is stale may simply be running
	 * against the pre-change shell (a package added but never reloaded). Remind
	 * once per stale episode so a long task that edited early still gets a
	 * pointer at the moment it matters.
	 */
	function nagFailedWhileStale(): string | null {
		if (!nags.takeFailure(env.state)) return null;
		return staleReminder(
			"This command failed while the direnv environment is stale.",
			"Call direnv_reload and retry before debugging the failure.",
		);
	}

	/**
	 * Compare the files direnv itself watches against the snapshot taken during
	 * the last export. Cheap (a few stats, throttled) and only runs while the
	 * environment is loaded; it catches changes made by external commands and
	 * tools that filesystem watchers can miss.
	 */
	function detectChanges(ctx: ExtensionContext): string | null {
		if (Date.now() - lastCheckAt < CHECK_INTERVAL_MS) return null;
		lastCheckAt = Date.now();
		const changed = env.changedWatches();
		return changed.length ? describeChanged(changed) : null;
	}

	function registerReloadTool(): void {
		if (reloadToolRegistered) return;
		reloadToolRegistered = true;

		pi.registerTool({
			name: "direnv_reload",
			label: "Reload direnv",
			description:
				"Reload the project's direnv environment by running `direnv export json` (rebuilding the nix flake dev shell if needed) and apply it to the bash tool. Returns changed variables, PATH directories, and commands. Call this after the files direnv watches changed (`.envrc`, flake files, watch_file/watch_dir targets), before commands that rely on the update.",
			promptSnippet: "Reload the project's direnv/nix dev shell environment after dev-shell input changes",
			promptGuidelines: [
				"Use direnv_reload after the files direnv watches changed (`.envrc`, flake files, watch_file/watch_dir targets), and before running commands that need packages from the updated flake.",
			],
			parameters: Type.Object({
				timeout: Type.Optional(
					Type.Number({
						description: `Timeout in seconds (optional, default ${DEFAULT_TIMEOUT_MS / 1000})`,
					}),
				),
			}),
			outputSchema: Type.Object({
				status: StringEnum(["loaded", "blocked", "error", "disabled"]),
				variables_added: Type.Array(Type.String()),
				variables_changed: Type.Array(Type.String()),
				variables_removed: Type.Array(Type.String()),
				path_added: Type.Array(Type.String()),
				new_commands: Type.Array(Type.String()),
				env_applied: Type.Optional(Type.Boolean()),
			}),
			async execute(_toolCallId, params, toolSignal, onUpdate, toolCtx) {
				const timeoutMs = resolveTimeoutMs(params.timeout);
				const signal = withSessionSignal(toolSignal);
				const progress = startReloadProgress(onUpdate);
				try {
					const result = await reload(toolCtx, {
						signal,
						timeoutMs,
						onStderrLine: (line) => progress.update(line),
					});
					let envApplied: boolean | undefined;
					let warning = "";
					if (result.status === "loaded") {
						bashOwner = await selfCheckBashEnv(toolCtx, pi, ownPath, signal);
						envApplied = !bashOwner;
						if (bashOwner) {
							warning =
								`\nWARNING: the dev shell env is NOT reaching the bash tool (bash is owned by ${bashOwner}). ` +
								"Another extension that also overrides bash has disabled env injection — remove it or load this extension first (see README, Compatibility).";
						}
						updateStatus(toolCtx);
					}
					return {
						content: [{ type: "text", text: result.summary + warning }],
						structuredContent: {
							status: result.status,
							variables_added: result.variablesAdded,
							variables_changed: result.variablesChanged,
							variables_removed: result.variablesRemoved,
							path_added: result.pathAdded,
							new_commands: result.newCommands,
							...(envApplied === undefined ? {} : { env_applied: envApplied }),
						},
						isError: result.status === "error" || result.status === "blocked",
						details: { status: result.status },
					};
				} finally {
					progress.stop();
				}
			},
		});
	}

	function registerTools(ctx: ExtensionContext): void {
		registerReloadTool();
		if (toolsRegistered) return;
		toolsRegistered = true;

		const bashTool = createBashToolDefinition(ctx.cwd, {
			spawnHook: ({ command, cwd, env: spawnEnv }) => ({
				command,
				cwd,
				env: env.apply(spawnEnv, cwd),
			}),
		});
		pi.registerTool({
			...bashTool,
			promptGuidelines: [
				...(bashTool.promptGuidelines ?? []),
				"This project uses direnv (see .envrc, typically `use flake`): the bash tool already runs with the nix flake dev shell environment applied, so dev shell packages are directly callable.",
				"When the dev-shell inputs change (the files direnv watches: .envrc, flake files, and anything added with watch_file/watch_dir), call direnv_reload before running commands that depend on the change; the bash tool keeps using the old environment until then.",
			],
			async execute(toolCallId, params, toolSignal, onUpdate, toolCtx) {
				const signal = withSessionSignal(toolSignal);
				await initialLoadDone.catch(() => undefined);
				const result = await bashTool.execute(toolCallId, params, signal, onUpdate, toolCtx);
				const label = detectChanges(toolCtx);
				const changed = label
					? nagStale(
							toolCtx,
							`${label} changed since the last direnv_reload, so this command ran with the previous environment.`,
						)
					: null;
				const text = changed ?? (result.isError ? nagFailedWhileStale() : null);
				return text ? { ...result, content: [...result.content, { type: "text" as const, text }] } : result;
			},
		});
	}

	registerReloadTool();

	function activate(ctx: ExtensionContext): void {
		registerTools(ctx);
	}

	pi.on("session_start", (_event, ctx) => {
		if (!findEnvrcDir(ctx.cwd)) {
			env.state = "disabled";
			updateStatus(ctx);
			return;
		}
		activate(ctx);
		const task = startUserLoad();
		const pendingLoad = reloadWithStatus(ctx, task.signal)
			.then((result) => {
				if (result.errorMessage === "direnv export was cancelled") {
					notify(ctx, "direnv: initial load cancelled.", "info");
				} else if (result.status === "blocked") {
					notify(ctx, "direnv: .envrc is blocked — run `direnv allow` (or /direnv allow)", "warning");
				} else if (result.status === "error") {
					notify(ctx, `direnv: ${result.errorMessage ?? "load failed"}`, "error");
				}
				return result;
			})
			.finally(task.finish);
		initialLoadDone = pendingLoad;
		initialLoadDone.then(() => {
			bashOwner = detectBashOwner(pi, ownPath);
			updateStatus(ctx);
			if (active && bashOwner && !ownerNotifyShown) {
				ownerNotifyShown = true;
				notify(
					ctx,
					`direnv: the bash tool is owned by ${bashOwner}, not this extension — the dev shell env is NOT applied to bash commands. ` +
						"Remove the conflicting extension (or make sure this extension loads first).",
					"warning",
				);
			}
		}).catch(() => undefined);
	});

	pi.on("session_shutdown", () => {
		active = false;
		sessionController.abort();
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.isError || (event.toolName !== "edit" && event.toolName !== "write")) return;
		const input = event.input as { path?: string } | undefined;
		if (!input?.path) return;
		// Membership in direnv's watch list is enough: the tool just wrote the
		// file, so its mtime is newer than the snapshot by construction. Marking
		// here (not only on the next bash call) delivers the reminder attached
		// to the edit result, the earliest point where the agent can act on it.
		if (!env.isWatchedPath(resolve(ctx.cwd, input.path))) return;
		const text = nagStale(ctx, `${input.path} is a file direnv watches, so the environment is now stale.`);
		if (!text) return;
		return {
			content: [...(event.content ?? []), { type: "text" as const, text }],
			structuredContent: event.structuredContent,
		};
	});

	pi.on("user_bash", (event) => {
		if (!env.active) return;
		return {
			operations: {
				exec: (command: string, cwd: string, options: Parameters<typeof localBash.exec>[2]) =>
					localBash.exec(command, cwd, {
						...options,
						env: env.apply(options.env ?? process.env, cwd),
					}),
			},
		};
	});

	pi.registerCommand("direnv", {
		description: "direnv integration: status (default), reload, cancel, or allow",
		getArgumentCompletions: (prefix: string) => {
			const items = ["reload", "cancel", "allow", "status"]
				.filter((option) => option.startsWith(prefix))
				.map((option) => ({ value: option, label: option }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const action = args.trim() || "status";
			if (action === "allow") {
				const envrcDir = findEnvrcDir(ctx.cwd);
				if (!envrcDir) {
					notify(ctx, "No .envrc found from this directory upward.", "info");
					return;
				}
				const task = startUserLoad();
				void (async () => {
					try {
						const result = await pi.exec("direnv", ["allow"], {
							cwd: envrcDir,
							timeout: 60_000,
							signal: task.signal,
						});
						if (task.signal.aborted) {
							notify(ctx, "direnv: allow cancelled.", "info");
							return;
						}
						if (result.code !== 0) {
							notify(ctx, `direnv allow failed (exit ${result.code}): ${result.stderr.trim()}`, "error");
							return;
						}
						notify(ctx, "direnv: .envrc approved. Reloading environment…", "info");
						activate(ctx);
						const load = await reloadWithStatus(ctx, task.signal);
						if (load.status === "error" && load.errorMessage === "direnv export was cancelled") {
							notify(ctx, "direnv: reload cancelled.", "info");
							return;
						}
						notify(ctx, load.summary, resultSeverity(load));
					} finally {
						task.finish();
					}
				})();
				return;
			}
			if (action === "reload") {
				if (findEnvrcDir(ctx.cwd)) activate(ctx);
				const task = startUserLoad();
				void reloadWithStatus(ctx, task.signal)
					.then((load) => {
						if (load.status === "error" && load.errorMessage === "direnv export was cancelled") {
							notify(ctx, "direnv: reload cancelled.", "info");
							return;
						}
						notify(ctx, load.summary, resultSeverity(load));
					})
					.finally(task.finish);
				return;
			}
			if (action === "cancel") {
				if (userLoads.size === 0) {
					notify(ctx, "direnv: nothing to cancel.", "info");
					return;
				}
				for (const controller of userLoads) controller.abort();
				return;
			}
			if (action !== "status") {
				notify(ctx, "Usage: /direnv [status|reload|cancel|allow]", "warning");
				return;
			}
			notify(ctx, statusText(env.state, env.varCount, env.lastError), "info");
		},
	});
}