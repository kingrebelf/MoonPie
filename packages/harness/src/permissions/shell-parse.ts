/**
 * A deliberately small POSIX-shell parser, sufficient to split a command line
 * into simple commands for permission checks. It understands quoting,
 * escapes, `;` `&&` `||` `|` `&`, subshells, command/process substitution
 * (parsed recursively), redirections, env-assignment prefixes, heredocs and
 * the common control-flow keywords. Anything it cannot follow sets
 * `unparseable`, which callers must treat as "ask".
 */

export interface Redirect {
  op: string;
  target: string;
  /** Target contains an expansion and cannot be resolved statically. */
  dynamic: boolean;
  /** True for output redirections to a file. */
  write: boolean;
  /** True for input redirections from a file. */
  read: boolean;
}

export interface SimpleCommand {
  /** Command name with quotes removed; empty for a bare assignment. */
  name: string;
  /** Arguments after the name, quotes removed. */
  args: string[];
  /** Per-argument flag: contains `$VAR`, `$(...)`, backticks or an unquoted glob. */
  dynamicArgs: boolean[];
  /** Name contains an expansion. */
  dynamicName: boolean;
  assignments: { name: string; value: string }[];
  redirects: Redirect[];
  /** Source text of the command (without leading assignments and redirects resolved). */
  text: string;
  /** Receives the previous command's output through a pipe. */
  pipedFrom: boolean;
  /** Sends its output to the next command through a pipe. */
  pipesTo: boolean;
  /** Index of the pipeline this command belongs to (unique per parse). */
  pipeline: number;
  /** Nesting depth: 0 for top level, +1 inside each substitution/subshell string. */
  depth: number;
  /** For commands inside `$(...)`/backticks/`<(...)`: index of the command whose word contains them, if known. */
  parent?: number;
}

export interface ParsedShell {
  commands: SimpleCommand[];
  unparseable: boolean;
  /** Why parsing gave up, if it did. */
  reason?: string;
  hasHeredoc: boolean;
}

interface Word {
  value: string;
  dynamic: boolean;
  quoted: boolean;
  start: number;
  end: number;
}

const SKIP_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '}', 'time']);
const END_KEYWORDS = new Set(['fi', 'done', 'esac']);
const HEADER_KEYWORDS = new Set(['for', 'select', 'case', 'function']);

export function parseShell(source: string): ParsedShell {
  const state: ParsedShell = { commands: [], unparseable: false, hasHeredoc: false };
  const counter = { pipeline: 0 };
  try {
    parseInto(source, state, 0, counter, undefined);
  } catch (err) {
    state.unparseable = true;
    state.reason = err instanceof Error ? err.message : String(err);
  }
  return state;
}

function parseInto(src: string, out: ParsedShell, depth: number, counter: { pipeline: number }, parent: number | undefined): void {
  if (depth > 8) throw new Error('nesting too deep');
  let i = 0;
  const n = src.length;

  let words: Word[] = [];
  let redirects: Redirect[] = [];
  let pendingRedirect: { op: string } | null = null;
  let pipedFrom = false;
  let pipeline = counter.pipeline++;
  let cmdStart = -1;
  /** Heredocs waiting for their bodies; `expand` when the delimiter is unquoted (the body is expanded). */
  const heredocs: { delim: string; stripTabs: boolean; expand: boolean; parent: number | undefined }[] = [];
  /** Index of the last simple command this level pushed (the owner of a heredoc whose body follows). */
  let lastCommand: number | undefined;
  /** Nested sources discovered while reading the current command. */
  let nested: string[] = [];

  const finish = (pipesTo: boolean) => {
    if (pendingRedirect) throw new Error('redirection without a target');
    if (words.length > 0 || redirects.length > 0) {
      let w = words;
      // Drop control-flow keywords that precede the real command.
      while (w.length > 0 && !w[0]!.quoted && SKIP_KEYWORDS.has(w[0]!.value)) w = w.slice(1);
      const first = w[0];
      const assignments: { name: string; value: string }[] = [];
      let idx = 0;
      if (first && !first.quoted && (END_KEYWORDS.has(first.value) || HEADER_KEYWORDS.has(first.value))) {
        // `for x in a b`, `case $x in`, `done`: no command to run in this segment.
        if (first.value === 'function') throw new Error('function definitions are not analysed');
        w = [];
      }
      while (idx < w.length) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)\+?=([\s\S]*)$/.exec(w[idx]!.value);
        // The `NAME=` part must be unquoted in the source; the value may be quoted.
        if (!m || !/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(src.slice(w[idx]!.start, w[idx]!.end))) break;
        assignments.push({ name: m[1]!, value: m[2]! });
        idx++;
      }
      const rest = w.slice(idx);
      if (rest.length > 0 || assignments.length > 0 || redirects.length > 0) {
        const index = out.commands.length;
        lastCommand = index;
        for (const h of heredocs) if (h.parent === undefined) h.parent = index;
        out.commands.push({
          name: rest[0]?.value ?? '',
          args: rest.slice(1).map((x) => x.value),
          dynamicArgs: rest.slice(1).map((x) => x.dynamic),
          dynamicName: rest[0]?.dynamic ?? false,
          assignments,
          redirects,
          text: rest.length > 0 ? src.slice(rest[0]!.start, rest[rest.length - 1]!.end).trim() : '',
          pipedFrom,
          pipesTo,
          pipeline,
          depth,
          parent,
        });
        for (const inner of nested) parseInto(inner, out, depth + 1, counter, index);
      } else {
        for (const inner of nested) parseInto(inner, out, depth + 1, counter, parent);
      }
    } else {
      for (const inner of nested) parseInto(inner, out, depth + 1, counter, parent);
    }
    words = [];
    redirects = [];
    nested = [];
    cmdStart = -1;
    pipedFrom = pipesTo;
    if (!pipesTo) pipeline = counter.pipeline++;
  };

  const pushWord = (w: Word) => {
    if (pendingRedirect) {
      const op = pendingRedirect.op;
      pendingRedirect = null;
      if (op.startsWith('<<') && op !== '<<<') {
        heredocs.push({ delim: w.value, stripTabs: op === '<<-', expand: !w.quoted, parent: undefined });
        out.hasHeredoc = true;
        return;
      }
      const isDup = (op.endsWith('&') || op === '>&' || op === '<&') && /^(\d+|-)$/.test(w.value);
      const base = op.replace(/^\d+/, '');
      const write = !isDup && (base.startsWith('>') || base.startsWith('&>') || base === '<>');
      const read = !isDup && base.startsWith('<') && base !== '<<<';
      redirects.push({ op, target: w.value, dynamic: w.dynamic, write, read });
      return;
    }
    words.push(w);
  };

  /** Read `$(...)` starting at the `(`; returns the index after the closing paren and the inner source. */
  const readParen = (open: number): { end: number; inner: string } => {
    let level = 0;
    let j = open;
    for (; j < n; j++) {
      const c = src[j]!;
      if (c === '\\') {
        j++;
        continue;
      }
      if (c === "'") {
        const close = src.indexOf("'", j + 1);
        if (close === -1) throw new Error('unterminated single quote');
        j = close;
        continue;
      }
      if (c === '"') {
        j = skipDouble(j);
        continue;
      }
      if (c === '(') level++;
      else if (c === ')') {
        level--;
        if (level === 0) return { end: j + 1, inner: src.slice(open + 1, j) };
      }
    }
    throw new Error('unbalanced parentheses');
  };

  /** Skip a double-quoted string starting at its opening quote; returns index of the closing quote. */
  const skipDouble = (open: number): number => {
    for (let j = open + 1; j < n; j++) {
      if (src[j] === '\\') j++;
      else if (src[j] === '"') return j;
      else if (src[j] === '$' && src[j + 1] === '(' && src[j + 2] !== '(') j = readParen(j + 1).end - 1; // quotes inside $(...) nest
    }
    throw new Error('unterminated double quote');
  };

  /** Handle a `$` expansion at position j. Appends nested sources. Returns the index after it and the literal text. */
  const readDollar = (j: number): { end: number; text: string; dynamic: boolean } => {
    const next = src[j + 1];
    if (next === '(') {
      if (src[j + 2] === '(') {
        // $((...)): substitutions inside the arithmetic run too.
        const { end, inner } = readParen(j + 1);
        if (!inner.startsWith('(') || !inner.endsWith(')')) throw new Error('unterminated arithmetic expansion');
        nested.push(...scanExpansions(inner.slice(1, -1)));
        return { end, text: src.slice(j, end), dynamic: true };
      }
      const { end, inner } = readParen(j + 1);
      nested.push(inner);
      return { end, text: '$(...)', dynamic: true };
    }
    if (next === '{') {
      let level = 0;
      for (let k = j + 1; k < n; k++) {
        if (src[k] === '\\') k++;
        else if (src[k] === '{') level++;
        else if (src[k] === '}') {
          level--;
          if (level === 0) {
            const body = src.slice(j + 2, k);
            if (body.includes('$(') || body.includes('`')) throw new Error('command substitution inside ${...}');
            checkBraceBody(body);
            return { end: k + 1, text: src.slice(j, k + 1), dynamic: true };
          }
        }
      }
      throw new Error('unterminated ${');
    }
    const m = /^\$([A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(src.slice(j, j + 80));
    if (m) return { end: j + m[0].length, text: m[0], dynamic: true };
    return { end: j + 1, text: '$', dynamic: false };
  };

  const readBacktick = (j: number): number => {
    let k = j + 1;
    let inner = '';
    for (; k < n; k++) {
      if (src[k] === '\\' && k + 1 < n) {
        inner += src[k + 1] === '`' || src[k + 1] === '\\' || src[k + 1] === '$' ? src[k + 1] : src[k]! + src[k + 1]!;
        k++;
      } else if (src[k] === '`') {
        nested.push(inner);
        return k + 1;
      } else inner += src[k];
    }
    throw new Error('unterminated backtick');
  };

  while (i < n) {
    const c = src[i]!;

    if (c === '\n') {
      finish(false);
      i++;
      // Heredoc bodies start after this newline. A quoted delimiter (<<'EOF') keeps the body literal; an unquoted one
      // expands it, so $(...), backticks and $((...)) in the body run: they are analysed as nested commands.
      while (heredocs.length > 0) {
        const h = heredocs.shift()!;
        let found = false;
        const body: string[] = [];
        while (i < n) {
          let eol = src.indexOf('\n', i);
          if (eol === -1) eol = n;
          let line = src.slice(i, eol);
          if (h.stripTabs) line = line.replace(/^\t+/, '');
          i = Math.min(n, eol + 1);
          if (line === h.delim) {
            found = true;
            break;
          }
          body.push(line);
        }
        if (!found) throw new Error('unterminated heredoc');
        if (h.expand) for (const inner of scanExpansions(body.join('\n'))) parseInto(inner, out, depth + 1, counter, h.parent ?? lastCommand);
      }
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i++;
      continue;
    }
    if (c === '\\' && src[i + 1] === '\n') {
      i += 2;
      continue;
    }
    if (c === '#') {
      const eol = src.indexOf('\n', i);
      i = eol === -1 ? n : eol;
      continue;
    }
    if (c === ';') {
      finish(false);
      i += src[i + 1] === ';' ? 2 : 1;
      continue;
    }
    if (c === '&') {
      if (src[i + 1] === '&') {
        finish(false);
        i += 2;
        continue;
      }
      if (src[i + 1] === '>') {
        const op = src[i + 2] === '>' ? '&>>' : '&>';
        pendingRedirect = { op };
        i += op.length;
        continue;
      }
      finish(false);
      i++;
      continue;
    }
    if (c === '|') {
      if (src[i + 1] === '|') {
        finish(false);
        i += 2;
        continue;
      }
      finish(true);
      i += src[i + 1] === '&' ? 2 : 1;
      continue;
    }
    if (c === '(') {
      if (words.length > 0) {
        // `name() { ... }` function definition or array assignment: too clever for us.
        throw new Error('unsupported "(" in the middle of a command');
      }
      const { end, inner } = readParen(i);
      // A subshell runs in the same pipeline position; analyse it as nested commands.
      nested.push(inner);
      // Make sure the nested commands are attached even if no word follows.
      finishSubshell();
      i = end;
      continue;
    }
    if (c === ')') throw new Error('unbalanced ")"');
    if (c === '<' || c === '>') {
      if ((c === '<' || c === '>') && src[i + 1] === '(') {
        // Process substitution <(...) or >(...)
        const { end, inner } = readParen(i + 1);
        nested.push(inner);
        pushWord({ value: `${c}(...)`, dynamic: true, quoted: false, start: i, end });
        if (cmdStart === -1) cmdStart = i;
        i = end;
        continue;
      }
      let op = c;
      if (src.startsWith('<<<', i)) op = '<<<';
      else if (src.startsWith('<<-', i)) op = '<<-';
      else if (src.startsWith('<<', i)) op = '<<';
      else if (src.startsWith('>>', i)) op = '>>';
      else if (src.startsWith('>|', i)) op = '>|';
      else if (src.startsWith('>&', i)) op = '>&';
      else if (src.startsWith('<&', i)) op = '<&';
      else if (src.startsWith('<>', i)) op = '<>';
      pendingRedirect = { op };
      i += op.length;
      continue;
    }

    // Read a word.
    const start = i;
    let value = '';
    let dynamic = false;
    let quoted = false;
    let sawContent = false;
    wordLoop: while (i < n) {
      const ch = src[i]!;
      switch (ch) {
        case ' ':
        case '\t':
        case '\r':
        case '\n':
        case ';':
        case '|':
        case '&':
        case ')':
          break wordLoop;
        case '(':
          if (value === '' && !sawContent) break wordLoop;
          throw new Error('unsupported "(" inside a word');
        case '<':
        case '>':
          // `2>file`: digits directly before a redirect are the fd, not a word.
          if (/^\d+$/.test(value) && !quoted) {
            value = '';
            sawContent = false;
          }
          break wordLoop;
        case '\\':
          if (i + 1 < n) {
            if (src[i + 1] !== '\n') value += src[i + 1];
            i += 2;
          } else i++;
          sawContent = true;
          quoted = quoted || true;
          continue;
        case "'": {
          const close = src.indexOf("'", i + 1);
          if (close === -1) throw new Error('unterminated single quote');
          value += src.slice(i + 1, close);
          i = close + 1;
          quoted = true;
          sawContent = true;
          continue;
        }
        case '"': {
          const close = skipDouble(i);
          let j = i + 1;
          while (j < close) {
            const d = src[j]!;
            if (d === '\\' && j + 1 < close) {
              const e = src[j + 1]!;
              value += e === '"' || e === '\\' || e === '$' || e === '`' ? e : e === '\n' ? '' : d + e;
              j += 2;
            } else if (d === '$') {
              const r = readDollar(j);
              value += r.text;
              dynamic = dynamic || r.dynamic;
              j = r.end;
            } else if (d === '`') {
              j = readBacktick(j);
              value += '`...`';
              dynamic = true;
            } else {
              value += d;
              j++;
            }
          }
          i = close + 1;
          quoted = true;
          sawContent = true;
          continue;
        }
        case '$': {
          if (src[i + 1] === "'") {
            const close = findAnsiClose(src, i + 2);
            value += decodeAnsiC(src.slice(i + 2, close));
            i = close + 1;
            quoted = true;
            sawContent = true;
            continue;
          }
          const r = readDollar(i);
          value += r.text;
          dynamic = dynamic || r.dynamic;
          i = r.end;
          sawContent = true;
          continue;
        }
        case '`':
          i = readBacktick(i);
          value += '`...`';
          dynamic = true;
          sawContent = true;
          continue;
        case '*':
        case '?':
        case '[':
          dynamic = true; // unquoted glob
          value += ch;
          i++;
          sawContent = true;
          continue;
        case '~':
          value += ch;
          i++;
          sawContent = true;
          continue;
        default:
          value += ch;
          i++;
          sawContent = true;
      }
    }
    if (i === start) throw new Error(`unexpected character "${src[i]}"`);
    if (value === '' && !sawContent && !quoted) continue; // fd number consumed before a redirect
    if (cmdStart === -1) cmdStart = start;
    pushWord({ value, dynamic, quoted, start, end: i });
  }
  if (heredocs.length > 0) throw new Error('unterminated heredoc');
  finish(false);

  function finishSubshell(): void {
    // Flush nested sources immediately so `(cmd)` with no surrounding words is analysed.
    const pending = nested;
    nested = [];
    for (const inner of pending) parseInto(inner, out, depth + 1, counter, parent);
  }
}

/**
 * `${...}` forms that run code hidden in a variable's value: `${!name}` (indirect: an array subscript in the value is
 * evaluated) and `${name@P}` (prompt expansion runs `$(...)` in the value). They cannot be followed statically.
 */
function checkBraceBody(body: string): void {
  if (body.startsWith('!') && body.length > 1) throw new Error('indirect expansion ${!...} is not analysed');
  if (/@P$/.test(body)) throw new Error('prompt expansion ${...@P} is not analysed');
}

/** Index of the `)` that closes the `(` at `open` in `text`, honouring quotes and backslashes. */
function closeParen(text: string, open: number): number {
  let level = 0;
  for (let j = open; j < text.length; j++) {
    const c = text[j]!;
    if (c === '\\') j++;
    else if (c === "'") {
      const close = text.indexOf("'", j + 1);
      if (close === -1) throw new Error('unterminated single quote');
      j = close;
    } else if (c === '(') level++;
    else if (c === ')' && --level === 0) return j;
  }
  throw new Error('unbalanced parentheses');
}

/**
 * The command sources of every `$(...)` and backtick in text that the shell expands but does not split into
 * commands itself (an unquoted heredoc body, an arithmetic expression), including those inside `$((...))`.
 */
export function scanExpansions(text: string): string[] {
  const found: string[] = [];
  for (let j = 0; j < text.length; j++) {
    const c = text[j]!;
    if (c === '\\') {
      j++;
      continue;
    }
    if (c === '`') {
      let inner = '';
      let k = j + 1;
      for (; k < text.length && text[k] !== '`'; k++) {
        if (text[k] === '\\' && k + 1 < text.length) inner += text[++k];
        else inner += text[k];
      }
      if (k >= text.length) throw new Error('unterminated backtick');
      found.push(inner);
      j = k;
      continue;
    }
    if (c !== '$') continue;
    if (text[j + 1] === '(') {
      const end = closeParen(text, j + 1);
      if (text[j + 2] === '(') found.push(...scanExpansions(text.slice(j + 3, end - 1)));
      else found.push(text.slice(j + 2, end));
      j = end;
    } else if (text[j + 1] === '{') {
      const end = text.indexOf('}', j + 2);
      if (end === -1) throw new Error('unterminated ${');
      const body = text.slice(j + 2, end);
      checkBraceBody(body);
      if (body.includes('$(') || body.includes('`')) throw new Error('command substitution inside ${...}');
      j = end;
    }
  }
  return found;
}

function findAnsiClose(src: string, from: number): number {
  for (let j = from; j < src.length; j++) {
    if (src[j] === '\\') j++;
    else if (src[j] === "'") return j;
  }
  throw new Error("unterminated $'...'");
}

function decodeAnsiC(s: string): string {
  return s.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/g, (_, e: string) => {
    if (e[0] === 'x') return String.fromCharCode(parseInt(e.slice(1), 16));
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8));
    switch (e) {
      case 'n': return '\n';
      case 't': return '\t';
      case 'r': return '\r';
      case 'e': return '\u001b';
      default: return e;
    }
  });
}
