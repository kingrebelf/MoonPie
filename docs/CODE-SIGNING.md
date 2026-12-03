# Code signing policy

This page says which Moon-Pie files are signed, by whom, how they are built, and how you can check a download. It is
also the code signing policy that the SignPath Foundation asks open-source projects to publish.

Free code signing provided by [SignPath.io](https://signpath.io), certificate by
[SignPath Foundation](https://signpath.org).

> Status (December 2026): the signing pipeline is in `.github/workflows/desktop.yml`, but the project has **not
> been accepted by SignPath Foundation yet**. Until a release says otherwise in its notes, Windows files are
> unsigned. See [What you see when you install](#what-you-see-when-you-install).

## What is signed

| Platform | Files | Signature | Publisher shown |
| --- | --- | --- | --- |
| Windows | `Moon-Pie-<version>-win-<x64 or arm64>-setup.exe` (installer) and `…-portable.exe` | Authenticode, SHA-256, with an RFC 3161 timestamp | **SignPath Foundation** (the certificate belongs to the foundation, not to a Moon-Pie maintainer) |
| All | `SHA256SUMS` (lists every file of a release, Linux packages included) | Detached OpenPGP signature `SHA256SUMS.asc`, once a release key is published | The Moon-Pie release key (fingerprint below) |
| All | `latest*.yml` update feeds | Ed25519 `latest*.yml.sig`, checked by the app before it updates ([DESKTOP.md](DESKTOP.md#signed-update-feeds)) | Built-in update key |
| macOS | `.dmg`, `.zip` | Ad-hoc only (no Apple Developer ID; see [macOS](#macos)) | None |

Not signed on Windows: the `Moon-Pie.exe` that the installer puts on disk and the uninstaller inside it. SignPath
signs a finished NSIS installer as one file and cannot sign the files inside it. Windows checks the file you
downloaded (the installer), so that is the one that counts for SmartScreen.

Only files built by GitHub Actions on GitHub-hosted runners, from a tagged commit of the public repository
[github.com/kingrebelf/MoonPie](https://github.com/kingrebelf/MoonPie), are submitted for signing. SignPath
fetches the unsigned files from that workflow run itself and records the repository, commit and run, so a file
built anywhere else (a developer's computer, a fork, a private server) cannot get this signature. Builds you make
yourself, and builds published by someone else's Moon-Pie server, are not signed by this project.

The signed files carry the product name `Moon-Pie` and the version of the release; SignPath refuses files that do
not.

## Team roles

| Role | Who | What they may do |
| --- | --- | --- |
| Committers and reviewers | [Repository collaborators](https://github.com/kingrebelf/MoonPie/graphs/contributors) with write access: `MAINTAINER_GITHUB_HANDLE` | Commit to `main`; changes from anyone else are reviewed by one of them in a pull request before merging |
| Approvers | `MAINTAINER_GITHUB_HANDLE` | Approve each signing request in SignPath, after checking that it comes from a release tag of this repository |

Every team member uses multi-factor authentication for GitHub and for SignPath. Each release is approved by hand;
nothing is signed automatically.

## Privacy

This program will not transfer any information to other networked systems unless specifically requested by the
user or the person installing or operating it. In detail:

- The **desktop app** connects to the Moon-Pie server you give it, and to SSH hosts, web pages and services you
  ask an agent to use. It has no telemetry, no analytics and no crash reporting.
- **Update checks:** by default the app asks your server and then GitHub Releases
  (`github.com/kingrebelf/MoonPie`) whether a newer version exists, which tells GitHub your IP address and that a
  Moon-Pie app is checking. Turn it off, or keep it to your own server, in Settings → Updates → "Get updates from".
- The **server** connects to model publishers (for example Hugging Face) only when its operator installs or
  downloads a model, to GitHub when its operator installs or updates the desktop app files, and to the tunnel,
  webhook, chat and e-mail services its operator configures.

## Verifying a download

### Windows

PowerShell:

```powershell
Get-AuthenticodeSignature .\Moon-Pie-1.2.3-win-x64-setup.exe | Format-List Status, StatusMessage, SignerCertificate, TimeStamperCertificate
```

`Status` must be `Valid` and the signer's subject must name `SignPath Foundation`. With the Windows SDK:

```powershell
signtool verify /pa /v .\Moon-Pie-1.2.3-win-x64-setup.exe
```

Or right-click the file → Properties → Digital Signatures → the signer is "SignPath Foundation".

### Checksums (all platforms)

```sh
sha256sum -c SHA256SUMS --ignore-missing              # the files you downloaded match the list
gpg --verify SHA256SUMS.asc SHA256SUMS                # the list was signed by the release key
```

Import the release key first (`gpg --import moonpie-release-key.asc`, published with the releases) and compare its
fingerprint with this one: `RELEASE_KEY_FINGERPRINT` (not yet published).

On Windows without these tools: `(Get-FileHash .\Moon-Pie-1.2.3-win-x64-setup.exe).Hash` and compare with the line
in `SHA256SUMS`.

## What you see when you install

- **Windows, signed:** a new release may still show "Windows protected your PC" for a while. SmartScreen trusts a
  file once enough people have downloaded it without problems, and that takes time (days to weeks) for every
  publisher; since 2024 no certificate type skips it. The dialog then names **SignPath Foundation** as the
  publisher instead of "Unknown publisher". Click **More info** → **Run anyway**. The trust carries over to later
  releases signed with the same certificate.
- **Windows, unsigned** (all releases before the project was accepted): "Windows protected your PC" with
  "Unknown publisher"; **More info** → **Run anyway**. Smart App Control (Windows 11) may refuse unsigned files
  altogether.
- **macOS:** see below.
- **Linux:** nothing asks; check `SHA256SUMS.asc` as above if you want to be sure.

### macOS

Apple signs and notarises only apps of members of the Apple Developer Program (99 USD a year; the fee waiver is for
non-profit organisations, schools and government bodies, not for individuals), so the Mac builds are ad-hoc signed
and not notarised. On macOS 15 (Sequoia) and later, Control-click → Open no longer gets past Gatekeeper:

1. Open Moon-Pie once; macOS says it cannot check it and offers only **Done** or **Move to Trash**. Choose Done.
2. System Settings → **Privacy & Security** → scroll to "Moon-Pie was blocked…" → **Open Anyway**, then confirm
   with your password.

Or, in Terminal, after checking the checksum: `xattr -dr com.apple.quarantine /Applications/Moon-Pie.app`.
This removes the download mark and skips Gatekeeper's first-run checks for that app, so use it only on a file you
verified.

## Reporting a problem with a signed file

If a file signed for Moon-Pie does something it should not, or was signed without coming from this repository,
report it privately as described in [SECURITY.md](../SECURITY.md), and to SignPath Foundation
(<https://signpath.org>), which can revoke the signature.
