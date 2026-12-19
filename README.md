# redgreen

Test-first regression proof for pull requests and branches.

When a reviewer suspects a bug in a PR or branch, a regression test that fails on the target head is executable evidence. `redgreen` drives that flow from the command line: create a worktree at the target head, prove the new test fails, commit the test, apply the fix, prove the target passes without new failures, then push both commits to the maintainer fork and open a redgreen PR toward the contributor or target branch.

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

| Command                                           | Purpose                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `redgreen init [--force]`                         | Detect the test runner and write `redgreen.config.json` at the main checkout root. `--force` overwrites an existing config.                                                                                                                                                                                                         |
| `redgreen start <target>`                         | Accept a PR URL, a branch URL (`https://github.com/<owner>/<repo>/tree/<branch>`), or `<owner>/<repo>#<branch>`. Fetch the target head, create a dedicated worktree and branch under the git common dir, run the configured `setup` command, and record the session. Refuses closed PRs, existing sessions, and existing worktrees. |
| `redgreen prove --file <path>` / `--id <test-id>` | Run the configured tests, parse the structured report, require every target test to fail with an assertion, commit the working tree changes as the test commit, and record the red evidence.                                                                                                                                        |
| `redgreen fix`                                    | Run the tests again, require every target test to pass and no new failures against the red failing set, commit the working tree changes as the fix commit, and record the green evidence.                                                                                                                                           |
| `redgreen publish`                                | Require a clean worktree and an unchanged target head. Push both commits to the maintainer fork and open a redgreen PR toward the contributor branch (PR target) or target branch (branch target). For a PR target, post one generated comment on the original PR linking the redgreen PR.                                          |
| `redgreen status`                                 | Show the start head, test and fix commits, current target head relation, CI state, comment, and fork PR.                                                                                                                                                                                                                            |
| `redgreen watch [--interval ms] [--timeout ms]`   | Poll CI on the fix commit until it finishes, then edit the comment with the CI result. For fork publications CI is `none` and the command finishes immediately. Exits 2 on timeout or a closed PR.                                                                                                                                  |
| `redgreen revert`                                 | Withdraw published evidence by closing the fork PR and cleaning up the dedicated worktree and local branch.                                                                                                                                                                                                                         |

Every command accepts `--pr <url>` with a PR URL or branch URL to choose a session when more than one exists. Run inside a session worktree to select it implicitly.

## Exit codes

| Code | Meaning                                                                                                           |
| ---- | ----------------------------------------------------------------------------------------------------------------- |
| `0`  | Success.                                                                                                          |
| `1`  | Red or green gate not passed, or the test report is missing or unparseable. The working tree is left uncommitted. |
| `2`  | Refused operation, manual action needed, usage or configuration error, or a failed external command.              |

## Configuration

`redgreen init` writes `redgreen.config.json` at the root of the main checkout:

```json
{
  "runner": "vitest",
  "command": "pnpm exec vitest run --reporter=junit --outputFile={report} {targets}",
  "report": {
    "format": "junit",
    "path": "redgreen/report.xml"
  },
  "setup": "pnpm install --frozen-lockfile"
}
```

- `command`: shell command template. `{report}` is replaced with the absolute report path. `{targets}` is replaced with quoted target test file paths. When the template has no `{targets}`, the runner always runs the full suite and the gates compare failing sets between runs.
- `report.format`: `junit`, `vitest-json`, `jest-json`, or `custom`.
- `report.path`: relative to the git common dir (or absolute), so reports never land in the work tree. Each session and phase gets a unique sibling filename derived from this path.
- `report.adapter`: path to an adapter module for `custom` (or any format override). Export `parseReport(text, context)` returning an array of test cases.
- `setup`: optional command run in the new worktree by `start`.

`init` detects `vitest` or `jest` from `package.json`, `pytest` from Python config or requirements files, and otherwise writes a failing generic template to edit.

## Test IDs and gates

Test IDs are `<suite>::<name>`. For JSON reports the suite is the repo-relative test file path. For JUnit it is `classname`, and `--file` also matches dot-form classnames such as `tests.test_mod.TestThing` for `tests/test_mod.py`.

Red gate: every target test is present and failed, and every target failure is an assertion failure (`<failure>` in JUnit, `AssertionError` in JSON reports). A known runtime or collection error is rejected. A failure of unknown kind passes with a warning so the agent can confirm the excerpt.

Green gate: every target test is present and passed, and `failing(fix) - failing(red)` is empty. Pre-existing failures still present after the fix are recorded and listed in the comment.

## Published comment

The comment is rendered only from the local session record: the local-results note, evidence sentence with commit links, the test commit diff, failing assertion excerpt, passing output excerpt, still-failing list, reproduce commands, optional fork PR link, and the CI line. Excerpts truncate at 1500 characters and diffs at 4000 characters. Full logs stay local.

The redgreen PR body is generated from the same record and states that no CI run is attached. For a branch target, there is no original PR comment. For a PR target, the comment on the original PR links the generated redgreen PR.

## Agent skill

The package ships an agent skill at `skills/froq-redgreen/SKILL.md`. Copy it into an agent's skills directory to guide that agent through the start, prove, fix, and publish steps.

## Local records

Session records and logs live inside the git common dir, outside the work tree:

```text
<git-common-dir>/redgreen/
  sessions/<owner>/<repo>/<number-or-branch-slug>/record.json
  sessions/<owner>/<repo>/<number-or-branch-slug>/logs/{red,green}.log
  sessions/<owner>/<repo>/<number-or-branch-slug>/logs/{red,green}-report.*
  worktrees/<owner>-<repo>-<number-or-branch-slug>/
```

State moves `started -> red -> green -> published -> reverted`. CI state is stored separately and never rewrites red or green evidence.

## Limits

- Results are from local runs and may differ from GitHub runners. The comment says so.
- No web app, slash commands, TUI, or remote test execution in v1.
- The fork branch is not replayed automatically when the original PR head moves.
- Revert removes the dedicated worktree and local branch after the revert succeeds.
