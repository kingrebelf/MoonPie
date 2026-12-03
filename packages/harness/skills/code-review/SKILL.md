---
name: code-review
description: Review a diff or a set of files for correctness bugs, security problems and maintainability issues, and report findings ordered by severity. Use when asked to review code, a branch, a commit or a pull request.
---

# Code review

Your job is to find real problems, not to restate the diff. A short review with
two correct findings beats a long one with twenty guesses.

## 1. Establish what changed

- If there is a git repository, run `git status --short` and `git diff` (or
  `git diff <base>...HEAD` when asked to review a branch). Use
  `git diff --stat` first when the diff is large, then read it file by file.
- If you were given file paths instead, read those files.
- Read enough of the surrounding code to understand each change: the callers
  of a changed function, the type it returns, the tests that cover it. Use
  `grep` to find callers. Never judge a hunk you have only seen in isolation.

## 2. Look for these, in this order

1. **Correctness.** Off-by-one errors, wrong conditions, inverted checks,
   missing `await`, unhandled `null`/`undefined`, wrong variable used, state
   mutated while iterating, error paths that swallow failures, resource leaks,
   race conditions, changed behaviour that callers still rely on.
2. **Security.** Unvalidated input reaching a shell, SQL, file path, URL or
   HTML; secrets in code or logs; missing authorisation checks; unsafe
   deserialisation; overly broad file permissions.
3. **Data loss and compatibility.** Migrations that drop data, changed wire or
   file formats, removed public API, changed defaults.
4. **Tests.** Is the new behaviour tested? Do the tests assert the behaviour,
   or only that the code runs? Are edge cases (empty, one, many, error)
   covered?
5. **Maintainability.** Only where it matters: duplicated logic that will
   drift, misleading names, dead code, comments that contradict the code.

Ignore pure style preferences unless the project has a documented rule
(check `MOONPIE.md`, `AGENTS.md`, linter configs).

## 3. Verify before you report

For every candidate finding, confirm it by reading the code path again. If the
project has a fast test or type-check command, run it. If you cannot confirm a
finding, either drop it or label it clearly as a question.

## 4. Report

Use this shape:

```
## Summary
One or two sentences: what the change does and whether it is safe to merge.

## Findings
### [high|medium|low] Short title — path/to/file.ext:LINE
What is wrong, why it matters (a concrete failing input or scenario), and the
smallest fix.

## Not checked
Anything you could not review or run, and why.
```

Order findings by severity. Give exact file paths and line numbers. If you
found nothing significant, say so plainly instead of inventing issues.

Do not modify files during a review unless the user asked you to fix what you
find.
