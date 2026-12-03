---
name: debug-systematically
description: Find the root cause of a bug, failing test or unexpected behaviour with a disciplined loop - reproduce, narrow down, form one hypothesis at a time, verify, then fix and confirm. Use when something is broken and the cause is not obvious.
---

# Debug systematically

Guessing at fixes wastes time and hides the real cause. Work the loop below
and do not skip steps.

## 1. Reproduce it

- Get the exact failing command, input and error text. Run it yourself and
  read the whole output, not just the last line.
- If it does not fail for you, the difference between your run and the
  reported one is the first clue: environment variables, versions, working
  directory, data, timing.
- Make the reproduction as small and fast as possible (a single test, a
  ten-line script). You will run it many times.

## 2. Read the evidence

- Read the stack trace from the bottom frame that belongs to this project
  upward. Open those files at those lines.
- Note the actual values involved, not the ones you assume. Add a temporary
  print or log line if you need to see them.
- Check what changed recently: `git log --oneline -n 15`, `git diff`,
  `git stash list`. A bug that appeared today usually lives in today's diff.

## 3. Narrow it down

Cut the search space in half each step:

- Does the input arrive correct at the function? If yes, the bug is inside or
  after; if no, before.
- Does it fail with the simplest input? With the previous version
  (`git stash`, `git bisect`)? With the feature flag off? With one worker?
- Remove things until it stops failing; the last thing removed matters.

## 4. One hypothesis at a time

Write the hypothesis down in one sentence: "X is null because Y returns early
when Z." Then design the cheapest check that would prove it **wrong**, and run
that check. If the hypothesis survives, continue; if not, discard it
completely and form a new one from the evidence. Do not stack speculative
changes on top of each other.

Typical root causes worth checking early:

- Wrong assumption about data shape: empty list, missing key, string vs number
- Stale state: cache, build output, old process still running, old dependency
- Async ordering: missing await, callback fired twice, race between two writers
- Environment: wrong working directory, missing env var, different version
- Off-by-one and boundary conditions; time zones; encoding and line endings
- Error swallowed earlier, so the visible failure is a consequence

## 5. Fix the cause, not the symptom

- Make the smallest change that removes the root cause. Do not wrap the
  failure in a try/catch or special-case the one input you tested.
- Add or update a test that fails without the fix and passes with it.
- Remove every temporary print, log line and debugging file you added.

## 6. Confirm

- Re-run the original reproduction. Then run the wider test suite or type
  check to make sure nothing else broke.
- Report: the root cause in one or two sentences, the fix, how you verified
  it, and anything you noticed but did not change.

If you have tried three hypotheses without progress, stop and re-read the
evidence from step 2 with fresh eyes, or ask the user for the piece of
information you are missing.
