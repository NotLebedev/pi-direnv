# pi-direnv

[![npm](https://img.shields.io/npm/v/@notlebedev/pi-direnv)](https://www.npmjs.com/package/@notlebedev/pi-direnv)
[![CI](https://github.com/NotLebedev/pi-direnv/actions/workflows/ci.yml/badge.svg)](https://github.com/NotLebedev/pi-direnv/actions/workflows/ci.yml)

A [pi](https://github.com/earendil-works/pi) extension that loads a project's
[direnv](https://direnv.net/) environment into Pi's bash tool and keeps it up to
date as you change your dev shell. Add a package to your Nix flake, reload, and
use it without restarting Pi.

## What it does

- Loads the project's `.envrc` environment when a Pi session starts. Like
  direnv itself, `.envrc` is discovered by walking up from the session's working
  directory, and the loaded environment applies to the whole tree rooted at the
  `.envrc` directory. The agent's bash tool and `!` / `!!` commands use it.
- Reloads the environment when the dev shell's inputs change. It uses direnv's
  own record of the files it tracks (`DIRENV_WATCHES`), so `watch_file` /
  `watch_dir` entries and flake inputs are honored without configuration; new
  packages and variables are available to agent right away.
- Reminds the agent when the environment needs reloading. The agent can reload it
  automatically, or you can use `/direnv reload`.
- Provides `/direnv` for status, `/direnv reload` to reload, and
  `/direnv allow` to approve the `.envrc` and reload.

## Install

Install the published package for your user (all projects):

```bash
pi install npm:@notlebedev/pi-direnv
```

To install for the current project instead (requires project trust):

```bash
pi install --local npm:@notlebedev/pi-direnv
```

Pin a version with `@0.3.0`, for example
`npm:@notlebedev/pi-direnv@0.3.0`. You can also add the package to the
`packages` list in your Pi settings, or install straight from git:

```bash
pi install git:github.com/NotLebedev/pi-direnv@v0.3.0
```

See package in [Pi package gallery](https://pi.dev/packages/@notlebedev/pi-direnv).

You need `direnv` on your `PATH`, a `.envrc` in the project root, and an approved
`.envrc`. Approve it yourself with `direnv allow` (or `/direnv allow` in Pi).
The extension never approves `.envrc` files automatically.

pi-direnv includes a `direnv-dev-shell` skill for tasks that need a missing
command or require changes to the project's dev shell. It guides the agent to
make minimal shell changes, call `direnv_reload`, and verify the updated Bash
environment. It also tells the user when a dev-shell file changes and treats
task-only package additions as temporary unless they are needed project-wide.
The skill preserves the explicit `.envrc` approval boundary. Pi can load it
automatically when relevant; invoke it directly with `/skill:direnv-dev-shell`
when needed.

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
2. You or the agent adds a package or changes dev-shell configuration.
3. pi-direnv notices that direnv's tracked inputs changed, marks the environment
   stale, and reminds the agent to call `direnv_reload`. This tool reloads direnv
   and injects the updated environment into the bash tool.
4. The agent can now use the new package in bash, without restarting Pi.

You can also reload manually with `/direnv reload`. If `.envrc` changed, approve
it first with `/direnv allow`. Reloads started at session start, by `/direnv allow`,
or by `/direnv reload` can be stopped with `/direnv cancel`. Agent-initiated
`direnv_reload` tool calls cancel with Esc like any other tool call.

Only the `direnv_reload` tool has an automatic timeout: 5 minutes by default. The
agent can pass an optional `timeout` in seconds to shorten or extend that limit.
Manual and startup reloads wait until they finish or are cancelled. A newer reload
replaces any reload that is active or waiting.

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
