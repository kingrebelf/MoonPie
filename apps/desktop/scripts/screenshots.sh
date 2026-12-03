#!/usr/bin/env bash
# Retakes the pictures in screenshots/ under a neutral identity, so they show no real user, host or folder:
# user "you", host "demo-server", home /home/you, this repo at /home/you/projects/moon-pie. It runs the e2e specs
# that write screenshots (and the theme contact sheet) inside a bubblewrap sandbox with a fake /etc/passwd,
# /etc/group, /etc/hosts and hostname, against the scripted model (e2e/lib/scripted-llm.mjs: no GPU, no real model).
# The private gateway (loopback, port MOONPIE_E2E_PORT or 7784) runs outside the sandbox, from /tmp/moonpie-demo,
# because its own bubblewrap sandbox for server projects cannot be nested. Nothing outside the repo, the demo home
# and /tmp/moonpie-demo is written; your own ~/.ssh and home are not visible inside.
#
#   scripts/screenshots.sh                      # build, then the screenshot specs and the contact sheet
#   scripts/screenshots.sh --no-build           # reuse out/
#   scripts/screenshots.sh -- <command...>      # run any command inside the sandbox instead (from apps/desktop)
#
# Needs bwrap (bubblewrap) and sshd. MOONPIE_DEMO_HOME keeps the demo home somewhere else (default: a temp dir).
set -euo pipefail
desk=$(cd "$(dirname "$0")/.." && pwd)
repo=$(cd "$desk/../.." && pwd)
build=1
cmd=()
while [ $# -gt 0 ]; do
  case "$1" in
    --no-build) build=0; shift ;;
    --) shift; cmd=("$@"); break ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
command -v bwrap >/dev/null || { echo "bwrap (bubblewrap) is needed" >&2; exit 1; }

demo=${MOONPIE_DEMO_HOME:-$(mktemp -d -t moonpie-demo-home.XXXXXX)}
etc=$(mktemp -d -t moonpie-demo-etc.XXXXXX)
trap 'rm -rf "$etc"' EXIT
mkdir -p "$demo/projects/moon-pie" "$demo/.ssh" "$demo/.local/node" "$demo/.cache/ms-playwright"
chmod 700 "$demo/.ssh"
uid=$(id -u)
gid=$(id -g)
# System accounts only (sshd needs its privilege-separation user), then "you" with our uid.
awk -F: -v u="$uid" '$3 < 1000 && $3 != u || $3 == 65534' /etc/passwd >"$etc/passwd"
echo "you:x:$uid:$gid:You:/home/you:/bin/bash" >>"$etc/passwd"
awk -F: -v g="$gid" '$3 < 1000 && $3 != g || $3 == 65534' /etc/group >"$etc/group"
echo "you:x:$gid:" >>"$etc/group"
printf '127.0.0.1 localhost demo-server\n::1 localhost\n' >"$etc/hosts"
node_root=$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")
browsers=${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}
mkdir -p "$browsers"

if [ ${#cmd[@]} -eq 0 ]; then
  cmd=(bash -c '
    set -e
    if [ "$BUILD" = 1 ]; then node scripts/build.mjs; fi
    rc=0
    npx playwright test -c e2e/playwright.config.ts sessions.spec.ts screens.spec.ts fleet.spec.ts ssh.spec.ts tour.spec.ts || rc=$?
    gw=$(node -p "const g=require(process.env.MOONPIE_E2E_GATEWAY_FILE); g.url+\" \"+g.keys.full")
    node e2e/contact-sheet.mjs $gw
    exit $rc
  ')
fi

# The gateway, outside the sandbox (see above).
gwroot=/tmp/moonpie-demo
rm -rf "$gwroot"
mkdir -p "$gwroot"
node "$desk/e2e/lib/demo-gateway.mjs" "$gwroot/gateway" "${MOONPIE_E2E_PORT:-7784}" "$gwroot/gateway.json" &
gwpid=$!
trap 'kill "$gwpid" 2>/dev/null; rm -rf "$etc"' EXIT
for _ in $(seq 100); do [ -s "$gwroot/gateway.json" ] && break; kill -0 "$gwpid" 2>/dev/null || { echo "the demo gateway did not start" >&2; exit 1; }; sleep 0.3; done
[ -s "$gwroot/gateway.json" ] || { echo "the demo gateway did not start" >&2; exit 1; }

bwrap --dev-bind / / \
  --tmpfs /home \
  --bind "$demo" /home/you \
  --bind "$repo" /home/you/projects/moon-pie \
  --ro-bind "$node_root" /home/you/.local/node \
  --ro-bind "$browsers" /home/you/.cache/ms-playwright \
  --ro-bind "$etc/passwd" /etc/passwd \
  --ro-bind "$etc/group" /etc/group \
  --ro-bind "$etc/hosts" /etc/hosts \
  --unshare-uts --hostname demo-server \
  --chdir /home/you/projects/moon-pie/apps/desktop \
  --clearenv \
  --setenv HOME /home/you --setenv USER you --setenv LOGNAME you --setenv SHELL /bin/bash \
  --setenv PATH /home/you/.local/node/bin:/usr/local/bin:/usr/bin:/bin \
  --setenv LANG C.UTF-8 --setenv TZ UTC \
  --setenv PLAYWRIGHT_BROWSERS_PATH /home/you/.cache/ms-playwright \
  --setenv MOONPIE_E2E_UPSTREAM scripted \
  --setenv MOONPIE_E2E_TMP /home/you/projects/e2e \
  --setenv MOONPIE_E2E_SSH_HOST demo-server \
  --setenv MOONPIE_E2E_GATEWAY_FILE "$gwroot/gateway.json" \
  --setenv MOONPIE_E2E_RETRIES "${MOONPIE_E2E_RETRIES:-1}" \
  --setenv BUILD "$build" \
  "${cmd[@]}"
