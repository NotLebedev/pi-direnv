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
# or copy the single file:
mkdir -p ~/.pi/agent/extensions/pi-direnv && cp direnv.ts ~/.pi/agent/extensions/pi-direnv/
```

Project-local (`.pi/extensions/pi-direnv/direnv.ts`, requires project trust):

```bash
mkdir -p .pi/extensions && cp direnv.ts .pi/extensions/pi-direnv.ts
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

## Notes

- If `.envrc` itself was edited, direnv blocks evaluation until it is
  re-approved. `direnv_reload` reports that clearly; the user approves via
  `/direnv allow` or `direnv allow` in their terminal. The agent cannot
  approve it for you — that is direnv's safety model, kept intact.
- The initial load happens in the background at session start; the first bash
  tool call waits for it to finish so commands always see the dev shell.
- Variables removed from the flake are actively unset in spawned shells
  (the previous overlay's keys are tracked and deleted on reload).
- Projects without `.envrc` are left completely untouched — no tools are
  registered and bash behaves exactly like the built-in one.
