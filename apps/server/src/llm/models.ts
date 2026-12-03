import type { LlmModel } from '@moonpie/shared';
import type { ConfigStore } from '../config/store.js';

/** The LLM model list from config (`models.llm[]`), with alias resolution. Always reads the live config. */
export class ModelRegistry {
  constructor(private readonly config: ConfigStore) {}

  list(): LlmModel[] {
    return this.config.value.models.llm.filter((model) => model.enabled);
  }

  all(): LlmModel[] {
    return this.config.value.models.llm;
  }

  get(id: string): LlmModel | undefined {
    return this.list().find((model) => model.id === id);
  }

  /** The model `default` (and a request without a model) resolves to. */
  defaultModel(): LlmModel | undefined {
    const models = this.list();
    const configured = this.config.value.models.default_llm;
    return models.find((model) => model.id === configured) ?? models[0];
  }

  /** Resolve a client-supplied name: an id, an alias (case-insensitive), `default`, or empty for the default model. */
  resolve(name: string | undefined | null): LlmModel | undefined {
    if (!name || name === 'default') return this.defaultModel();
    const wanted = name.toLowerCase();
    return this.list().find(
      (model) => model.id.toLowerCase() === wanted || model.aliases.some((alias) => alias.toLowerCase() === wanted),
    );
  }

  /** Does a key's allow-list (ids or aliases; empty = all) permit this model? */
  allowedFor(allowList: readonly string[], model: LlmModel): boolean {
    if (allowList.length === 0) return true;
    return allowList.some((entry) => this.resolve(entry)?.id === model.id);
  }
}
