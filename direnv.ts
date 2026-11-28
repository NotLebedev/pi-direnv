import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerDirenvExtension } from "./src/extension.ts";

/** Load the project's direnv environment into Pi's bash and user-bash tools. */
export default function direnv(pi: ExtensionAPI): void {
	registerDirenvExtension(pi, import.meta.url);
}
