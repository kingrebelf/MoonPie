/**
 * Settings outside the restart-only sections (`listeners`, `hosts`, `web`) that are read once at start: saving them
 * changes `config.json` at once, but the running server goes on with the old value until it restarts. Each entry is
 * the reason, shown beside the setting ("Restart" badge) and in docs/CONFIGURATION.md; `PATCH /api/settings` lists a
 * changed one under `restart_required`.
 *
 * Kept in one table (not in each area's file) so that the settings forms, the config store and the docs agree.
 */
export const RESTART_REQUIRED_SETTINGS: Readonly<Record<string, string>> = {
  'agents.enabled': 'The agents module is set up when the server starts: turning it on or off takes a restart.',
  'agents.expose_public_api': 'Routes are attached to the listeners when the server starts.',
  'settings.tunnel.enabled': 'Read at start: saving it neither starts nor stops cloudflared (use Start and Stop on the Tunnel page for that).',
  'preload.pin.dir': 'The pin directory is prepared when the server starts.',
  'pool.simulate': 'The GPU probe is chosen when the server starts; switching simulation off again takes a restart.',
  'pool.nvidia_smi': 'Once nvidia-smi was not found, the pool stops calling it until the server restarts, so a corrected path applies after a restart.',
};

/** The restart reason of a config path (dotted), or null when the setting applies without one. */
export function restartReason(path: string): string | null {
  return RESTART_REQUIRED_SETTINGS[path] ?? null;
}
