# pi-direnv

A [pi](https://github.com/earendil-works/pi) extension that loads the project's
[direnv](https://direnv.net/) environment (`.envrc`, e.g. `use flake`) into the
agent's **bash tool**, and lets the agent **reload it after the nix flake
changes**.

## What it does

1. **Environment injection** — On session start the extension runs
   `direnv export json` in the project root (with a scrubbed environment so
   the export is the *complete* dev shell, independent of how pi itself was
   started), and overrides the built-in `bash` tool with an identical one whose
   `spawnHook` merges the direnv variables (including `PATH`) into every
   spawned command. `DIRENV_*` bookkeeping variables are filtered out.
   Every injected environment also sets `PI_DIRENV=1`, so scripts can detect
   it and the extension can self-verify its injection (see Compatibility).
2. **`direnv_reload` tool** — The agent calls this after editing `flake.nix`,
   `flake.lock`, `devshell.toml`, or `.envrc`. It re-runs `direnv export json`
   (nix rebuilds the dev shell if the flake changed — progress lines are
   streamed while it runs) and swaps the injected environment. The result tells
   the model exactly what changed: variables added/changed/removed, new `PATH`
   directories, and the **new commands that became available**, so it knows
   what it can use immediately.
3. **Staleness tracking** — A file watcher marks the environment stale in the
   status footer when `flake.nix`, `flake.lock`, `devshell.toml`, or `.envrc`
   changes on disk, and `edit`/`write` tool results touching those files are
   annotated with a reminder to call `direnv_reload`.
4. **`/direnv` command** — `/direnv` (status), `/direnv reload` (manual
   reload), `/direnv allow` (runs `direnv allow`, then reloads).
5. **`!` / `!!` user commands** — also run with the direnv environment
   applied.

## Install

Global (all projects):

```bash
git clone <this repo> ~/.pi/agent/extensions/pi-direnv
```

Project-local (requires project trust):

```bash
git clone <this repo> .pi/extensions/pi-direnv
```

Or quickly test it: `pi -e ./direnv.ts`

Requirements: `direnv` in `PATH`, a `.envrc` in the project root, and the
`.envrc` approved with `direnv allow` (done by the *user*, from their own
terminal — the extension deliberately never auto-approves a changed `.envrc`).

## Sample project setup

```bash
# .envrc
use flake
```

```nix
# flake.nix
{
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  outputs = { self, nixpkgs }:
    let pkgs = nixpkgs.legacyPackages.x86_64-linux;
    in {
      devShells.x86_64-linux.default = pkgs.mkShell {
        packages = [ pkgs.hello ];
      };
    };
}
```

```bash
direnv allow
pi
```

## The reload workflow

You (or the agent) edit `flake.nix` to add a package:

```diff
-        packages = [ pkgs.hello ];
+        packages = [ pkgs.hello pkgs.cowsay ];
```

The `write`/`edit` tool result carries a note that the environment is stale.
The agent calls `direnv_reload`:

```
direnv environment reloaded (66 variables).
Variables since last load: 3 added, 5 changed.
PATH: 1 new directory:
  /nix/store/2yyf4…-cowsay-3.8.4/bin
New commands available in the bash tool: cowsay
The bash tool now runs with this environment.
```

`cowsay` is now callable through the bash tool — no restart of pi needed.

## Compatibility

**Incompatible with any other extension that also overrides the `bash` tool**
(e.g. `pi-ssh` and similar SSH workspace/remote-execution wrappers).

Everything this extension does is delivered through its `bash` tool override.
pi merges same-name extension tools **first-registered-wins, silently** — if
another extension registers a `bash` tool first, that extension's tool runs
instead, and the dev shell environment will **not** be applied to any bash
command. This failure mode is invisible: pi itself was often started from a
direnv-activated shell, so commands still *appear* to work (they inherit pi's
own environment) while freshly reloaded packages and variables never show up.

The extension defends against this in two ways:

- **Startup check** — after the initial load it compares the registry's
  `bash` tool identity against its own. If another extension owns it, you get
  a warning notification and the status footer shows
  `direnv: N vars — env NOT applied (bash: <owner>)`.
- **`direnv_reload` self-check** — every successful reload prints
  `PI_DIRENV` through the *actual* bash tool the agent uses and verifies
  the sentinel comes back. If not, the reload result carries a loud
  `WARNING: the dev shell env is NOT reaching the bash tool…` line (and
  `env_applied: false` in the structured result), so the agent knows the
  packages it just "reloaded" are still unusable.

If you see either warning, remove the conflicting extension (or make sure
this extension loads before it) and run `/reload`.

## Notes

- If `.envrc` itself was edited, direnv blocks evaluation until it is
  re-approved. `direnv_reload` reports that clearly; the user approves via
  `/direnv allow` or `direnv allow` in their terminal. The agent cannot
  approve it for you — that is direnv's safety model, kept intact.
- The initial load happens in the background at session start; the first bash
  tool call waits for it to finish so commands always see the dev shell.
- A failed, cancelled, or blocked reload keeps the previously loaded
  environment active. Deleting `.envrc` disables and clears it instead.
- Variables removed from the flake are actively unset in spawned shells
  (the previous overlay's keys are tracked and deleted on reload).
- Launching pi from a shell where direnv had already loaded is fully
  supported: the inherited `DIRENV_DIFF` records exactly what direnv added
  to the launching shell, and that frozen launch-time snapshot is scrubbed
  from the base environment. System packages (git, ...) survive reloads,
  while dev-shell packages removed from the flake disappear — the same
  semantics as reloading direnv in a normal shell. When `DIRENV_DIFF` is
  absent (pi launched outside a direnv directory) the behavior is unchanged.
- Projects without `.envrc` are left untouched: no tools are registered at
  session start and bash behaves exactly like the built-in one. Running
  `/direnv reload` or `/direnv allow` after creating `.envrc` activates them.

## Code layout

- `direnv.ts` — stable Pi package entry point.
- `src/extension.ts` — Pi tools, command, events, UI, and file watcher.
- `src/environment.ts` — session state, export parsing, environment diffs,
  launch-time `DIRENV_DIFF` handling, and environment application.
- `src/process.ts` — bounded, cancellable `direnv export` subprocess.
- `src/report.ts` — human-readable reload and status messages.
- `src/config.ts` — shared constants and types.

## Development

Requires Node.js 22.19 or newer. With Nix on x86_64/aarch64 Linux or
Apple Silicon macOS, enter the provided Node.js 22 shell directly:

```bash
nix develop
```

Or run `direnv allow` once to enter it automatically through the root `.envrc`.
Then install dependencies and run the checks:

```bash
npm install
npm test
npm run typecheck
```

You can also run the checks without entering the shell:

```bash
nix develop -c npm test
nix develop -c npm run typecheck
```

The tests use Node's built-in test runner and do not require a Pi session or
an approved `.envrc`.
