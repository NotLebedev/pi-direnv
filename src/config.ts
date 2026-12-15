export const SENTINEL_VAR = "PI_DIRENV";
export const MAX_REPORTED_COMMANDS = 40;
export const MAX_REPORTED_DIRS = 15;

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
	variablesAdded: string[];
	variablesChanged: string[];
	variablesRemoved: string[];
	pathAdded: string[];
	pathRemoved: string[];
	newCommands: string[];
	commandsTruncated: boolean;
	totalVars: number;
	firstLoad: boolean;
	summary: string;
	errorMessage?: string;
}

export interface LoadOptions {
	signal?: AbortSignal;
	onStderrLine?: (line: string) => void;
	/** Timeout for the whole reload call, including queue wait, when set by the tool. */
	timeoutMs?: number;
}
