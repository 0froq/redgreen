---
name: froq-redgreen
description: Drive the redgreen CLI to turn a suspected PR or branch bug into a failing regression-test commit, a fix commit, a verified evidence comment, and a redgreen PR. Use when reviewing a PR or branch and a concrete bug hypothesis can be tested.
license: MIT
metadata:
  author: froQ
---

# froq-redgreen

redgreen handles the fixed workflow: worktree setup, baseline test runs, failure-set comparison, recording, preview, and publishing. A human or agent writes the two commits: the regression test and the fix.

## Steps

1. Read the PR intent and existing tests first. Form a sharp bug hypothesis about public behavior.
2. Start a session: `redgreen start <target>`. The target is a PR URL, a branch URL, or `<owner>/<repo>#<branch>`. Work inside the printed worktree. Do not edit the maintainer's main checkout.
3. Make the first commit (test commit): add the smallest deterministic regression test that asserts correct behavior. Avoid sleeps, timing tricks, and private implementation assertions. The failure must come from an assertion, not a crash, syntax error, or missing dependency. Commit it yourself.
4. Make the second commit (fix commit, HEAD): fix the implementation so that regression test passes. Do not modify the regression test to make it pass. Commit it yourself.
5. Run `redgreen verify`.
   - Exit `1`: the gate rejected the run. Read the target/baseline failure reasons and log tail. Fix the commits (for example amend the fix commit) and rerun.
   - Exit `2`: a precondition or environment problem. Read the printed reason.
   - Exit `0`: the session is verified and a read-only local preview URL is printed.
6. Inspect the local preview page: target PR or branch, baseline/test/fix SHAs, target test red-to-green results, generated redgreen PR description, and original PR comment preview. The CLI keeps serving until Ctrl+C. Pass `--no-preview` if you do not need the page.
7. Run `redgreen publish`. This pushes both commits to your fork and opens a redgreen PR toward the target branch. For a PR target it also posts the generated comment on the original PR.
8. For maintainers: use `redgreen status`, `redgreen watch`, and `redgreen revert`.

## Rules

- Make the red and green commits by hand in the worktree. `redgreen verify` never commits or rewrites them.
- Exactly two commits sit on top of the start head: test commit then fix commit.
- Exit `1` means the gate is not passed. Amend the commits in the worktree and rerun `verify`.
- Never write the PR comment, PR description, or CI claims. The CLI generates them from the local record.
- Do not ask the CLI to push a deliberately failing commit or wait on CI to turn red. Red runs locally.
