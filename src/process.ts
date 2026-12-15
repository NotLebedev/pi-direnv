import { spawn, type ChildProcess } from "node:child_process";

const TERMINATE_GRACE_MS = 5000;
const KILL_SETTLE_MS = 1000;
const MAX_EXPORT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BUFFER = 64 * 1024;
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

export interface ExportRaw {
	exitCode: number | null;
	stdout: string;
	stderrTail: string;
	notFound?: boolean;
	truncated?: boolean;
	aborted?: boolean;
	timedOut?: boolean;
}

export interface ExportOptions {
	signal?: AbortSignal;
	onStderrLine?: (line: string) => void;
	timeoutMs?: number;
}

/** Signal the whole process group when possible, falling back to the direct child. */
function signalChildTree(child: ChildProcess, signal: NodeJS.Signals): void {
	const pid = child.pid;
	if (pid && process.platform !== "win32") {
		try {
			process.kill(-pid, signal);
			return;
		} catch {
			// The group may already be gone; try the child itself.
		}
	}
	try {
		child.kill(signal);
	} catch {
		// The process may have exited between checks.
	}
}

/** Run direnv with bounded output and cooperative cancellation. */
export function runDirenvExport(
	cwd: string,
	env: NodeJS.ProcessEnv,
	options: ExportOptions = {},
): Promise<ExportRaw> {
	if (options.signal?.aborted) {
		return Promise.resolve({ exitCode: null, stdout: "", stderrTail: "", aborted: true });
	}

	return new Promise((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn("direnv", ["export", "json"], {
				cwd,
				env,
				stdio: ["ignore", "pipe", "pipe"],
				// Put direnv and its descendants (nix, shells) in one process group
				// so abort/timeout can terminate the whole tree, not just direnv.
				detached: process.platform !== "win32",
			});
		} catch (error) {
			resolve({ exitCode: null, stdout: "", stderrTail: String(error) });
			return;
		}

		const stdoutChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let truncated = false;
		let stderrTail = "";
		let stderrBuffer = "";
		let aborted = false;
		let timedOut = false;
		let settled = false;
		let terminating = false;
		let timer: NodeJS.Timeout | undefined;
		let killTimer: NodeJS.Timeout | undefined;
		let settleTimer: NodeJS.Timeout | undefined;

		const snapshot = (exitCode: number | null): ExportRaw => ({
			exitCode,
			stdout: Buffer.concat(stdoutChunks).toString("utf8"),
			stderrTail,
			truncated,
			aborted,
			timedOut,
		});

		const flushStderrLine = () => {
			const leftover = stderrBuffer.trim();
			stderrBuffer = "";
			if (leftover) options.onStderrLine?.(leftover.replace(ANSI_RE, ""));
		};

		const finish = (result: ExportRaw) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			if (settleTimer) clearTimeout(settleTimer);
			options.signal?.removeEventListener("abort", onAbort);
			child.stdout?.destroy();
			child.stderr?.destroy();
			resolve(result);
		};

		const terminate = () => {
			if (terminating) return;
			terminating = true;
			signalChildTree(child, "SIGTERM");
			killTimer = setTimeout(() => {
				signalChildTree(child, "SIGKILL");
				// Do not wait forever for stdio held open by an escaped descendant.
				settleTimer = setTimeout(() => {
					if (settled) return;
					flushStderrLine();
					finish(snapshot(null));
				}, KILL_SETTLE_MS);
			}, TERMINATE_GRACE_MS);
			killTimer.unref();
		};

		const onAbort = () => {
			aborted = true;
			terminate();
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		if (options.timeoutMs !== undefined) {
			timer = setTimeout(() => {
				timedOut = true;
				terminate();
			}, options.timeoutMs);
		}
		child.stdout?.on("data", (chunk: Buffer) => {
			if (settled) return;
			const remaining = MAX_EXPORT_BYTES - stdoutBytes;
			if (remaining > 0) stdoutChunks.push(chunk.subarray(0, remaining));
			stdoutBytes += chunk.length;
			if (stdoutBytes > MAX_EXPORT_BYTES) truncated = true;
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			if (settled) return;
			const text = chunk.toString("utf8");
			stderrTail = (stderrTail + text).slice(-4000);
			stderrBuffer = (stderrBuffer + text).slice(-MAX_STDERR_BUFFER);
			const lines = stderrBuffer.split("\n");
			stderrBuffer = lines.pop() ?? "";
			for (const line of lines) {
				const clean = line.trim();
				if (clean) options.onStderrLine?.(clean.replace(ANSI_RE, ""));
			}
		});

		child.on("error", (error: NodeJS.ErrnoException) => {
			if (settled) return;
			finish({
				exitCode: null,
				stdout: "",
				stderrTail: error.code === "ENOENT" ? "direnv: command not found in PATH" : String(error),
				notFound: error.code === "ENOENT",
			});
		});
		child.on("close", (exitCode) => {
			if (settled) return;
			flushStderrLine();
			finish(snapshot(exitCode));
		});
	});
}
