export const SENTINEL_VAR = "PI_DIRENV";

/** One entry of direnv's own watch list (`DIRENV_WATCHES`). */
export interface WatchEntry {
	path: string;
	/** Whole seconds, as recorded by direnv. */
	modtime: number;
	exists: boolean;
}

export type DirenvState = "disabled" | "loading" | "loaded" | "stale" | "error";
export type LoadStatus = "loaded" | "blocked" | "error" | "disabled";

export interface LoadResult {
	status: LoadStatus;
	totalVars: number;
	firstLoad: boolean;
	summary: string;
	errorMessage?: string;
}

export interface LoadOptions {
	signal?: AbortSignal;
	onStderrLine?: (line: string) => void;
	/** Timeout for this reload once it becomes active, when set by the tool. */
	timeoutMs?: number;
}
