import type { DirenvState } from "./config.ts";

const DEFAULT_ACTION = "Call direnv_reload before running commands that need the new environment.";

/** Model-visible reminder attached to a tool result when the environment went stale. */
export function staleReminder(reason: string, action = DEFAULT_ACTION): string {
	return `[direnv] ${reason} ${action}`;
}

/**
 * At most one change nag and one failure nag per stale episode, so a multi-file
 * edit or a run of commands cannot repeat the reminder on every result. The
 * extension starts a new episode after each load that ends `loaded`.
 */
export class StaleNags {
	private changeTaken = false;
	private failureTaken = false;

	/** `transitioned` is true only when this call is what made the env stale. */
	takeChange(transitioned: boolean): boolean {
		if (!transitioned || this.changeTaken) return false;
		this.changeTaken = true;
		return true;
	}

	takeFailure(state: DirenvState): boolean {
		if (state !== "stale" || this.failureTaken) return false;
		this.failureTaken = true;
		return true;
	}

	reset(): void {
		this.changeTaken = false;
		this.failureTaken = false;
	}
}
