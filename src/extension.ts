import {
	createBashToolDefinition,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { realpathSync, watch } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { SENTINEL_VAR, WATCHED_FILES, type LoadOptions } from "./config.ts";
import { DirenvEnvironment, findEnvrcDir } from "./environment.ts";
import { footerText, resultSeverity, startReloadProgress, statusText } from "./report.ts";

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
	let initialLoadDone: Promise<unknown> = Promise.resolve();
	let initialLoadController: AbortController | undefined;
	let stopWatchers = () => {};
	let staleNotifyShown = false;
	let bashOwner: string | null = null;
	let ownerNotifyShown = false;

	function notify(ctx: ExtensionContext, message: string, severity: "info" | "warning" | "error"): void {
		if (active && ctx.hasUI) ctx.ui.notify(message, severity);
	}

	function updateStatus(ctx: ExtensionContext): void {
		if (!active || !ctx.hasUI) return;
		let text = footerText(env.state, env.varCount, env.lastError);
		if (bashOwner) text += ` — env NOT applied (bash: ${bashOwner})`;
		ctx.ui.setStatus("direnv", text);
	}

	async function reload(ctx: ExtensionContext, options: LoadOptions = {}) {
		const result = await env.reload(ctx.cwd, options);
		if (result.status === "loaded" && env.state === "loaded") staleNotifyShown = false;
		updateStatus(ctx);
		if (result.status === "loaded" && env.state === "stale" && !staleNotifyShown) {
			staleNotifyShown = true;
			notify(ctx, "direnv: a watched file changed during reload; the environment is still stale.", "info");
		}
		return result;
	}

	function markStale(ctx: ExtensionContext, file: string): void {
		if (!env.markStale()) return;
		updateStatus(ctx);
		if (!staleNotifyShown) {
			staleNotifyShown = true;
			notify(ctx, `direnv: ${file} changed — environment is stale. The agent should call direnv_reload.`, "info");
		}
	}

	function startWatchers(ctx: ExtensionContext): void {
		stopWatchers();
		// Watch the directory that owns the .envrc (possibly an ancestor of
		// ctx.cwd), so edits to the actual env files mark the environment stale.
		const envrcDir = findEnvrcDir(ctx.cwd);
		if (!envrcDir) return;
		let debounce: NodeJS.Timeout | undefined;
		let changedFile = "a watched file";
		try {
			const watcher = watch(envrcDir, { persistent: false }, (_event, filename) => {
				const name = filename?.toString();
				if (name && !WATCHED_FILES.some((file) => file === name)) return;
				if (name) changedFile = name;
				clearTimeout(debounce);
				debounce = setTimeout(() => markStale(ctx, changedFile), 400);
			});
			stopWatchers = () => {
				clearTimeout(debounce);
				watcher.close();
				stopWatchers = () => {};
			};
		} catch {
			stopWatchers = () => {};
		}
	}

	function registerTools(ctx: ExtensionContext): void {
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
				"After flake.nix, flake.lock, devshell.toml, or .envrc is edited, call direnv_reload before running commands that depend on the change; the bash tool keeps using the old environment until then.",
			],
			async execute(toolCallId, params, signal, onUpdate, toolCtx) {
				await initialLoadDone.catch(() => undefined);
				return bashTool.execute(toolCallId, params, signal, onUpdate, toolCtx);
			},
		});

		pi.registerTool({
			name: "direnv_reload",
			label: "Reload direnv",
			description:
				"Reload the project's direnv environment by running `direnv export json` (rebuilding the nix flake dev shell if needed) and apply it to the bash tool. Returns changed variables, PATH directories, and commands. Call this after editing flake.nix, flake.lock, devshell.toml, or .envrc, before commands that rely on the update.",
			promptSnippet: "Reload the project's direnv/nix dev shell environment after flake or .envrc changes",
			promptGuidelines: [
				"Use direnv_reload after editing flake.nix, flake.lock, devshell.toml, or .envrc, and before running commands that need packages from the updated flake.",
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
			async execute(_toolCallId, _params, signal, onUpdate, toolCtx) {
				const progress = startReloadProgress(onUpdate);
				try {
					const result = await reload(toolCtx, {
						signal,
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

	function activate(ctx: ExtensionContext): void {
		registerTools(ctx);
		startWatchers(ctx);
	}

	pi.on("session_start", (_event, ctx) => {
		if (!findEnvrcDir(ctx.cwd)) {
			env.state = "disabled";
			updateStatus(ctx);
			return;
		}
		activate(ctx);
		env.state = "loading";
		updateStatus(ctx);
		initialLoadController = new AbortController();
		initialLoadDone = reload(ctx, { signal: initialLoadController.signal }).then((result) => {
			if (result.status === "blocked") {
				notify(ctx, "direnv: .envrc is blocked — run `direnv allow` (or /direnv allow)", "warning");
			} else if (result.status === "error") {
				notify(ctx, `direnv: ${result.errorMessage ?? "load failed"}`, "error");
			}
			return result;
		});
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
		initialLoadController?.abort();
		stopWatchers();
	});

	pi.on("tool_result", (event, ctx) => {
		if (env.state === "disabled" || event.isError || (event.toolName !== "edit" && event.toolName !== "write")) return;
		const input = event.input as { path?: string } | undefined;
		if (!input?.path) return;
		const path = resolve(ctx.cwd, input.path);
		// Watched files may live in the .envrc directory, which can be an
		// ancestor of ctx.cwd, so match against both bases.
		const envrcDir = findEnvrcDir(ctx.cwd);
		const bases = envrcDir && envrcDir !== resolve(ctx.cwd) ? [ctx.cwd, envrcDir] : [ctx.cwd];
		const file = WATCHED_FILES.find((candidate) => bases.some((base) => resolve(base, candidate) === path));
		if (!file) return;
		markStale(ctx, file);
		return {
			content: [
				...(event.content ?? []),
				{
					type: "text" as const,
					text:
						`[direnv] ${file} was modified. The bash tool environment is now stale. ` +
						"Call the direnv_reload tool before running commands that depend on the new flake or .envrc; " +
						"new packages only become available after direnv_reload succeeds.",
				},
			],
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
		description: "direnv integration: status (default), reload, or allow",
		getArgumentCompletions: (prefix: string) => {
			const items = ["reload", "allow", "status"]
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
				const result = await pi.exec("direnv", ["allow"], { cwd: envrcDir, timeout: 60_000 });
				if (result.code !== 0) {
					notify(ctx, `direnv allow failed (exit ${result.code}): ${result.stderr.trim()}`, "error");
					return;
				}
				notify(ctx, "direnv: .envrc approved. Reloading environment…", "info");
				activate(ctx);
				const load = await reload(ctx);
				notify(ctx, load.summary, resultSeverity(load));
				return;
			}
			if (action === "reload") {
				if (findEnvrcDir(ctx.cwd)) activate(ctx);
				const load = await reload(ctx);
				notify(ctx, load.summary, resultSeverity(load));
				return;
			}
			if (action !== "status") {
				notify(ctx, "Usage: /direnv [status|reload|allow]", "warning");
				return;
			}
			notify(ctx, statusText(env.state, env.varCount, env.lastError), "info");
		},
	});
}
