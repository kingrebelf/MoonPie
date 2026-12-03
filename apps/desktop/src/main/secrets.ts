/**
 * Secret storage. API keys, SSH passwords and passphrases, and MCP credentials are encrypted with Electron
 * `safeStorage` (Keychain / DPAPI / libsecret / kwallet) and only the ciphertext is written to `secrets.json`.
 *
 * The encryption backend is injected so the wrapper can be unit-tested without Electron. When the OS offers no
 * encryption at all, nothing is written: secrets live in memory until the app quits and the UI says so.
 */
import { readJson, writeJson } from './files.js';
import type { SecretsStatus } from '../shared/types.js';

export interface SecretBackend {
  isAvailable(): Promise<boolean>;
  encrypt(plain: string): Promise<Buffer>;
  decrypt(cipher: Buffer): Promise<string>;
  /** Name of the OS backend, for display. */
  name(): string;
}

interface SecretFile {
  v: 1;
  backend: string;
  items: Record<string, string>;
}

export class SecretStore {
  /** Ciphertext as stored on disk (base64). */
  private items = new Map<string, string>();
  /** Decrypted values, held in memory only. Also the only home of secrets when no encryption is available. */
  private plain = new Map<string, string>();
  private available = false;
  private loaded = false;
  private writing: Promise<void> = Promise.resolve();

  /**
   * `allowWeak` answers whether the user accepted Linux's `basic_text` backend (a fixed built-in key, which only
   * stops casual reading). Without that consent, secrets are not written to disk on such a system.
   */
  constructor(
    private readonly file: string,
    private readonly backend: SecretBackend,
    private readonly allowWeak: () => boolean = () => false,
  ) {}

  private get weak(): boolean {
    return this.available && this.backend.name() === 'basic_text';
  }

  /** Secrets are written to disk only when real (or explicitly accepted weak) encryption is there. */
  private get persistent(): boolean {
    return this.available && (!this.weak || this.allowWeak());
  }

  status(): SecretsStatus {
    return { available: this.available, backend: this.available ? this.backend.name() : 'none', weak: this.weak, persistent: this.persistent };
  }

  /** The weak-storage consent changed: write what is in memory, or remove what was written. */
  async applyPolicy(): Promise<void> {
    await this.load();
    if (this.persistent) {
      for (const [name, value] of this.plain) if (!this.items.has(name)) this.items.set(name, (await this.backend.encrypt(value)).toString('base64'));
    } else this.items.clear();
    await this.persist();
  }

  /** Read the file and decrypt everything once, so later reads are synchronous. */
  load(): Promise<void> {
    this.loading ??= this.doLoad();
    return this.loading;
  }
  private loading: Promise<void> | null = null;

  private async doLoad(): Promise<void> {
    this.loaded = true;
    const data = await readJson<SecretFile>(this.file);
    if (data && data.v === 1 && data.items && typeof data.items === 'object') {
      for (const [k, v] of Object.entries(data.items)) if (typeof v === 'string') this.items.set(k, v);
    }
    // A keychain service that does not answer (a session bus without a secret service can hang for ~25 s) must
    // not hold up the app: start without it and pick the secrets up when it does answer.
    const probe = this.backend.isAvailable().catch(() => false);
    const quick = await Promise.race([probe, new Promise<null>((r) => setTimeout(() => r(null), this.probeTimeoutMs))]);
    if (quick === null) {
      void probe.then(async (ok) => {
        if (!ok) return;
        this.available = true;
        await this.decryptAll();
        this.onLateAvailable?.();
      });
      return;
    }
    this.available = quick;
    if (!this.available) return;
    await this.decryptAll();
  }

  /** Called when the keychain answered only after start-up. */
  onLateAvailable: (() => void) | null = null;
  probeTimeoutMs = 4000;

  private async decryptAll(): Promise<void> {
    await Promise.all(
      [...this.items].map(async ([name, cipher]) => {
        try {
          if (!this.plain.has(name)) this.plain.set(name, await this.backend.decrypt(Buffer.from(cipher, 'base64')));
        } catch {
          // The keychain changed (new login, restored backup): the entry stays listed but cannot be read.
        }
      }),
    );
  }

  has(name: string): boolean {
    return this.plain.has(name) || this.items.has(name);
  }

  /** One secret, or null when it is missing or can no longer be decrypted. */
  get(name: string): string | null {
    return this.plain.get(name) ?? null;
  }

  async set(name: string, value: string): Promise<{ persisted: boolean }> {
    await this.load();
    this.plain.set(name, value);
    if (!this.persistent) {
      if (this.items.delete(name)) await this.persist();
      return { persisted: false };
    }
    this.items.set(name, (await this.backend.encrypt(value)).toString('base64'));
    await this.persist();
    return { persisted: true };
  }

  async delete(name: string): Promise<void> {
    await this.load();
    this.plain.delete(name);
    if (this.items.delete(name)) await this.persist();
  }

  /** Remove every secret whose name starts with `prefix` (e.g. all values of one MCP server). */
  async deletePrefix(prefix: string): Promise<number> {
    await this.load();
    const names = this.names().filter((k) => k.startsWith(prefix));
    let changed = false;
    for (const k of names) {
      this.plain.delete(k);
      if (this.items.delete(k)) changed = true;
    }
    if (changed) await this.persist();
    return names.length;
  }

  names(): string[] {
    return [...new Set([...this.items.keys(), ...this.plain.keys()])].sort();
  }

  private persist(): Promise<void> {
    const snapshot: SecretFile = { v: 1, backend: this.backend.name(), items: Object.fromEntries(this.items) };
    this.writing = this.writing.then(() => writeJson(this.file, snapshot)).catch(() => {});
    return this.writing;
  }
}
