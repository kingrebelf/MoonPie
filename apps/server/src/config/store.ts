import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import { z } from 'zod';
import { ConfigSchema, RESTART_REQUIRED_SECTIONS, RESTART_REQUIRED_SETTINGS, applyMergePatch, type Config, type Settings } from '@moonpie/shared';
import { deepMerge, errorMessage, isRecord, writeFileAtomic } from '../util/misc.js';

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly issues: string[] = [],
  ) {
    super(message);
    this.name = 'ConfigError';
  }
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
}

/** Validate a raw config document, applying defaults. Cross-field rules live here, not in the schema. */
export function validateConfig(raw: unknown): Config {
  const result = ConfigSchema.safeParse(raw ?? {});
  if (!result.success) throw new ConfigError('config is not valid', formatIssues(result.error));
  const config = result.data;
  const issues: string[] = [];
  const names = new Map<string, string>();
  for (const model of config.models.llm) {
    for (const name of [model.id, ...model.aliases]) {
      const owner = names.get(name.toLowerCase());
      if (owner && owner !== model.id) issues.push(`models.llm: "${name}" is used by both ${owner} and ${model.id}`);
      names.set(name.toLowerCase(), model.id);
    }
    if (model.type === 'llama-server' && model.max_replicas < model.min_replicas) {
      issues.push(`models.llm.${model.id}: max_replicas is below min_replicas`);
    }
  }
  if (config.models.default_llm && !config.models.llm.some((model) => model.id === config.models.default_llm)) {
    issues.push(`models.default_llm: "${config.models.default_llm}" is not a model id`);
  }
  const binds = new Set<string>();
  const listenerNames = new Set<string>();
  for (const listener of config.listeners) {
    const bind = `${listener.host}:${listener.port}`;
    if (binds.has(bind)) issues.push(`listeners: ${bind} is bound twice`);
    if (listenerNames.has(listener.name)) issues.push(`listeners: the name "${listener.name}" is used twice`);
    binds.add(bind);
    listenerNames.add(listener.name);
  }
  if (issues.length) throw new ConfigError('config is not valid', issues);
  return config;
}

/** Sections of `config.json` that the core leaves open and an extension owns. */
export const EXTENSION_SECTIONS = ['pool', 'generators', 'monitor', 'agents', 'channels', 'preload', 'schedules', 'webhooks', 'thermal', 'backups', 'watchdog',
  // Pie Radio and Daily Slice (src/radio/, src/slice/).
  'radio', 'daily_slice',
  // Moonlight Shift (src/moonlight/).
  'moonlight',
  // Frontier CLIs (src/frontier/).
  'frontier',
] as const;
export type ExtensionSection = (typeof EXTENSION_SECTIONS)[number];

export interface ConfigChange {
  previous: Config;
  current: Config;
  /** Top-level sections whose change needs a restart to take effect. */
  restartRequired: string[];
}

interface ConfigStoreEvents {
  change: [ConfigChange];
  error: [Error];
}

/**
 * `config.json`: loaded and validated at start, written atomically, and re-read when the file changes on disk.
 * Subscribers get `change` for every accepted edit; a bad on-disk edit is reported through `error` and ignored.
 */
export class ConfigStore extends EventEmitter<ConfigStoreEvents> {
  private current: Config;
  private rawText: string;
  private watcher: FSWatcher | null = null;
  /** Inode the watch is attached to: an atomic replace swaps it and leaves the watch on the dead one. */
  private watchedIno: number | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private readonly pendingRestart = new Set<string>();
  private readonly sectionSchemas = new Map<ExtensionSection, z.ZodType>();

  constructor(readonly file: string) {
    super();
    this.rawText = existsSync(file) ? readFileSync(file, 'utf8') : '{}';
    this.current = validateConfig(this.parse(this.rawText));
    if (!existsSync(file)) this.persist(this.current);
  }

  private parse(text: string): unknown {
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new ConfigError(`${this.file} is not valid JSON: ${errorMessage(error)}`);
    }
  }

  get value(): Config {
    return this.current;
  }

  /**
   * Version of the stored file: a hash of its text, so it changes with every write (ours, or an edit of the file that
   * was picked up). `GET /api/settings` reports it; a `PATCH` made against an older one is refused (409).
   */
  get revision(): string {
    return createHash('sha256').update(this.rawText).digest('hex').slice(0, 16);
  }

  get settings(): Settings {
    return this.current.settings;
  }

  /** Sections changed since start that still need a restart. */
  get restartRequired(): string[] {
    return [...this.pendingRestart];
  }

  /**
   * An extension contributes the schema of its section (`pool`, `generators`, `monitor`, `agents`). From then on a
   * patch that would make that section invalid is refused like any other invalid config, and
   * `GET /api/settings/schema` describes the section. The stored value is not rewritten: defaults stay implicit.
   */
  registerSection(section: ExtensionSection, schema: z.ZodType): void {
    this.sectionSchemas.set(section, schema);
  }

  /** JSON Schema (draft 2020-12) of the whole config, every registered extension section included. */
  jsonSchema(): Record<string, unknown> {
    const options = { io: 'input', unrepresentable: 'any' } as const;
    const schema = z.toJSONSchema(ConfigSchema, options) as Record<string, unknown> & { properties?: Record<string, unknown> };
    for (const [section, sectionSchema] of this.sectionSchemas) {
      const { $schema: _dialect, ...body } = z.toJSONSchema(sectionSchema, options) as Record<string, unknown>;
      schema.properties = { ...schema.properties, [section]: { ...body, default: {} } };
    }
    return schema;
  }

  private validate(raw: unknown, changedFrom: Config | null): Config {
    const config = validateConfig(raw);
    const issues: string[] = [];
    for (const [section, schema] of this.sectionSchemas) {
      // Only a section this change touches is checked, so an old invalid value elsewhere cannot block an unrelated edit.
      if (changedFrom && JSON.stringify(changedFrom[section]) === JSON.stringify(config[section])) continue;
      const result = schema.safeParse(config[section]);
      if (!result.success) issues.push(...result.error.issues.map((issue) => `${[section, ...issue.path].join('.')}: ${issue.message}`));
    }
    if (issues.length) throw new ConfigError('config is not valid', issues);
    return config;
  }

  /**
   * Deep-merge a patch into the current config, validate, write, and notify. `mergePatch`: JSON Merge Patch
   * (RFC 7396), where `null` removes the key (`PATCH /api/settings`); otherwise `null` is stored as a value.
   */
  patch(patch: unknown, options: { mergePatch?: boolean } = {}): ConfigChange {
    if (!isRecord(patch)) throw new ConfigError('send a JSON object');
    const merged = options.mergePatch ? applyMergePatch(this.current, patch) : deepMerge(this.current, patch);
    return this.apply(this.validate(merged, this.current), true);
  }

  /** Replace the whole config. */
  replace(next: unknown): ConfigChange {
    return this.apply(this.validate(next, this.current), true);
  }

  private persist(config: Config): void {
    this.rawText = `${JSON.stringify(config, null, 2)}\n`;
    writeFileAtomic(this.file, this.rawText, 0o640);
    this.rearmIfReplaced();
  }

  private apply(next: Config, write: boolean): ConfigChange {
    const previous = this.current;
    const at = (config: Config, path: string): unknown => path.split('.').reduce<unknown>((value, part) => (isRecord(value) ? value[part] : undefined), config);
    const restartRequired: string[] = [
      ...RESTART_REQUIRED_SECTIONS.filter((section) => JSON.stringify(previous[section]) !== JSON.stringify(next[section])),
      // Single settings read once at start (help/restart.ts), named by their path.
      ...Object.keys(RESTART_REQUIRED_SETTINGS).filter((path) => JSON.stringify(at(previous, path)) !== JSON.stringify(at(next, path))),
    ];
    if (write) this.persist(next);
    this.current = next;
    for (const section of restartRequired) this.pendingRestart.add(section);
    const change: ConfigChange = { previous, current: next, restartRequired };
    this.emit('change', change);
    return change;
  }

  /** Pick up edits made to the file by the wizard or an editor. */
  watch(): void {
    if (this.watcher) return;
    this.watchedIno = this.inode();
    this.watcher = watch(this.file, { persistent: false }, () => {
      if (this.debounce) clearTimeout(this.debounce);
      this.debounce = setTimeout(() => this.reloadFromDisk(), 200);
    });
    this.watcher.on('error', (error) => this.emit('error', error));
  }

  private inode(): number | null {
    try {
      return statSync(this.file).ino;
    } catch {
      return null;
    }
  }

  /** Move the watch onto the file's current inode when it was replaced (our own atomic save, or an editor's). */
  private rearmIfReplaced(): void {
    if (!this.watcher || this.inode() === this.watchedIno) return;
    this.watcher.close();
    this.watcher = null;
    this.watch();
  }

  reloadFromDisk(): void {
    try {
      if (!existsSync(this.file)) return;
      // Re-arm before anything else: an unchanged text (our own save) must not leave the watch on the old inode.
      this.rearmIfReplaced();
      const text = readFileSync(this.file, 'utf8');
      if (text === this.rawText) return;
      const next = this.validate(this.parse(text), this.current);
      this.rawText = text;
      this.apply(next, false);
    } catch (error) {
      this.emit('error', error instanceof Error ? error : new Error(String(error)));
    }
  }

  close(): void {
    if (this.debounce) clearTimeout(this.debounce);
    this.watcher?.close();
    this.watcher = null;
  }
}
