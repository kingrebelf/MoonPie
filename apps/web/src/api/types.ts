/**
 * Every wire type of the web UI. The Moon-Pie contract comes from `@moonpie/shared` (the same file the server
 * compiles against); the OpenAI and Anthropic dialect shapes, which Moon-Pie passes through, are in `./openai`.
 * Nothing here is a guess at the server: if a shape is missing, add it to `packages/shared` first.
 */
export * from '@moonpie/shared';
export * from './openai';

/** Answer of routes that only confirm (`204` is `undefined`). */
export type Ok = void;
