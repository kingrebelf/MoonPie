/**
 * electron-builder configuration for Moon-Pie desktop.
 *
 * Everything the app runs is bundled into out/ by scripts/build.mjs (main, preload, renderer), so no node_modules
 * are packed: all dependencies are devDependencies on purpose.
 *
 * Artifact names: Moon-Pie-<version>-<os>-<arch>.<ext>, os in {win, mac, linux}:
 *   Moon-Pie-0.1.0-win-x64-setup.exe      NSIS installer          Moon-Pie-0.1.0-win-x64-portable.exe
 *   Moon-Pie-0.1.0-mac-arm64.dmg / .zip   Apple silicon           Moon-Pie-0.1.0-mac-x64.dmg / .zip (Intel)
 *   Moon-Pie-0.1.0-linux-x64.AppImage     Moon-Pie-0.1.0-linux-amd64.deb          Moon-Pie-0.1.0-linux-x86_64.rpm
 *   Moon-Pie-0.1.0-win-arm64-setup.exe    Moon-Pie-0.1.0-linux-arm64.AppImage     Moon-Pie-0.1.0-linux-arm64.deb  (ARM64)
 * (deb and rpm keep their distributions' own arch words: amd64 / arm64 and x86_64 / aarch64.)
 *
 * ARM64: Windows builds both CPUs in one run (`npm run dist:win:all`; one installer per CPU, both listed in latest.yml,
 * and the updater picks the file whose name carries its own CPU). Linux builds one CPU per run (`npm run dist:linux`,
 * `npm run dist:linux:arm64`): electron-builder would call the x64 AppImage "x86_64", so the AppImage name is fixed
 * per run from the CPU flag on the command line, and the ARM64 run writes its own latest-linux-arm64.yml.
 *
 * Builds are UNSIGNED unless these environment variables are set (every hook is skipped when they are absent):
 *   Windows  CSC_LINK + CSC_KEY_PASSWORD (or WIN_CSC_LINK + WIN_CSC_KEY_PASSWORD): an Authenticode .pfx, base64 or a
 *            path/URL. Without it SmartScreen warns ("More info" → "Run anyway").
 *   macOS    CSC_LINK + CSC_KEY_PASSWORD: a "Developer ID Application" .p12. Without it the app is ad-hoc signed
 *            (identity "-"), which Apple silicon needs to run at all, and Gatekeeper asks once (right-click → Open).
 *            Notarisation runs only when APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD and APPLE_TEAM_ID are all set
 *            (or APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER).
 *   Linux    AppImage, deb and rpm are not signed by electron-builder; sign the files afterwards (gpg --detach-sign)
 *            and publish the signatures next to them.
 * Auto-update: with an update key built in (build/update-public-key.pem or MOONPIE_UPDATE_PUBLIC_KEY), the app checks
 * the Ed25519 signature latest*.yml.sig made by scripts/sign-desktop-feed.mjs (docs/DESKTOP.md, "Signed update feeds").
 */
const electronVersion = require('electron/package.json').version;

const env = process.env;
/** owner/repo of the GitHub update feed (for reference; the app reads it from build-info at run time). */
const githubRepo = (() => {
  const pkg = require('./package.json');
  const raw = (env.MOONPIE_GITHUB_REPO || (typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url) || '').trim();
  const m = /(?:github\.com[/:])?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(raw);
  return m ? { owner: m[1], repo: m[2] } : null;
})();
const macCert = Boolean(env.CSC_LINK || env.CSC_NAME);
/**
 * The CPU of an AppImage build, from the command line (`--arm64` / `--x64`). Both at once would give two files of one
 * name, so that is refused; with no flag the config's own arch list is used, and that list builds x64 only.
 */
const cliArchs = ['x64', 'arm64'].filter((a) => process.argv.includes(`--${a}`));
const linuxRun = process.argv.some((a) => a === '--linux' || a === '-l');
const appImageWanted = linuxRun && !process.argv.includes('--dir') && (process.argv.includes('AppImage') || !process.argv.some((a) => ['deb', 'rpm', 'tar.gz', 'snap'].includes(a)));
if (appImageWanted && cliArchs.length > 1) {
  throw new Error('Build the Linux AppImage for one CPU per run: npm run dist:linux (x64), then npm run dist:linux:arm64.');
}
const appImageArch = cliArchs.length === 1 ? cliArchs[0] : 'x64';
const notarize = Boolean((env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID) || (env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER));

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: 'ai.moonpie.desktop',
  productName: 'Moon-Pie',
  copyright: 'Copyright © Moon-Pie contributors. MIT licence.',
  electronVersion,
  // Nothing native to rebuild and nothing to install: the app has no runtime node_modules.
  npmRebuild: false,
  nodeGypRebuild: false,
  buildDependenciesFromSource: false,
  asar: true,
  // Electron fuses, flipped in the packaged binary (electron-builder's own electronFuses, which uses @electron/fuses):
  // the shipped app cannot be turned into a plain Node.js (ELECTRON_RUN_AS_NODE), does not read NODE_OPTIONS /
  // NODE_EXTRA_CA_CERTS, ignores --inspect and SIGUSR1, and loads its code only from an app.asar whose integrity is
  // checked (macOS and Windows; Linux has no asar integrity check yet). Consequence: Playwright cannot attach to a
  // packaged build (it needs --inspect), so scripts/smoke-appimage.mjs falls back to watching the app's log.
  // Development runs (`electron .`) are not affected.
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    onlyLoadAppFromAsar: true,
    enableEmbeddedAsarIntegrityValidation: true,
    // The app's pages come from moonpie-app://, never file://: file: pages get no extra privileges (SEC-34).
    grantFileProtocolExtraPrivileges: false,
    // Cookies on disk are encrypted with the OS key store (Keychain, DPAPI, libsecret). One-way: a build without
    // this fuse cannot read them back, which loses at most a web page's sign-in (the app's keys are not cookies).
    enableCookieEncryption: true,
  },
  compression: 'normal',
  directories: { output: 'release', buildResources: 'build' },
  files: [
    'out/main/**',
    'out/preload/**',
    'out/renderer/**',
    'package.json',
    '!**/*.map',
    '!**/node_modules/**',
  ],
  // The main process reads these from process.resourcesPath when packaged (built-in skills, tray and window icons).
  extraResources: [
    { from: 'out/resources/skills', to: 'skills' },
    { from: 'out/resources/icons', to: 'icons' },
  ],
  // moonpie://connect?server=<address>: a server's Downloads page opens the app with that address filled in.
  // macOS: CFBundleURLTypes; Linux: MimeType=x-scheme-handler/moonpie in the .desktop entry; Windows: registered
  // by the app itself at first start (app.setAsDefaultProtocolClient).
  protocols: [{ name: 'Moon-Pie', schemes: ['moonpie'] }],
  // desktopName ties running windows to the .desktop entry (taskbar icon, grouping) on Linux desktops.
  extraMetadata: { main: 'out/main/index.js', desktopName: 'moonpie.desktop' },
  // Only used to write app-update.yml and the latest*.yml feed files (builds never publish: always --publish never).
  // At run time the app picks the feed itself (src/main/updater.ts): the connected server's /downloads/desktop/,
  // then GitHub Releases of `githubRepo` (setFeedURL). A second, github publisher here would only make electron-builder
  // write a duplicate feed (release/github/) and list the .deb twice in latest-linux.yml, so there is one.
  publish: [{ provider: 'generic', url: 'https://moonpie.invalid/downloads/desktop' }],

  linux: {
    // ARM64 next to x86-64. The package scripts pass the CPU (--x64 / --arm64), which overrides these lists; a run
    // without a CPU flag builds the AppImage for x64 only (see appImageArch above) and the .deb for both.
    target: [
      { target: 'AppImage', arch: [appImageArch] },
      { target: 'deb', arch: ['x64', 'arm64'] },
    ],
    icon: 'build/icons',
    category: 'Development',
    executableName: 'moonpie',
    syncDesktopName: true,
    synopsis: 'Agentic harness for a Moon-Pie server',
    description: 'Runs coding and automation agents on this computer, on SSH hosts or in server projects, using the models of a Moon-Pie server.',
    maintainer: 'Moon-Pie <desktop@moonpie.invalid>',
    vendor: 'Moon-Pie',
    artifactName: 'Moon-Pie-${version}-linux-${arch}.${ext}',
    desktop: {
      entry: {
        Name: 'Moon-Pie',
        Comment: 'Agentic harness for a Moon-Pie server',
        Categories: 'Development;Utility;',
        StartupWMClass: 'Moon-Pie',
        Terminal: 'false',
        MimeType: 'x-scheme-handler/moonpie;',
      },
    },
  },
  deb: {
    priority: 'optional',
    packageCategory: 'devel',
    depends: ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0'],
    recommends: ['libappindicator3-1'],
    // Computer control drives the mouse and keyboard with xdotool on X11 and ydotool on Wayland. They are
    // suggestions, not requirements: apt shows them but does not install them. electron-builder has no `suggests`
    // field, so the flag goes straight to fpm.
    fpm: ['--deb-suggests', 'xdotool', '--deb-suggests', 'ydotool'],
    afterInstall: undefined,
    artifactName: 'Moon-Pie-${version}-linux-${arch}.${ext}',
  },
  // electron-builder calls x64 "x86_64" for AppImage; the name is spelled out per run (x64 or arm64).
  appImage: { license: undefined, artifactName: `Moon-Pie-\${version}-linux-${appImageArch}.\${ext}` },
  // Built only by `npm run dist:linux:rpm` (needs rpmbuild: sudo apt install rpm).
  rpm: {
    artifactName: 'Moon-Pie-${version}-linux-${arch}.${ext}',
    depends: ['gtk3', 'libnotify', 'nss', 'libXScrnSaver', 'libXtst', 'xdg-utils', 'at-spi2-core', 'libuuid', 'libsecret'],
  },

  mac: {
    target: [
      { target: 'dmg', arch: ['arm64', 'x64'] },
      { target: 'zip', arch: ['arm64', 'x64'] },
    ],
    category: 'public.app-category.developer-tools',
    icon: 'build/icon.icns',
    artifactName: 'Moon-Pie-${version}-mac-${arch}.${ext}',
    // A real certificate: the identity comes from CSC_LINK. None: ad-hoc ("-"), so Apple silicon runs the app.
    ...(macCert ? {} : { identity: '-' }),
    // Notarisation requires the hardened runtime; an ad-hoc build keeps it off (library validation would fail).
    hardenedRuntime: macCert,
    gatekeeperAssess: false,
    entitlements: 'build/entitlements.mac.plist',
    entitlementsInherit: 'build/entitlements.mac.plist',
    notarize,
    minimumSystemVersion: '12.0',
    extendInfo: {
      NSAppleEventsUsageDescription: 'Moon-Pie sends mouse and keyboard events when you let an agent control this computer.',
      NSScreenCaptureUsageDescription: 'Moon-Pie takes screenshots when you let an agent control this computer.',
      NSMicrophoneUsageDescription: 'Moon-Pie records a short voice sample when you clone a voice in the Studio.',
      LSApplicationCategoryType: 'public.app-category.developer-tools',
    },
  },
  dmg: {
    artifactName: 'Moon-Pie-${version}-mac-${arch}.${ext}',
    title: 'Moon-Pie ${version}',
    contents: [
      { x: 140, y: 190, type: 'file' },
      { x: 400, y: 190, type: 'link', path: '/Applications' },
    ],
  },

  win: {
    // x86-64 and ARM64 (Windows on Snapdragon and other ARM laptops). One installer per CPU, not a combined one:
    // see buildUniversalInstaller below.
    target: [
      { target: 'nsis', arch: ['x64', 'arm64'] },
      { target: 'portable', arch: ['x64', 'arm64'] },
    ],
    icon: 'build/icon.ico',
    // Signing: CSC_LINK / CSC_KEY_PASSWORD (or WIN_CSC_LINK / WIN_CSC_KEY_PASSWORD) with an Authenticode certificate.
    // electron-builder picks them up by itself; nothing is signed when they are absent. For Azure Trusted Signing
    // add an azureSignOptions block here. Release builds on GitHub Actions are instead signed by SignPath AFTER this
    // build (the finished installers and portable exes), and latest.yml / blockmaps are then recomputed by
    // scripts/rehash-desktop-feed.mjs (docs/CODE-SIGNING.md, docs/DESKTOP.md "Code signing (owner set-up)").
    // Set MOONPIE_WIN_NO_RCEDIT=1 when building on Linux without wine: rcedit (which stamps the icon and version
    // into the .exe) needs wine there. The installer still works; the .exe keeps Electron's icon and version info.
    ...(process.env.MOONPIE_WIN_NO_RCEDIT === '1' ? { signAndEditExecutable: false } : {}),
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowElevation: true,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'Moon-Pie',
    uninstallDisplayName: 'Moon-Pie',
    deleteAppDataOnUninstall: false,
    // A separate installer per CPU (Moon-Pie-<v>-win-x64-setup.exe, …-win-arm64-setup.exe), each half the size of a
    // combined one, keeping the names the server, the updater and the downloads page know. Both go into latest.yml.
    buildUniversalInstaller: false,
    artifactName: 'Moon-Pie-${version}-win-${arch}-setup.${ext}',
  },
  portable: { buildUniversalInstaller: false, artifactName: 'Moon-Pie-${version}-win-${arch}-portable.${ext}' },
};
