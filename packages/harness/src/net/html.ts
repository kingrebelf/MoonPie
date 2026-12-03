const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', copy: '©', reg: '®', trade: '™',
  laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·', deg: '°', times: '×', euro: '€', pound: '£',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

const DROP_BLOCKS = /<(script|style|noscript|template|svg|canvas|iframe|object|embed|head|select|button|form|nav|footer|aside)\b[\s\S]*?<\/\1\s*>/gi;

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? decodeEntities(m[2] ?? m[3] ?? m[4] ?? '') : null;
}

function inline(html: string, baseUrl?: string): string {
  let s = html;
  s = s.replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_, attrs: string, body: string) => {
    const text = inline(body, baseUrl).trim();
    let href = attr(` ${attrs}`, 'href');
    if (!href || href.startsWith('#') || /^javascript:/i.test(href)) return text;
    if (baseUrl) {
      try {
        href = new URL(href, baseUrl).href;
      } catch {
        // keep as is
      }
    }
    return text ? `[${text}](${href})` : '';
  });
  s = s.replace(/<img\b([^>]*)>/gi, (_, attrs: string) => {
    const alt = attr(` ${attrs}`, 'alt');
    return alt ? `![${alt}]` : '';
  });
  s = s.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_, __, body: string) => (body.trim() ? `**${body.trim()}**` : ''));
  s = s.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_, __, body: string) => (body.trim() ? `*${body.trim()}*` : ''));
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi, (_, body: string) => `\`${body.replace(/<[^>]+>/g, '')}\``);
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  return decodeEntities(s).replace(/[ \t\f\v ]+/g, ' ');
}

/** Convert HTML to readable Markdown. Heuristic and dependency-free; good enough for an LLM to read. */
export function htmlToMarkdown(html: string, baseUrl?: string): string {
  let s = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<!doctype[^>]*>/gi, '');
  const title = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(s)?.[1];
  // Prefer the main content when the page marks it.
  const main = /<(main|article)\b[^>]*>([\s\S]*)<\/\1\s*>/i.exec(s);
  if (main && main[2]!.length > 500) s = main[2]!;
  else s = /<body\b[^>]*>([\s\S]*)<\/body\s*>/i.exec(s)?.[1] ?? s;

  // Protect preformatted blocks.
  const pres: string[] = [];
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_, body: string) => {
    const lang = /class\s*=\s*["'][^"']*language-([\w+-]+)/i.exec(body)?.[1] ?? '';
    const code = decodeEntities(body.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/^\n+|\n+$/g, '');
    pres.push(`\n\n\`\`\`${lang}\n${code}\n\`\`\`\n\n`);
    return `\u0000PRE${pres.length - 1}\u0000`;
  });
  s = s.replace(DROP_BLOCKS, ' ');
  s = s.replace(/\s*\n\s*/g, ' ');

  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_, level: string, body: string) => {
    const text = inline(body, baseUrl).trim();
    return text ? `\n\n${'#'.repeat(Number(level))} ${text}\n\n` : '';
  });
  s = s.replace(/<li\b[^>]*>/gi, '\n- ').replace(/<\/li\s*>/gi, '');
  s = s.replace(/<\/(td|th)\s*>/gi, ' | ').replace(/<tr\b[^>]*>/gi, '\n| ');
  s = s.replace(/<blockquote\b[^>]*>/gi, '\n\n> ').replace(/<\/blockquote\s*>/gi, '\n\n');
  s = s.replace(/<hr\b[^>]*>/gi, '\n\n---\n\n');
  s = s.replace(/<\/?(p|div|section|article|main|header|ul|ol|table|thead|tbody|tfoot|tr|dl|dt|dd|figure|figcaption|details|summary|address|h[1-6])\b[^>]*>/gi, '\n\n');
  s = inline(s, baseUrl);
  s = s.replace(/\u0000PRE(\d+)\u0000/g, (_, i: string) => pres[Number(i)] ?? '');

  s = s
    .split('\n')
    .map((l) => (l.startsWith('```') || /^\s{2,}\S/.test(l) ? l.trimEnd() : l.trim()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const t = title ? decodeEntities(title.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim() : '';
  if (t && !s.startsWith(`# ${t}`)) s = `# ${t}\n\n${s}`;
  return s;
}

/** Plain text: Markdown conversion with link targets and emphasis markers removed. */
export function htmlToText(html: string): string {
  return htmlToMarkdown(html)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^#+\s+/gm, '');
}
