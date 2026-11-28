# pi-direnv

A [pi](https://github.com/earendil-works/pi) extension that loads a project's
[direnv](https://direnv.net/) environment into Pi's bash tool and keeps it up to
date as you change your dev shell. Add a package to your Nix flake, reload, and
use it without restarting Pi.

## What it does

- Loads the project's `.envrc` environment when a Pi session starts. The agent's
  bash tool and `!` / `!!` commands use it.
- Reloads the environment after changes to `.envrc`, `flake.nix`, `flake.lock`,
  or `devshell.toml`; new packages and variables are available right away.
- Reminds the agent when the environment needs reloading. The agent can reload it
  automatically, or you can use `/direnv reload`.
- Provides `/direnv` for status, `/direnv reload` to reload, and
  `/direnv allow` to approve the `.envrc` and reload.

## Install

Install for your user (all projects):

```bash
pi install git:github.com/NotLebedev/pi-direnv@0.1.0
```

To install for the current project instead (requires project trust):

```bash
pi install --local git:github.com/NotLebedev/pi-direnv@0.1.0
```

You can also add `git:github.com/NotLebedev/pi-direnv@0.1.0` to the `packages`
list in your Pi settings.

You need `direnv` on your `PATH`, a `.envrc` in the project root, and an approved
`.envrc`. Approve it yourself with `direnv allow` (or `/direnv allow` in Pi).
The extension never approves `.envrc` files automatically.

Optionally add an instruction to your agent prompt or project instructions.
pi-direnv provides the reload tool, but doesn't decide when the agent should
change a project's dev shell. For example:

```
When a project uses a Nix flake, you may update its dev shell if a required tool
is missing or the user asks for changes to the development environment. After
editing flake.nix, flake.lock, devshell.toml, or .envrc, call direnv_reload
before using the updated environment.
```

## Quick start

For a Nix flake project, put this in `.envrc`:

```bash
use flake
```

Define a dev shell in `flake.nix`, then approve the environment and start Pi:

```bash
direnv allow
pi
```

## Reload workflow

1. At session start, pi-direnv loads `.envrc` so the agent's bash commands use
   the project's environment.
2. You or the agent adds a package or changes configuration in the flake.
3. pi-direnv marks the environment stale and reminds the agent to call
   `direnv_reload`. This reloads direnv and injects the updated environment into
   the bash tool.
4. The agent can now use the new package in bash, without restarting Pi.

You can also reload manually with `/direnv reload`. If `.envrc` changed, approve
it first with `/direnv allow`.

## Compatibility

Another extension that overrides Pi's `bash` tool can prevent this extension
from applying the environment. If the dev shell is not available in bash, remove
the conflicting extension or make sure pi-direnv loads first; then run
`/reload`.

## Development

Requires Node.js 22.19 or newer. With Nix, enter the provided development shell
using `nix develop`, then run:

```bash
npm install
npm test
npm run typecheck
```
