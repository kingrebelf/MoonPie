export interface Frontmatter {
  data: Record<string, string>;
  body: string;
}

/**
 * Minimal frontmatter parser: `key: value` pairs between `---` fences.
 * Supports quoted values and `>`/`|` block scalars. This is deliberately not a
 * YAML parser; memory and skill files only need flat string fields.
 */
export function parseFrontmatter(source: string): Frontmatter {
  const text = source.replace(/^﻿/, '');
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { data: {}, body: text };
  const data: Record<string, string> = {};
  const lines = m[1]!.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const kv = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    let value = kv[2]!.trim();
    if (value === '>' || value === '|' || value === '>-' || value === '|-') {
      const fold = value.startsWith('>');
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]!) || lines[i + 1] === '')) {
        block.push(lines[++i]!.trim());
      }
      value = fold ? block.join(' ').trim() : block.join('\n').trim();
    } else if ((value.startsWith('"') && value.endsWith('"') && value.length >= 2) || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      else value = value.replace(/''/g, "'");
    }
    data[key] = value;
  }
  return { data, body: text.slice(m[0].length) };
}

export function stringifyFrontmatter(data: Record<string, string>, body: string): string {
  const lines = Object.entries(data).map(([k, v]) => `${k}: ${yamlScalar(v)}`);
  return `---\n${lines.join('\n')}\n---\n\n${body.replace(/^\n+/, '')}${body.endsWith('\n') ? '' : '\n'}`;
}

function yamlScalar(value: string): string {
  const oneLine = value.replace(/\r?\n/g, ' ').trim();
  if (oneLine === '' || /^[\s"'>|#&*!%@`\[\]{},-]|:\s|\s#|:$/.test(oneLine)) {
    return `"${oneLine.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return oneLine;
}
