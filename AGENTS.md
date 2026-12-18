# AGENTS.md

Guidance for coding agents working in this repository.

## Stack

- Node 24.21 pinned in `mise.toml`, pnpm 12.11.2 via `packageManager`.
- TypeScript ESM, strict, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, no path aliases, explicit imports with `.ts` extensions.
- Vite+ (`vp`) for build, lint, format, and test. Vitest 5 for tests.
- `pnpm check` is the gate: lint, format check, typecheck. `pnpm test` runs the suite. `pnpm build` runs `vp pack`.

## Layout

- `src/commands/` holds one module per CLI command.
- `src/cli.ts` parses arguments and dispatches to commands. `bin.mjs` calls the built `dist/cli.mjs`.
- Pure logic sits beside its tests: `config.ts`, `report.ts`, `gates.ts`, `state.ts`, `comment.ts`, `runner.ts`.
- `src/github.ts` wraps `gh` calls, `src/git.ts` wraps git calls, `src/runtime.ts` wraps child processes.
- `src/test-helpers.ts` builds temporary git fixtures with bare remotes and a fake `gh` shim for flow tests.

## Conventions

- Test files live next to source as `foo.test.ts`.
- Write a failing test before changing behavior.
- Keep session records and logs inside the git common dir, never in the work tree.
- Test IDs are `<suite>::<name>`. Do not change this format without updating `report.ts`, `gates.ts`, and the comment template together.
- Comments and fork PR bodies are generated from session records only. Do not add freeform text parameters.
- Commit messages use Conventional Commits. Allowed types exclude `chore`.
- Run `pnpm check` and `pnpm test` before committing.
