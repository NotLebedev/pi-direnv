import { MAX_REPORTED_DIRS, type DirenvState, type LoadResult } from "./config.ts";

export function buildSummary(result: LoadResult): string {
	if (result.status === "blocked") {
		return [
			"`.envrc` changed and is blocked by direnv.",
			"It must be approved by the user before the environment can be reloaded:",
			"  - the user runs `direnv allow` in their terminal, or",
			"  - the user runs the /direnv allow command in pi.",
			result.totalVars
				? "The bash tool still uses the previously loaded environment."
				: "No direnv environment is currently loaded.",
		].join("\n");
	}
	if (result.status === "disabled") {
		return "No `.envrc` found in the project; direnv integration is inactive.";
	}
	if (result.status === "error") {
		const previous = result.totalVars ? "\nThe bash tool still uses the previously loaded environment." : "";
		return `direnv reload failed: ${result.errorMessage ?? "unknown error"}${previous}`;
	}

	const lines = [
		result.firstLoad
			? `direnv environment loaded (${result.totalVars} variables).`
			: `direnv environment reloaded (${result.totalVars} variables).`,
	];
	const changes = [
		result.variablesAdded.length ? `${result.variablesAdded.length} added` : "",
		result.variablesChanged.length ? `${result.variablesChanged.length} changed` : "",
		result.variablesRemoved.length ? `${result.variablesRemoved.length} removed` : "",
	].filter(Boolean);
	if (!result.firstLoad && changes.length) lines.push(`Variables since last load: ${changes.join(", ")}.`);
	if (result.variablesAdded.length) {
		lines.push(`Added variables: ${result.variablesAdded.slice(0, 20).join(", ")}`);
	}
	if (result.pathAdded.length) {
		lines.push(`PATH: ${result.pathAdded.length} new director${result.pathAdded.length === 1 ? "y" : "ies"}:`);
		for (const dir of result.pathAdded.slice(0, MAX_REPORTED_DIRS)) lines.push(`  ${dir}`);
		if (result.pathAdded.length > MAX_REPORTED_DIRS) {
			lines.push(`  ...and ${result.pathAdded.length - MAX_REPORTED_DIRS} more`);
		}
	}
	if (result.pathRemoved.length) {
		lines.push(`PATH: ${result.pathRemoved.length} directories removed from the environment.`);
	}
	if (result.newCommands.length) {
		lines.push(
			`New commands available in the bash tool: ${result.newCommands.join(", ")}` +
				(result.commandsTruncated ? " (list truncated)" : ""),
		);
	}
	lines.push("The bash tool now runs with this environment.");
	return lines.join("\n");
}

export function footerText(state: DirenvState, varCount: number, lastError: string): string {
	switch (state) {
		case "disabled":
			return "direnv: off";
		case "loading":
			return "direnv: loading…";
		case "loaded":
			return `direnv: ${varCount} vars`;
		case "stale":
			return `direnv: stale (${varCount} vars) — direnv_reload`;
		case "error":
			return `direnv: error — ${lastError.slice(0, 60)}`;
	}
}

export function statusText(state: DirenvState, varCount: number, lastError: string): string {
	switch (state) {
		case "disabled":
			return "direnv integration: disabled (no .envrc in this project)";
		case "loading":
			return "direnv integration: environment is loading…";
		case "loaded":
			return `direnv integration: active, ${varCount} variables loaded from .envrc`;
		case "stale":
			return "direnv integration: STALE — a watched file changed; run /direnv reload (or the direnv_reload tool)";
		case "error":
			return `direnv integration: error — ${lastError}`;
	}
}

export function resultSeverity(result: LoadResult): "info" | "warning" | "error" {
	if (result.status === "loaded" || result.status === "disabled") return "info";
	return result.status === "blocked" ? "warning" : "error";
}
