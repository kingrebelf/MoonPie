#!/usr/bin/env bash
# UNTESTED: written without a Mac. Mac builds are not published yet; this is how they will be made on a Mac.
#
# Build the macOS desktop app (dmg + zip, Apple silicon and Intel, ad-hoc signed, not notarised) on a Mac from one
# commit, in a throwaway git worktree, and publish it to a Moon-Pie server over HTTP.
#
#   scripts/build-desktop-mac.sh [--ref <commit>] [--version X.Y.Z] [--out DIR] [--keep N] (--server <https://...> | --no-publish)
#
# Needs: macOS 12+, Xcode command line tools (xcode-select --install), git, Node.js 22.5+. The key for --server
# (scope downloads:publish) comes from $MOONPIE_PUBLISH_KEY or a hidden prompt. With a Developer ID certificate,
# set CSC_LINK / CSC_KEY_PASSWORD (and APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID to notarise) and
# MOONPIE_SIGNED=1 before running; without them people open the app with right-click → Open the first time.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REF=HEAD VERSION="" OUT="" KEEP=2 SERVER="" PUBLISH=none
while [ $# -gt 0 ]; do
  case "$1" in
    --ref) REF="$2"; shift ;;
    --version) VERSION="$2"; shift ;;
    --out) OUT="$2"; shift ;;
    --keep) KEEP="$2"; shift ;;
    --server) SERVER="$2"; PUBLISH=http; shift ;;
    --no-publish) PUBLISH=none ;;
    -h|--help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "build-desktop-mac: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
die() { printf 'build-desktop-mac: %s\n' "$*" >&2; exit 1; }
[ "$(uname -s)" = Darwin ] || die "this builds the Mac app and must run on macOS (Linux: scripts/build-desktop-linux.sh; Windows: scripts/build-desktop-windows.ps1)"
command -v node >/dev/null || die "Node.js 22.5 or newer is missing (https://nodejs.org)"
xcode-select -p >/dev/null 2>&1 || die "the Xcode command line tools are missing: xcode-select --install"

COMMIT="$(git -C "$REPO" rev-parse --verify "$REF^{commit}")"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/moonpie-mac-build.XXXXXX")"
SRC="$WORK/src"
trap 'git -C "$REPO" worktree remove --force "$SRC" >/dev/null 2>&1 || true' EXIT
git -C "$REPO" worktree add --detach "$SRC" "$COMMIT" >/dev/null
cd "$SRC"
[ -n "$VERSION" ] || VERSION="$(node -p "require('./apps/desktop/package.json').version")"
[ -n "$OUT" ] || OUT="$WORK/out"
mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"

ELECTRON_SKIP_BINARY_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --no-audit --no-fund --loglevel=error
npm pkg set version="$VERSION" -w @moonpie/desktop >/dev/null
npm run build -w @moonpie/shared -w @moonpie/harness >/dev/null
[ -n "${CSC_LINK:-}" ] || export CSC_IDENTITY_AUTO_DISCOVERY=false
npm run dist:mac -w @moonpie/desktop

for f in apps/desktop/release/Moon-Pie-"$VERSION"-mac-* apps/desktop/release/latest-mac.yml; do [ -f "$f" ] && cp "$f" "$OUT/"; done
cd "$OUT"
shasum -a 256 Moon-Pie-* | sed 's/ \*/  /' > SHA256SUMS
fail=0
for a in arm64 x64; do
  for ext in dmg zip; do [ -s "Moon-Pie-$VERSION-mac-$a.$ext" ] || { echo "missing Moon-Pie-$VERSION-mac-$a.$ext"; fail=1; }; done
  unzip -l "Moon-Pie-$VERSION-mac-$a.zip" | grep -q 'Moon-Pie.app/Contents/MacOS/Moon-Pie' || { echo "mac-$a.zip holds no Moon-Pie.app"; fail=1; }
done
grep -q "^version: $VERSION" latest-mac.yml || { echo "latest-mac.yml does not name $VERSION"; fail=1; }
[ "$fail" = 0 ] || die "the checks failed; nothing was published (files in $OUT)"

if [ "$PUBLISH" = http ]; then node "$REPO/scripts/publish-desktop.mjs" --server "$SERVER" --dir "$OUT" --keep "$KEEP"; fi
ls -l "$OUT"
