export const WATCHED_FILES = [".envrc", "flake.nix", "flake.lock", "devshell.toml"] as const;
export const SENTINEL_VAR = "PI_DIRENV";
export const MAX_REPORTED_COMMANDS = 40;
export const MAX_REPORTED_DIRS = 15;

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
}
