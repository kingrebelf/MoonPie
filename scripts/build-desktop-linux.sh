#!/usr/bin/env bash
# Build the Linux desktop packages (AppImage + deb, and rpm when rpmbuild is installed) from one commit, in a
# throwaway git worktree, and publish them to a Moon-Pie server. Never builds in your checkout and never changes it.
#
#   scripts/build-desktop-linux.sh [--ref <commit|tag|branch>] [--version X.Y.Z] [--out DIR] [--keep N]
#                                  [--home <MOONPIE_HOME> | --server <https://...> | --no-publish]
#
#   --ref       what to build (default HEAD of this checkout)
#   --version   version stamped into the app (default: apps/desktop/package.json at --ref)
#   --out       where the finished files go (default: a new temp folder, printed at the end)
#   --home      publish on this machine with `moonpie-server publish-desktop` into that data directory's
#               web.downloads_dir (default when neither --server nor --no-publish is given: $MOONPIE_HOME or ~/moonpie-data)
#   --server    publish over HTTP with scripts/publish-desktop.mjs (key: $MOONPIE_PUBLISH_KEY or a prompt)
#   --keep      versions the server keeps (default 2)
#
# Needs: git, Node.js 22.5+, npm, and about 3 GB free in $TMPDIR. electron-builder downloads Electron and its
# AppImage tools into ~/.cache/electron{,-builder} on first use.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REF=HEAD VERSION="" OUT="" KEEP=2 HOME_DIR="" SERVER="" PUBLISH=local
while [ $# -gt 0 ]; do
  case "$1" in
    --ref) REF="$2"; shift ;;
    --version) VERSION="$2"; shift ;;
    --out) OUT="$2"; shift ;;
    --keep) KEEP="$2"; shift ;;
    --home) HOME_DIR="$2"; PUBLISH=local; shift ;;
    --server) SERVER="$2"; PUBLISH=http; shift ;;
    --no-publish) PUBLISH=none ;;
    -h|--help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "build-desktop-linux: unknown option $1 (try --help)" >&2; exit 2 ;;
  esac
  shift
done

say() { printf '\033[1m==\033[0m %s\n' "$*"; }
die() { printf 'build-desktop-linux: %s\n' "$*" >&2; exit 1; }
command -v git >/dev/null || die "git is missing"
command -v node >/dev/null || die "Node.js 22.5 or newer is missing"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || die "Node.js $(node -v) is too old: 22.5 or newer is needed"

COMMIT="$(git -C "$REPO" rev-parse --verify "$REF^{commit}")" || die "no such commit: $REF"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/moonpie-desktop-build.XXXXXX")"
SRC="$WORK/src"
cleanup() {
  git -C "$REPO" worktree remove --force "$SRC" >/dev/null 2>&1 || true
  rm -rf "$SRC"
}
trap cleanup EXIT

say "Building $COMMIT in a throwaway worktree ($SRC)"
git -C "$REPO" worktree add --detach "$SRC" "$COMMIT" >/dev/null
cd "$SRC"
node -e "process.exit(require('./apps/desktop/package.json').scripts['dist:linux'] ? 0 : 1)" || die "commit $COMMIT predates the release scripts (no dist:linux in apps/desktop/package.json); build a newer commit"
[ -n "$VERSION" ] || VERSION="$(node -p "require('./apps/desktop/package.json').version")"
[ -n "$OUT" ] || OUT="$WORK/out"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"

say "npm ci (no Electron or browser binaries: electron-builder fetches the Electron it packs)"
ELECTRON_SKIP_BINARY_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --no-audit --no-fund --loglevel=error

say "Version $VERSION"
npm pkg set version="$VERSION" -w @moonpie/desktop >/dev/null

say "Building the packages the app uses"
npm run build -w @moonpie/shared -w @moonpie/harness >/dev/null

REMOTE="$(git -C "$REPO" remote get-url origin 2>/dev/null || true)"
GH_REPO="$(printf '%s' "$REMOTE" | sed -n -E 's#^(git@github\.com:|https://([^@/]+@)?github\.com/)([^/]+/[^/]+)/?$#\3#p' | sed 's#\.git$##')"
export MOONPIE_GITHUB_REPO="${GH_REPO:-}"

say "electron-builder: AppImage + deb"
npm run dist:linux -w @moonpie/desktop
if command -v rpmbuild >/dev/null; then
  say "electron-builder: rpm (rpmbuild found)"
  npm run dist:linux:rpm -w @moonpie/desktop || echo "  rpm build failed; going on without it"
fi

say "Collecting the release files into $OUT"
for f in apps/desktop/release/Moon-Pie-"$VERSION"-linux-* apps/desktop/release/latest-linux.yml; do
  [ -f "$f" ] && cp "$f" "$OUT/"
done
cd "$OUT"
sha256sum -- Moon-Pie-* > SHA256SUMS

say "Checking the files"
fail=0
check() { if eval "$2" >/dev/null 2>&1; then echo "  ok    $1"; else echo "  FAIL  $1"; fail=1; fi; }
check "Moon-Pie-$VERSION-linux-x64.AppImage exists" "test -s Moon-Pie-$VERSION-linux-x64.AppImage"
check "Moon-Pie-$VERSION-linux-amd64.deb exists" "test -s Moon-Pie-$VERSION-linux-amd64.deb"
check "AppImage is an x86-64 ELF" "file -L Moon-Pie-$VERSION-linux-x64.AppImage | grep -q 'ELF 64-bit.*x86-64'"
check "deb is for amd64" "dpkg-deb -f Moon-Pie-$VERSION-linux-amd64.deb Architecture | grep -qx amd64"
check "latest-linux.yml names version $VERSION and files that exist" "grep -qx 'version: $VERSION' latest-linux.yml && for u in \$(grep -E '^\\s+- url: ' latest-linux.yml | awk '{print \$3}'); do test -s \"\$u\"; done"
check "SHA256SUMS verifies" "sha256sum -c SHA256SUMS"
[ "$fail" = 0 ] || die "the checks failed; nothing was published (files in $OUT)"

# Signed update feed (docs/DESKTOP.md, "Signed update feeds"): only when the private key is on this machine.
if [ -n "${MOONPIE_UPDATE_SIGNING_KEY:-}" ]; then
  say "Signing latest-linux.yml with $MOONPIE_UPDATE_SIGNING_KEY"
  node "$REPO/scripts/sign-desktop-feed.mjs" --key "$MOONPIE_UPDATE_SIGNING_KEY" "$OUT" || die "signing the feed failed; nothing was published"
fi

case "$PUBLISH" in
  local)
    HOME_DIR="${HOME_DIR:-${MOONPIE_HOME:-$HOME/moonpie-data}}"
    say "Publishing into $HOME_DIR (moonpie-server publish-desktop)"
    node "$REPO/apps/server/bin/moonpie-server" publish-desktop --home "$HOME_DIR" --dir "$OUT" --keep "$KEEP"
    ;;
  http)
    say "Publishing to $SERVER"
    node "$REPO/scripts/publish-desktop.mjs" --server "$SERVER" --dir "$OUT" --keep "$KEEP"
    ;;
  none) say "Not published (--no-publish)" ;;
esac

say "Done. Files:"
ls -l "$OUT" | sed 's/^/  /'
echo "  SHA256SUMS:"; sed 's/^/    /' "$OUT/SHA256SUMS"
