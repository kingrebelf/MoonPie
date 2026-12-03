#!/usr/bin/env bash
# Push a run report to the `ci-results` branch, so the results of a run can be read with plain git (no API token).
# Used only on test refs (the `ci-test` branch and `v*-ci.*` tags). Usage: report.sh <name> <file> [<file>...]
set -euo pipefail
name="$1"; shift
dir="$(mktemp -d)"
remote="https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git"
for attempt in 1 2 3 4 5; do
  rm -rf "$dir" && mkdir -p "$dir"
  if git clone -q --depth 1 --branch ci-results "$remote" "$dir" 2>/dev/null; then :; else
    git -C "$dir" init -q && git -C "$dir" checkout -q -b ci-results && git -C "$dir" remote add origin "$remote"
  fi
  mkdir -p "$dir/runs/${GITHUB_RUN_ID}"
  for file in "$@"; do [ -f "$file" ] && cp "$file" "$dir/runs/${GITHUB_RUN_ID}/${name}-$(basename "$file")"; done
  printf '%s %s %s run=%s url=%s/%s/actions/runs/%s\n' "$(date -u +%FT%TZ)" "$GITHUB_WORKFLOW" "$name" "$GITHUB_RUN_ID" "$GITHUB_SERVER_URL" "$GITHUB_REPOSITORY" "$GITHUB_RUN_ID" >> "$dir/index.txt"
  git -C "$dir" add -A
  git -C "$dir" -c user.name=ci -c user.email=ci@users.noreply.github.com commit -q -m "report ${GITHUB_RUN_ID} ${name}" || true
  if git -C "$dir" push -q origin ci-results; then exit 0; fi
  sleep $((attempt * 3))
done
echo "could not push the report" >&2
