---
name: git-commit
description: Create a clean git commit - inspect the working tree, stage only the relevant files, and write a clear message that matches the repository's conventions. Use when asked to commit, save or check in work.
---

# Git commit

Commit only when the user asked for it. Never push, amend, rebase or change
git configuration unless explicitly told to.

## 1. Look before you stage

Run these and read the output:

```
git status --short
git diff
git diff --staged
git log --oneline -n 10
```

- `git status` shows what would be committed and what is untracked.
- `git log` shows the message style this repository uses (prefixes such as
  `feat:`, capitalisation, tense, ticket ids). Match it.
- If the working tree contains changes that are unrelated to the task, leave
  them out and tell the user.

## 2. Stage deliberately

- Stage files by name: `git add path/one path/two`. Avoid `git add -A` and
  `git add .`; they pick up build output, editor files and secrets.
- Never stage files that look like credentials: `.env`, `*.pem`, `*.key`,
  `credentials.json`, `id_rsa`, anything with tokens or passwords. If such a
  file is modified or untracked, warn the user instead.
- Do not stage generated artefacts (`dist/`, `node_modules/`, coverage) unless
  the repository already tracks them.
- Check the result with `git diff --staged --stat`.

## 3. Write the message

Structure:

```
<summary line, imperative mood, at most ~70 characters>

<optional body: what changed and, more importantly, why. Wrap at ~72 columns.
Mention user-visible effects, trade-offs and anything a reviewer would ask.>
```

Rules of thumb:

- The summary completes the sentence "If applied, this commit will …":
  "Fix crash when the config file is empty", not "Fixed bug" or "Updates".
- Say why, not just what. The diff already shows what.
- One logical change per commit. If the staged diff does two unrelated things,
  make two commits.
- No trailing period on the summary line.

Pass the message without relying on an editor. For multi-line messages use a
heredoc so quoting stays intact:

```
git commit -F - <<'EOF'
Fix crash when the config file is empty

loadConfig() assumed at least one section and indexed into an empty
list. Return the defaults instead and add a regression test.
EOF
```

## 4. Confirm

Run `git status --short` and `git log --oneline -n 1` afterwards and report the
commit hash and summary line.

If a pre-commit hook fails: read its output, fix the problem, stage the fixes
and create a new commit. Do not bypass hooks with `--no-verify` and do not
`--amend` unless the user asked for it.
