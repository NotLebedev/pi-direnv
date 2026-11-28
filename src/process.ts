import { spawn } from "node:child_process";

const EXPORT_TIMEOUT_MS = 30 * 60 * 1000;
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
		let killTimer: NodeJS.Timeout | undefined;

		const terminate = () => {
			if (killTimer) return;
			child.kill("SIGTERM");
			killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
			killTimer.unref();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			terminate();
		}, EXPORT_TIMEOUT_MS);

		const finish = (result: ExportRaw) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			options.signal?.removeEventListener("abort", onAbort);
			resolve(result);
		};
		const onAbort = () => {
			aborted = true;
			terminate();
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout?.on("data", (chunk: Buffer) => {
			const remaining = MAX_EXPORT_BYTES - stdoutBytes;
			if (remaining > 0) stdoutChunks.push(chunk.subarray(0, remaining));
			stdoutBytes += chunk.length;
			if (stdoutBytes > MAX_EXPORT_BYTES) truncated = true;
		});

		child.stderr?.on("data", (chunk: Buffer) => {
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
			finish({
				exitCode: null,
				stdout: "",
				stderrTail: error.code === "ENOENT" ? "direnv: command not found in PATH" : String(error),
				notFound: error.code === "ENOENT",
			});
		});
		child.on("close", (exitCode) => {
			const leftover = stderrBuffer.trim();
			if (leftover) options.onStderrLine?.(leftover.replace(ANSI_RE, ""));
			finish({
				exitCode,
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderrTail,
				truncated,
				aborted,
				timedOut,
			});
		});
	});
}
