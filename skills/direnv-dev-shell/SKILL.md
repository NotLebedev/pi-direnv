---
name: direnv-dev-shell
description: Add or update tools and environment variables in a project's Nix dev shell, then reload and verify direnv. Use when a required command is missing from the current Bash environment or the user requests dev-shell, flake, or direnv configuration changes in a project using pi-direnv.
---

# Manage a project dev shell

Use this workflow when the task needs a command that is not available in the current Bash environment, or when the user asks to change the project's dev shell. A missing command required to complete the task is sufficient reason to make a minimal dev-shell change; do not add unrelated packages.

## Inspect before changing

1. Check the current environment first: use Bash `command -v <command>` and, when relevant, `<command> --version`. Do not add a tool that is already available and sufficient.
2. Read the repository's `AGENTS.md` and inspect the existing environment setup (`.envrc`, `flake.nix`, `flake.lock`, `devshell.toml`, or other documented shell configuration). Follow the project's existing conventions and edit the correct dev shell.
3. If the project uses a Nix flake, identify the package attribute that provides the requested executable; package and executable names may differ. Add only the necessary package to the intended shell. Add environment variables to that shell only when needed, and never put secrets in a flake. Do not name project variables with the `DIRENV_` prefix: pi-direnv filters that prefix as direnv-internal state.
4. Do not update unrelated inputs or regenerate `flake.lock` broadly. Change the lockfile only when a required input change or Nix operation calls for it.
5. If the project has no configured dev shell, do not invent one unless the user asked for that setup. Explain the situation and ask only for information needed to make the requested change safely.

## Reload and verify

After editing `.envrc`, `flake.nix`, `flake.lock`, or `devshell.toml`, call the current Pi session's `direnv_reload` tool before using the changed environment. A successful reload replaces the environment; it is not a merge. Check the tool result: the status should be `loaded`, and `env_applied` should not be false. A blocked or failed reload does not make new tools available; do not claim success based only on the file edit.

Then use this session's Bash to verify the exact command with `command -v` and, if practical, run a small version or help check. For environment variables, print the expected variable or otherwise verify the expected value without exposing secrets. Continue the original task only after verification succeeds. If the new command is still missing, report what failed and inspect the reload result and Bash-tool ownership/conflict warning rather than silently switching to a different shell.

Environment reloads are scoped to one Pi process/session. If a subagent edits the flake and calls `direnv_reload`, that updates the subagent's Bash environment only. The parent agent must call its own `direnv_reload` after the shared file changes before using the new package or variables.

## Report and clean up changes

Tell the user when you change a dev-shell file: name the package or setting, the file changed, and that it affects people who load this project's dev shell. A one-off tool addition is valid when it unblocks the task, but do not silently turn it into a permanent project dependency. Before wrapping up, remove a task-only package addition unless it is needed for the project's normal development or the user explicitly asked to keep it. Preserve unrelated edits, reload this Pi session after cleanup if you still need the shell, and report whether the change was retained or reverted. Do not create a commit unless the user asks; only recommend retaining a dependency for the shared flake when there is a project-wide reason for contributors to have it.

## Approval and safety

Never run `direnv allow` or otherwise approve `.envrc` automatically. If direnv reports that `.envrc` is blocked, stop and ask the user to approve it with `direnv allow` or `/direnv allow`; do not bypass the block. Do not overwrite an existing project environment configuration just to make a package available.
