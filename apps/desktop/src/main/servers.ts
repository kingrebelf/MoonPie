/** Server profiles: the list lives in settings, the API keys in the secret store. */
import { randomUUID } from 'node:crypto';
import { normalizeServerUrl } from '../shared/settings.js';
import { tailOf } from '../shared/redact.js';
import { checkUpdateUrl } from '../shared/updates.js';
import type { ServerProfile } from '../shared/types.js';
import { AppError, type AppContext } from './context.js';
import type { ServerAuth } from './server-api.js';

export const serverSecret = (id: string) => `server:${id}`;

export class Servers {
  constructor(private readonly ctx: AppContext) {}

  list(): ServerProfile[] {
    return this.ctx.settings.value.servers;
  }

  get(id: string | null | undefined): ServerProfile | null {
    const wanted = id ?? this.ctx.settings.value.activeServerId;
    return this.list().find((s) => s.id === wanted) ?? null;
  }

  /** URL and key for requests. Throws a readable error when the profile or its key is gone. */
  auth(id: string | null | undefined): ServerAuth {
    const profile = this.get(id);
    if (!profile) throw new AppError('no_server', 'No Moon-Pie server is set up. Add one in Settings.');
    const apiKey = this.ctx.secrets.get(serverSecret(profile.id));
    if (profile.hasKey && apiKey === null) {
      throw new AppError('key_unavailable', `The API key for "${profile.name}" can no longer be read from the system keychain. Enter it again in Settings.`);
    }
    return { url: profile.url, apiKey };
  }

  async save(input: { id?: string; name: string; url: string; apiKey?: string; scopes?: string[]; makeActive?: boolean }): Promise<ServerProfile> {
    const url = normalizeServerUrl(input.url);
    const id = input.id ?? randomUUID().slice(0, 8);
    if (input.apiKey !== undefined) await this.ctx.secrets.set(serverSecret(id), input.apiKey.trim());
    const hasKey = this.ctx.secrets.has(serverSecret(id));
    let saved!: ServerProfile;
    this.ctx.settings.update((s) => {
      const existing = s.servers.find((p) => p.id === id);
      saved = {
        id,
        name: input.name,
        url,
        keyTail: input.apiKey !== undefined ? tailOf(input.apiKey.trim()) : (existing?.keyTail ?? null),
        hasKey,
        scopes: input.scopes ?? existing?.scopes ?? [],
        lastOkAt: input.scopes ? Date.now() : (existing?.lastOkAt ?? null),
        updateUrl: existing?.updateUrl ?? null,
      };
      if (existing) Object.assign(existing, saved);
      else s.servers.push(saved);
      if (input.makeActive || !s.activeServerId) s.activeServerId = id;
    });
    return saved;
  }

  /** "Use a custom update address" for one profile; null goes back to `<server>/downloads/`. */
  setUpdateUrl(id: string, url: string | null): ServerProfile {
    const problem = url === null ? null : checkUpdateUrl(url);
    if (problem) throw new AppError('bad_update_url', problem);
    let saved: ServerProfile | null = null;
    this.ctx.settings.update((s) => {
      const p = s.servers.find((x) => x.id === id);
      if (!p) return;
      p.updateUrl = url === null ? null : url.trim();
      saved = { ...p };
    });
    if (!saved) throw new AppError('not_found', 'There is no such server.');
    return saved;
  }

  async remove(id: string): Promise<void> {
    await this.ctx.secrets.delete(serverSecret(id));
    this.ctx.settings.update((s) => {
      s.servers = s.servers.filter((p) => p.id !== id);
      if (s.activeServerId === id) s.activeServerId = s.servers[0]?.id ?? null;
    });
  }

  noteScopes(id: string, scopes: string[]): void {
    this.ctx.settings.update((s) => {
      const p = s.servers.find((x) => x.id === id);
      if (p) {
        p.scopes = scopes;
        p.lastOkAt = Date.now();
      }
    });
  }
}
