# Contributor guidance

- Never approve `.envrc` automatically. Approval via `direnv allow` must remain
  an explicit user action.
- Treat reloads as replacement, not a merge: a successful export must remove
  variables no longer present; blocked or failed reloads must keep the previous
  usable environment.
- Preserve support for launching Pi from an already direnv-activated shell.
  When preparing a fresh export, scrub only launch-time direnv additions and
  retain unrelated `PATH` entries. See `test/environment.test.ts`.
- Environment injection depends on owning Pi's `bash` tool. Preserve the
  conflict detection and warning if another extension owns it.
- Before submitting changes, run `npm test` and `npm run typecheck`.
