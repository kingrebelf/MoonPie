#!/usr/bin/env bash
# Check the release files: names follow Moon-Pie-<version>-<os>-<arch>, the dmg and zip hold an .app, the Windows
# installers (x64 and arm64) are NSIS installers, the Linux packages (x64 and arm64) are what they say. Writes a Markdown report to stdout.
# Usage: inspect-release.sh <dir> <version>
set -uo pipefail
dir="$1"; version="$2"; fail=0
cd "$dir"
echo "## Files"; echo; echo '| File | Bytes | MB |'; echo '|---|---|---|'
for f in *; do printf '| %s | %s | %.1f |\n' "$f" "$(stat -L -c %s "$f")" "$(echo "$(stat -L -c %s "$f") / 1048576" | bc -l)"; done
echo; echo "## Checks"; echo
check() { if eval "$2" >/tmp/check.out 2>&1; then echo "- ok: $1"; else echo "- **FAIL**: $1"; sed 's/^/    /' /tmp/check.out | tail -5; fail=1; fi; }
# macOS builds are published later: their checks run only when Mac files are present.
MAC=0; ls Moon-Pie-"${version}"-mac-* >/dev/null 2>&1 && MAC=1
wants="win-x64-setup.exe win-x64-portable.exe linux-x64.AppImage linux-amd64.deb win-arm64-setup.exe win-arm64-portable.exe linux-arm64.AppImage linux-arm64.deb"
[ "$MAC" = 1 ] && wants="$wants mac-arm64.dmg mac-x64.dmg mac-arm64.zip mac-x64.zip"
[ "$MAC" = 1 ] || echo "- note: no macOS files in this release (Mac builds are published later)"
for want in $wants; do
  check "Moon-Pie-${version}-${want} exists" "test -s Moon-Pie-${version}-${want}"
done
check "nothing is named outside the scheme" "! ls | grep -v -E '^(Moon-Pie-${version}-(win|mac|linux)-[a-z0-9_]+(-setup|-portable)?\.(exe|dmg|zip|AppImage|deb|rpm)(\.blockmap)?|latest(-mac|-linux|-linux-arm64)?\.yml|SHA256SUMS(\.asc)?)$'"
check "SHA256SUMS verifies" "sha256sum -c SHA256SUMS"
for a in $( [ "$MAC" = 1 ] && echo arm64 x64 ); do
  check "mac-$a.zip holds Moon-Pie.app" "unzip -l Moon-Pie-${version}-mac-$a.zip | grep -q 'Moon-Pie.app/Contents/MacOS/Moon-Pie'"
  check "mac-$a.zip binary is $a" "unzip -p Moon-Pie-${version}-mac-$a.zip 'Moon-Pie.app/Contents/MacOS/Moon-Pie' > /tmp/macbin && file -L /tmp/macbin | grep -q -E '$( [ $a = arm64 ] && echo arm64 || echo x86_64)'"
  check "mac-$a.dmg holds Moon-Pie.app" "7z l Moon-Pie-${version}-mac-$a.dmg | grep -q 'Moon-Pie.app'"
done
check "setup.exe is an NSIS installer" "file -L Moon-Pie-${version}-win-x64-setup.exe | grep -q PE32 && grep -a -q -i nullsoft Moon-Pie-${version}-win-x64-setup.exe"
check "portable.exe is a Windows executable" "file -L Moon-Pie-${version}-win-x64-portable.exe | grep -q PE32"
check "AppImage is an x86-64 ELF" "file -L Moon-Pie-${version}-linux-x64.AppImage | grep -q 'ELF 64-bit.*x86-64'"
check "ARM64 AppImage is an aarch64 ELF" "file -L Moon-Pie-${version}-linux-arm64.AppImage | grep -q 'ELF 64-bit.*aarch64'"
check "ARM64 deb is a Debian package for arm64" "dpkg-deb -f Moon-Pie-${version}-linux-arm64.deb Architecture | grep -qx arm64"
check "ARM64 setup.exe is an NSIS installer" "file -L Moon-Pie-${version}-win-arm64-setup.exe | grep -q PE32 && grep -a -q -i nullsoft Moon-Pie-${version}-win-arm64-setup.exe"
check "latest.yml lists both Windows installers" "grep -q 'win-x64-setup.exe' latest.yml && grep -q 'win-arm64-setup.exe' latest.yml"
check "deb is a Debian package for amd64" "dpkg-deb -f Moon-Pie-${version}-linux-amd64.deb Architecture | grep -qx amd64"
check "deb registers the moonpie:// link" "dpkg-deb --fsys-tarfile Moon-Pie-${version}-linux-amd64.deb | tar -xO --wildcards '*.desktop' | grep -q 'x-scheme-handler/moonpie'"
for y in latest.yml latest-linux.yml latest-linux-arm64.yml $( [ "$MAC" = 1 ] && echo latest-mac.yml ); do
  check "$y names files that exist" "test -s $y && for u in \$(grep -E '^\\s+- url: ' $y | awk '{print \$3}'); do test -s \"\$u\" || { echo missing \$u; exit 1; }; done"
done
echo; [ "$fail" = 0 ] && echo "All checks passed." || echo "Some checks FAILED."
exit "$fail"
