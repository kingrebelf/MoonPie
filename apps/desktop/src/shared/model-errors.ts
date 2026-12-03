/**
 * Plain-English wording for a model call that the server refused during a run: 401 (the key), 403 (the key's scopes
 * or the model's access list) and 429 (a rate limit or quota). The harness reports these as an `error` event whose
 * message is "Model server returned <status>: <server's message>" (packages/harness/src/llm/client.ts); the
 * transcript turns it into a notice with a title that says what happened and a hint that says what to do. The
 * server's own message stays in the detail, so nothing is hidden.
 */

export type ModelErrorKind = 'auth' | 'scope' | 'rate';

export interface ModelErrorWording {
  kind: ModelErrorKind;
  status: 401 | 403 | 429;
  title: string;
  hint: string;
}

const STATUS_RE = /\b(?:returned|status|HTTP)\s*:?\s*(401|403|429)\b/i;

/** The HTTP status of a model-call error message, when it is one of 401, 403 or 429. */
export function modelErrorStatus(message: string, code?: string | null): 401 | 403 | 429 | null {
  if (code && code !== 'http' && code !== 'internal') return null;
  const m = STATUS_RE.exec(message);
  return m ? (Number(m[1]) as 401 | 403 | 429) : null;
}

export function describeModelError(message: string, code?: string | null): ModelErrorWording | null {
  const status = modelErrorStatus(message, code);
  if (status === 401) {
    return {
      kind: 'auth',
      status,
      title: 'The server did not accept the API key',
      hint: 'The key is wrong, disabled, expired or was rotated. Enter the current key in Settings, "Servers and keys", then send a message to continue.',
    };
  }
  if (status === 403) {
    const scope = /\bscope\b/i.test(message);
    return {
      kind: 'scope',
      status,
      title: scope ? 'The API key lacks a permission this run needs' : 'The API key may not use this model',
      hint: scope
        ? 'Ask the server owner to add the llm scope to your key, then run the connection test again so the app knows.'
        : 'The key lacks the llm scope, or this model is not open to your key. Pick another model or ask the server owner.',
    };
  }
  if (status === 429) {
    return {
      kind: 'rate',
      status,
      title: 'The server is rate limiting your key',
      hint: 'Too many requests or the quota of your key is used up, and the retries ran out. Wait a minute, lower "Agents at a time" for fleets, or ask the owner to raise the limit.',
    };
  }
  return null;
}
