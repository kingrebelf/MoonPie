#!/usr/bin/env bash
# Print the two lines of the "tests green" marker for the code as it is on disk right now:
#
#   line 1: the git commit (git rev-parse HEAD)
#   line 2: sha256 over every source file of the server, packages, workers, sensors and installer
#           (tracked and untracked, minus what .gitignore excludes: node_modules, dist, logs)
#
# The release gate writes the marker ($MOONPIE_HOME/install/tests-green, MOONPIE_HOME defaulting to ~/moonpie-data),
# and only after every build, type check, test suite and docs check passed on exactly this tree:
#
#   scripts/release-check.sh
#
# A deployment preflight can recompute both lines and compare: if either differs, the code changed after the gate
# passed. Do not write the marker by hand.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"
git rev-parse HEAD
# A tracked file that was deleted makes sha256sum print an error line; that line is hashed too, so a
# deletion changes the fingerprint instead of breaking the script.
{ git ls-files -co --exclude-standard -z -- apps packages workers sensors installer package.json package-lock.json \
  | LC_ALL=C sort -zu | xargs -0 sha256sum 2>&1 || true; } | sha256sum | cut -d' ' -f1
