/**
 * Facts fixed when the app is built (scripts/build.mjs fills them in with esbuild `define`):
 *   githubRepo  `owner/repo` whose GitHub Releases are the second update feed. From MOONPIE_GITHUB_REPO (CI sets it
 *               to the repository it builds), else the `repository` field of apps/desktop/package.json.
 *   signed      the build was signed with a real certificate (CI sets MOONPIE_SIGNED=1 when CSC_LINK is present).
 *               macOS installs updates by itself only for signed apps.
 *   updatePublicKey  Ed25519 public key(s) that sign the update feeds (SEC-16, src/main/feed-signature.ts). From
 *               MOONPIE_UPDATE_PUBLIC_KEY, else apps/desktop/build/update-public-key.pem when that file exists. Empty:
 *               feeds are not verified, and a server feed then never installs an update without a click.
 * Under tests (no define) they fall back to "unknown".
 */
declare const __MOONPIE_GITHUB_REPO__: string | undefined;
declare const __MOONPIE_SIGNED__: boolean | undefined;
declare const __MOONPIE_UPDATE_PUBLIC_KEY__: string | undefined;

export const BUILD_INFO = {
  githubRepo: typeof __MOONPIE_GITHUB_REPO__ === 'string' ? __MOONPIE_GITHUB_REPO__ : '',
  signed: typeof __MOONPIE_SIGNED__ === 'boolean' ? __MOONPIE_SIGNED__ : false,
  updatePublicKey: typeof __MOONPIE_UPDATE_PUBLIC_KEY__ === 'string' ? __MOONPIE_UPDATE_PUBLIC_KEY__ : '',
};
