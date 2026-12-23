# Changelog

## 0.3.0

### Added
- `direnv_reload` tool timeout parameter (default 5 minutes, configurable per call).
- Cancellation support for reloads via `/direnv cancel`, tool cancellation, and reload replacement.
- Last-one-wins semantics for concurrent reloads: a newer reload cancels and replaces an active one.
- `env_applied` flag and clearer tool schema descriptions to report bash tool injection conflicts.
- `CHANGELOG.md`.

### Changed
- `direnv_reload` is now registered even if the initial reload is cancelled or fails.
- Process cleanup runs direnv in its own process group and escalates signals to terminate children cleanly.
- Routine user notifications and verbose reload summaries were removed; `direnv_reload` output now reports only status and environment-application state.
- Removed per-reload variable, PATH, and new-command tracking.

## 0.2.1

- Properly report nix-direnv fallback evaluation failures instead of treating the cached environment as a successful reload.

## 0.2.0

- Track direnv changes using direnv's own watch list.
- Search for `.envrc` upward from the working directory.
- Add the `direnv-dev-shell` skill.
- Simplify and refine stale-environment reminders.

## 0.1.0

- Initial release.
