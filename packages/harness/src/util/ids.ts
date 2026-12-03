import { randomBytes } from 'node:crypto';

/** Short, URL-safe, sortable-enough unique id with a readable prefix. */
export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(6).toString('hex')}`;
}
