import nodePath from 'node:path';
import { applySettingsPatch, migrateSettings } from '../shared/settings.js';
import type { Settings } from '../shared/types.js';
import { Debounced, readJson, writeJson } from './files.js';

/** settings.json: loaded (and migrated) once, kept in memory, written back atomically after changes. */
export class SettingsStore {
  private current!: Settings;
  private readonly saver: Debounced;
  private readonly listeners = new Set<(s: Settings) => void>();
  readonly file: string;
  migratedFrom: number | null = null;

  constructor(dataDir: string) {
    this.file = nodePath.join(dataDir, 'settings.json');
    this.saver = new Debounced(() => writeJson(this.file, this.current), 80);
  }

  async load(): Promise<Settings> {
    const raw = await readJson(this.file);
    const result = migrateSettings(raw);
    this.current = result.settings;
    this.migratedFrom = result.migrated ? result.from : null;
    if (result.migrated && raw !== null) {
      // Keep the pre-migration file once, then write the new shape.
      await writeJson(`${this.file}.v${result.from ?? 0}.bak`, raw).catch(() => {});
      await writeJson(this.file, this.current);
    }
    return this.current;
  }

  get value(): Settings {
    return this.current;
  }

  onChange(listener: (s: Settings) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Replace settings through a mutator. The result is re-validated before it is kept. */
  update(mutate: (draft: Settings) => void): Settings {
    const draft = structuredClone(this.current);
    mutate(draft);
    this.current = applySettingsPatch(draft, {});
    this.saver.schedule();
    for (const l of this.listeners) l(this.current);
    return this.current;
  }

  patch(patch: Record<string, unknown>): Settings {
    this.current = applySettingsPatch(this.current, patch);
    this.saver.schedule();
    for (const l of this.listeners) l(this.current);
    return this.current;
  }

  flush(): Promise<void> {
    return this.saver.flush();
  }
}
