---
name: direnv-dev-shell
description: Add or update tools and environment variables in a project's Nix dev shell, then reload and verify direnv. Use when a required command is missing from the current Bash environment or the user requests dev-shell, flake, or direnv configuration changes in a project using pi-direnv.
---

# Manage a project dev shell

Use this workflow when a command needed for the task is missing, or when the user asks to change the project's dev shell. A missing command is sufficient reason for a minimal dev-shell change; do not add unrelated packages.

## Inspect before changing

1. Confirm the command is really missing: `command -v <command>`, then `<command> --version`. Never add a tool that is already available.
2. Read the project's `AGENTS.md` and its existing dev-shell config (`.envrc`, `flake.nix`, `devshell.toml`, ...), and extend that rather than adding a second setup.
3. In a flake, find the attribute that provides the executable — package and binary names often differ — and add only what is needed. Never put secrets in a flake.
4. Do not update unrelated inputs or regenerate `flake.lock` broadly.
5. If the project has no dev shell, do not invent one; explain what is missing and ask.

## Reload and verify

After changing anything that influences the dev shell (`.envrc`, flake inputs, or any other file direnv tracks), call the current Pi session's `direnv_reload` tool. Treat the change as unverified until then. The tool times out after 5 minutes by default, which is enough for most changes. Increase `timeout` only when you expect a build that genuinely needs longer; do not raise it just to add packages that should come from a binary cache. Network problems or build mistakes can otherwise leave the call hanging for a long time.

Verify with this session's Bash: `command -v <command>` plus a version or help check, and print expected variables without exposing secrets. A blocked or failed reload does not make new tools available — do not report success based only on the file edit.

## Report and clean up

Tell the user what you changed (package or setting, and file) and that it affects everyone who loads this dev shell. Remove a task-only addition before wrapping up unless it belongs in the project's normal development; do not commit unless asked.

Never run `direnv allow` yourself. If direnv reports `.envrc` as blocked, ask the user to approve it with `/direnv allow`.
