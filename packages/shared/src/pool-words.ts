/**
 * The words the UI uses for the GPU pool, in one place so every label says the same thing (UI-39). A "generator" is a
 * model that is not a language model (image, 3D, sound, video, voice); a "worker" is the process that runs one.
 */
export const POOL_WORDS = {
  /** Load a model and keep it loaded (pin). */
  pin: 'Keep loaded',
  /** Stop keeping it loaded: it unloads once idle (unpin). */
  unpin: 'Release',
  /** Shown on a pinned model. */
  pinned: 'Kept loaded',
  unload: 'Unload',
  unloaded: 'Unloaded',
  /** On its way out of a GPU. */
  unloading: 'Unloading',
  /** Unloaded to make room for another model. */
  evicted: 'Evicted',
  loaded: 'Loaded',
  /** A GPU that takes nothing new while models still on it finish. */
  draining: 'Draining',
  /** A GPU that takes nothing new and has nothing left on it. */
  drained: 'Drained',
  generator: 'generator',
  generators: 'generators',
  worker: 'worker',
  workers: 'workers',
} as const;

/** The pill of a GPU taken out of the pool: Draining while a model is still on it, Drained once it is empty. */
export function drainWord(residents: number): string {
  return residents > 0 ? POOL_WORDS.draining : POOL_WORDS.drained;
}
