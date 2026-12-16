export type ReloadOutcome<T> =
	| { kind: "completed"; value: T }
	| { kind: "cancelled" }
	| { kind: "timedOut"; timeoutMs: number };

interface Request<T> {
	task: (signal: AbortSignal) => Promise<T>;
	signal?: AbortSignal;
	timeoutMs?: number;
	resolve: (outcome: ReloadOutcome<T>) => void;
	reject: (error: unknown) => void;
}

/**
 * Serializes environment reloads with latest-wins semantics.
 *
 * A reload is not an independent job: it reads the project's current state and
 * replaces the loaded environment. When several reloads overlap, older requests
 * are already stale—at best they repeat the newest result, and replaying them
 * adds latency without changing the outcome. Running them concurrently would
 * also let two exports race over the environment.
 *
 * So at most one task runs at a time. A new request cancels the active task and
 * replaces any waiting one; the replacement starts only after the active task
 * has finished cleanup. Superseded callers receive `cancelled`. Per-request
 * timeouts and external signals use the same abort path, so they also preserve
 * the previously loaded environment.
 */
export class ReloadCoordinator<T> {
	private latest: Request<T> | null = null;
	private active: { cancel(): void } | null = null;
	private running = false;

	run(
		task: (signal: AbortSignal) => Promise<T>,
		options: { signal?: AbortSignal; timeoutMs?: number } = {},
	): Promise<ReloadOutcome<T>> {
		return new Promise((resolve, reject) => {
			const request: Request<T> = {
				task,
				signal: options.signal,
				timeoutMs: options.timeoutMs,
				resolve,
				reject,
			};
			if (request.signal?.aborted) {
				resolve({ kind: "cancelled" });
				return;
			}
			this.active?.cancel();
			this.latest?.resolve({ kind: "cancelled" });
			this.latest = request;
			this.start();
		});
	}

	private start(): void {
		if (this.running) return;
		this.running = true;
		void this.drain();
	}

	private async drain(): Promise<void> {
		while (this.latest) {
			const request = this.latest;
			this.latest = null;
			if (request.signal?.aborted) {
				request.resolve({ kind: "cancelled" });
				continue;
			}
			try {
				request.resolve(await this.execute(request));
			} catch (error) {
				request.reject(error);
			}
		}
		this.running = false;
	}

	private async execute(request: Request<T>): Promise<ReloadOutcome<T>> {
		const controller = new AbortController();
		const signal = request.signal
			? AbortSignal.any([request.signal, controller.signal])
			: controller.signal;
		let reason: "cancelled" | "timedOut" | null = null;
		const cancel = (next: "cancelled" | "timedOut") => {
			if (reason) return;
			reason = next;
			controller.abort();
		};
		const onExternalAbort = () => cancel("cancelled");
		request.signal?.addEventListener("abort", onExternalAbort, { once: true });
		const timer =
			request.timeoutMs === undefined
				? undefined
				: setTimeout(() => cancel("timedOut"), request.timeoutMs);
		this.active = { cancel: () => cancel("cancelled") };

		const abortedOutcome = (): ReloadOutcome<T> | null => {
			switch (reason) {
				case "timedOut":
					return { kind: "timedOut", timeoutMs: request.timeoutMs ?? 0 };
				case "cancelled":
					return { kind: "cancelled" };
				default:
					return null;
			}
		};

		try {
			const value = await request.task(signal);
			return abortedOutcome() ?? { kind: "completed", value };
		} catch (error) {
			const aborted = abortedOutcome();
			if (aborted) return aborted;
			throw error;
		} finally {
			if (timer) clearTimeout(timer);
			request.signal?.removeEventListener("abort", onExternalAbort);
			this.active = null;
		}
	}
}
