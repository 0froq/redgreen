# redgreen

Test-first regression proof for pull requests and branches.

When a reviewer suspects a bug in a PR or branch, a regression test that fails on the target head is executable evidence. `redgreen` prepares a worktree, verifies the two manual commits (a failing regression test commit and a fixing commit) against a baseline, records minimal evidence, and helps publish a generated redgreen PR and comment.

Package name: `@froq/redgreen`. Binary: `redgreen`. The name is not final.

## Requirements

- Node 24.21 or newer
- `git`
- `gh`, authenticated to GitHub (`gh auth status`)
- The repository's test runner, invoked through the configured command

## Development

```sh
pnpm install
pnpm test
pnpm check
pnpm build
```

`pnpm build` writes `dist/index.mjs` and `dist/cli.mjs`. The package binary is `bin.mjs`, which calls the built CLI.

## Commands

Run `redgreen --help` for the full list.

| Command                                           | Purpose                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `redgreen init [--force]`                         | Detect the test runner and write `redgreen.config.json` at the main checkout root. `--force` overwrites an existing config.                                                                                                                                                                                                                       |
| `redgreen start <target>`                         | Accept a PR URL, a branch URL (`https://github.com/<owner>/<repo>/tree/<branch>`), or `<owner>/<repo>#<branch>`. Create a worktree under `<git-dir>/.redgreen/worktrees/` and a new branch at the target head, run the configured `setup` command, and record the session.                                                                        |
| `redgreen verify [--no-baseline] [--no-preview]`  | Require exactly two commits after the start head. Run tests at the baseline (default), test commit, and fix commit. Infer target tests from the test commit diff, check they fail at the test commit without being baseline failures and pass at the fix commit with no new failures. Record evidence and open a local read-only dry-run preview. |
| `redgreen publish`                                | Require a verified session, a clean worktree, and an unchanged target head. Push both commits to the maintainer fork and open a redgreen PR toward the target branch. PR body is generated from the local record. For a PR target, post a generated comment on the original PR linking the new PR.                                                |
| `redgreen status`                                 | Show the start head, test and fix commits, current target head relation, CI state, comment, and fork PR.                                                                                                                                                                                                                                          |
| `redgreen watch [--interval 10s] [--timeout 30m]` | Poll CI on the fix commit until it finishes, then update the comment. Durations accept `ms`, `s`, or `m` suffixes, defaulting to milliseconds. For fork publications CI is `none` and the command finishes immediately.                                                                                                                           |
| `redgreen revert`                                 | Close the redgreen PR and clean up the dedicated worktree and local branch.                                                                                                                                                                                                                                                                       |

Every command accepts `--pr <url>` with a PR URL or branch URL to choose a session when more than one exists. Run inside a session worktree to select it implicitly.

## Exit codes

| Code | Meaning                                                                                                                       |
| ---- | ----------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Success.                                                                                                                      |
| `1`  | Verification gate not passed, or a test report is missing or unparseable. The working tree is restored to the session branch. |
| `2`  | Refused operation, manual action needed, usage or configuration error, or a failed external command.                          |

## Manual commits

`start` does not create commits. Inside the prepared worktree, a human or agent makes exactly two commits:

1. test commit: adds or updates a regression test that fails on the current implementation.
2. fix commit (HEAD): fixes the implementation so the regression test passes.

`verify` checks these two commits; it does not rewrite or commit them.

## Verification

`verify` uses the first commit diff to find changed files and intersects them with test cases from the test commit report:

- With baseline (default): target tests are failed tests in changed files that were not already failing on the baseline. On the fix commit every target must pass and `failing(fix) - failing(base)` must be empty.
- With `--no-baseline`: target tests are failed tests in changed files. On the fix commit every target must pass and `failing(fix) - failing(test)` must be empty.

The worktree is checked out to the baseline/test/fix commits in turn to run tests, then restored to the session branch even when a gate fails. Reports stay in the git common dir.

## Local dry-run preview

After a successful `verify`, the CLI starts a read-only local web page and prints its address. It shows the target PR or branch, baseline/test/fix SHAs, target test red-to-green results, baseline failures, the generated redgreen PR title/body, and the original PR comment preview when the target is a PR. The page has no publish or confirmation action in v1. Pass `--no-preview` to skip serving it.

## Configuration

`redgreen init` writes `redgreen.config.json` at the root of the main checkout:

```json
{
  "runner": "vitest",
  "command": "pnpm exec vitest run --reporter=junit --outputFile={report}",
  "report": {
    "format": "junit",
    "path": "redgreen/report.xml"
  },
  "setup": "pnpm install --frozen-lockfile"
}
```

- `command`: shell command template. `{report}` is replaced with the absolute report path. `{targets}` is replaced with quoted target test file paths if present.
- `report.format`: `junit`, `vitest-json`, `jest-json`, or `custom`.
- `report.path`: relative to the git common dir (or absolute), so reports never land in the work tree. Each session and phase gets a unique sibling filename derived from this path.
- `report.adapter`: path to an adapter module for `custom` (or any format override). Export `parseReport(text, context)` returning an array of test cases.
- `setup`: optional command run in the new worktree by `start`.

## Local records

Session records, logs, and worktrees live under `<git-common-dir>/.redgreen/`, outside the work tree:

```text
<git-common-dir>/.redgreen/
  sessions/<owner>/<repo>/<number-or-branch-slug>/record.json
  sessions/<owner>/<repo>/<number-or-branch-slug>/logs/{base,test,fix}.log
  sessions/<owner>/<repo>/<number-or-branch-slug>/logs/*-report.*
  worktrees/<owner>-<repo>-<number-or-branch-slug>/
```

State moves `started -> verified -> published -> reverted`. CI state is stored separately and never rewrites red or green evidence.

## Agent skill

The package ships an agent skill at `skills/froq-redgreen/SKILL.md`. Copy it into an agent's skills directory to guide that agent through start, manual red/green commits, verify, and publish.

## Limits

- Results are from local runs and may differ from GitHub runners.
- Preview is read-only in v1; a future workbench can start at `start`.
- No web app, slash commands, TUI, or remote test execution in v1.
- The fork branch is not replayed automatically when the original PR head moves.
- Revert removes the dedicated worktree and local branch after reverting.
