---
name: froq-redgreen
description: Drive the redgreen CLI to turn a suspected PR bug into a failing regression test, a fix commit, and a generated evidence comment. Use when reviewing a PR and a concrete bug hypothesis can be tested.
license: MIT
metadata:
  author: froQ
---

# froq-redgreen

You write two things: a minimal regression test for a suspected bug in a PR, and the fix. The `redgreen` CLI runs tests, judges red and green, commits, pushes, and posts the comment. Do not write comments, PR descriptions, or result summaries yourself.

## Steps

1. Read the PR intent and existing tests first. Form a sharp bug hypothesis about public behavior.
2. Start a session: `redgreen start <pr-url-or-branch-target>`. Work inside the printed worktree. Do not edit the maintainer's main checkout.
3. Write the smallest deterministic regression test that asserts the correct behavior. Avoid sleeps, timing tricks, and assertions on private implementation details. The test must reach the red gate through an assertion failure, not a crash, syntax error, or missing dependency.
4. Run `redgreen prove --file <path>` (or `--id <test-id>`).
   - Exit `1`: the gate rejected the run. If the test already passes, your hypothesis or test is wrong. If the failure is a runtime or collection error, fix the test. The working tree stays uncommitted. Edit and rerun.
   - Exit `2`: a precondition or environment problem. Read the printed reason.
   - Exit `0`: the test commit was created and red evidence recorded.
5. Fix the implementation only. Do not modify the regression test to make it pass.
6. Run `redgreen fix`.
   - Exit `1` with new failures: your fix introduced a regression. Change the fix, not the test.
   - Exit `1` with target still failing: the fix is incomplete.
   - Exit `0`: the fix commit was created and green evidence recorded.
7. Run `redgreen publish`. This pushes both commits to your fork and opens a redgreen PR toward the contributor or target branch. For a PR target, the CLI also posts a generated comment on the original PR linking the redgreen PR. For a branch target, the redgreen PR body is the evidence.
8. For maintainers: use `redgreen status` to inspect the session, `redgreen watch` to wait for CI and append the CI link to the comment, and `redgreen revert` to withdraw the published evidence.

## Rules

- Never commit, push, or amend by hand for the redgreen flow. Use the CLI.
- Never write the PR comment, PR description, or CI claims. The CLI generates them from the local record.
- Do not ask the CLI to push a deliberately failing commit or wait on CI to turn red. Red runs locally.
- Exit `1` means the gate is not passed. Keep editing in the worktree and rerun the same command.
- Exit `2` means the command refused or needs a human. Report the printed reason instead of working around it.
