/**
 * Pages of a server's web UI the desktop app links to instead of rebuilding them. `serverUrl` is a
 * `ServerProfile.url` (an origin without a trailing slash and without `/v1`); both are stripped again to be safe.
 */
export function webPageUrl(serverUrl: string, path: string): string {
  const base = serverUrl.trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  return `${base}/${path.replace(/^\/+/, '')}`;
}

/** The model library: search Hugging Face, download, upload or pick files, test-load. Needs an owner/admin sign-in. */
export const modelsPageUrl = (serverUrl: string): string => webPageUrl(serverUrl, 'models');

/** The admin job queue: every generator job across users, with cancel, move to the front and priority. Owner/admin. */
export const queuePageUrl = (serverUrl: string): string => webPageUrl(serverUrl, 'queue');

/** The log viewer: the server's and every worker's log, followed live and searched. Needs an owner sign-in. */
export const logsPageUrl = (serverUrl: string): string => webPageUrl(serverUrl, 'logs');

/** Models → Health: is each model worker installed, and does its self-check pass. Needs an owner/admin sign-in. */
export const installHealthPageUrl = (serverUrl: string): string => webPageUrl(serverUrl, 'models?tab=health');

/** The API explorer: every route of the server from its OpenAPI document, with a runner. Needs a web sign-in. */
export const apiExplorerUrl = (serverUrl: string): string => webPageUrl(serverUrl, 'api-explorer');
