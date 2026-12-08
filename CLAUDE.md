# CLAUDE.md

Guide for agents that work in this repository. Read `CODING_STANDARDS.md`, `CONTEXT.md` and the ADRs in `docs/adr/` first.

## Layout

npm workspaces: `packages/*` (the watchers and shared code), `tools/*` (checks, deploy, migrate), `scripts/sandcastle-loop` (the shared Sandcastle loop). Node 22, TypeScript strict, ES modules.

## Commands

| Task | Command |
| --- | --- |
| Install | `npm ci` (`npm install` after a new dependency or workspace) |
| Typecheck | `npm run typecheck` |
| Tests | `npm test` (one file: `npx vitest run --testTimeout=30000 <file>`; never watch mode) |
| CRAP (every function below 6) | `npm run crap` |
| All pre-commit checks | `bash scripts/precommit.sh` (format, lint, typecheck, tests, coverage, CRAP) |
| The checks of CI on this computer | `npm run check` |

## Rules

- Write a failing test first, then the code. Keep functions small: CRAP below 6.
- No personal data (no real names, schools, e-mail addresses, chat IDs, local paths). Use invented data: `Child One`, `Example School`, chat ID `1000001`. Fake secret values in tests look like `ghp_FAKE0123456789`.
- Secret values never go into code, tests, logs or the database. Use secret NAMES. Logs go through `scripts/sandcastle-loop/redact-filter.mts`.
- Tests use no network and no live Service (Librus, ActiveNow, Edusky, Mondo), no real Supabase project, no real Telegram chat. Use fakes.
- The bot never pays and never sends a transfer.
- Do not edit `.github/`, `.sandcastle/`, `.claude/`, `docs/PRD.md` or `docs/issues-draft.md` in a loop issue. If CI must change, write the exact change in an issue comment.
- Write code, comments, docs and commit messages in ASD-STE100 Simplified Technical English.

## Merge gate

GitHub Actions is the merge gate (`CI`: jobs `build`, `sql`, `secrets`). `main` has branch protection. The loop squash-merges its own PR only when every required job on the exact head SHA is `success`, with `--match-head-commit`. No admin override. Loop state (pid, lock, status with `last_progress_at`) is in `/workspace/automations-state/`, not in `/tmp`. See `scripts/sandcastle-loop/README.md`.

## Commits

Start the message with the issue (`RALPH: #<N>`). Describe the task, the key decisions and the files. End with a `## Verification` section: the exact command and the last lines of its real output.
