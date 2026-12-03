/**
 * Text helpers for chat platforms: splitting long answers without breaking code blocks, and rendering the Markdown
 * models write into what each platform accepts (Telegram HTML, Slack mrkdwn, Matrix HTML), with escaping, so a
 * model's (or a sender's) text can never inject markup the platform interprets.
 */

const FENCE = /^\s*```/;

/**
 * Split `text` into pieces of at most `limit` characters, on line boundaries where possible. A code block cut in
 * two is closed at the end of one piece and opened again (same language) at the start of the next.
 */
export function splitMessage(text: string, limit: number): string[] {
  if (limit < 40) throw new Error('limit too small');
  if (text.length <= limit) return [text];
  const pieces: string[] = [];
  let current = '';
  let fence: string | null = null; // the opening line of the code block we are in
  const closing = (): string => (fence !== null ? '\n```' : '');
  const push = (): void => {
    if (current.trim().length === 0) return;
    pieces.push(current + closing());
    current = fence !== null ? `${fence}\n` : '';
  };
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index] as string;
    const sep = current.length === 0 || current.endsWith('\n') ? '' : '\n';
    // A line that alone does not fit is cut hard.
    const room = (): number => limit - current.length - sep.length - closing().length;
    if (line.length + sep.length > limit - closing().length - (fence !== null ? fence.length + 1 : 0)) {
      while (line.length > 0) {
        if (room() <= 10) push();
        const take = Math.max(1, room() - (current.length === 0 ? 0 : 1));
        current += (current.length === 0 || current.endsWith('\n') ? '' : '\n') + line.slice(0, take);
        line = line.slice(take);
        if (line.length > 0) push();
      }
    } else {
      if (current.length + sep.length + line.length + closing().length > limit) push();
      current += (current.length === 0 || current.endsWith('\n') ? '' : '\n') + line;
    }
    if (FENCE.test(lines[index] as string)) fence = fence === null ? (lines[index] as string).trim() : null;
  }
  if (current.trim().length > 0) pieces.push(current);
  return pieces;
}

/** Escape text for an HTML text node (Telegram and Matrix HTML). */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Escape a value for a double-quoted HTML attribute. */
function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

/** Telegram MarkdownV2: every reserved character escaped (for text sent with `parse_mode: MarkdownV2`). */
export function escapeMarkdownV2(text: string): string {
  return text.replace(/([_*[\]()~`>#+\-=|{}.!\\])/g, '\\$1');
}

/** Slack: only `&`, `<` and `>` are special in text. */
export function escapeSlack(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const SAFE_URL = /^(https?:\/\/|mailto:)[^\s"'<>]+$/i;

interface Protected {
  text: string;
  restore(rendered: string): string;
}

/** Take code blocks and inline code out of the text before the inline rules run, and put them back after. */
function protectCode(text: string, block: (code: string, lang: string) => string, inline: (code: string) => string): Protected {
  const saved: string[] = [];
  const keep = (value: string): string => {
    saved.push(value);
    return `\u0000${saved.length - 1}\u0000`;
  };
  let out = text.replace(/```([A-Za-z0-9_+.-]*)[ \t]*\n?([\s\S]*?)```/g, (_m, lang: string, code: string) => keep(block(code.replace(/\n$/, ''), lang)));
  // An unclosed fence (a cut answer): the rest is code.
  out = out.replace(/```([A-Za-z0-9_+.-]*)[ \t]*\n?([\s\S]*)$/g, (_m, lang: string, code: string) => keep(block(code, lang)));
  out = out.replace(/`([^`\n]+)`/g, (_m, code: string) => keep(inline(code)));
  return {
    text: out,
    restore: (rendered) => rendered.replace(/\u0000(\d+)\u0000/g, (_m, index: string) => saved[Number(index)] ?? ''),
  };
}

/** Markdown (as models write it) to the HTML subset Telegram and Matrix accept. Everything else is escaped. */
export function markdownToHtml(text: string): string {
  const code = protectCode(
    text,
    (body, lang) => `<pre><code${lang ? ` class="language-${escapeAttr(lang)}"` : ''}>${escapeHtml(body)}</code></pre>`,
    (body) => `<code>${escapeHtml(body)}</code>`,
  );
  let out = escapeHtml(code.text);
  out = out.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (match, label: string, url: string) => {
    const raw = url.replace(/&amp;/g, '&');
    return SAFE_URL.test(raw) ? `<a href="${escapeAttr(raw)}">${label}</a>` : match;
  });
  out = out.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>');
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/__([^_\n]+)__/g, '<b>$1</b>');
  out = out.replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, '$1<i>$2</i>').replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, '$1<i>$2</i>');
  out = out.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
  out = out.replace(/^(\s*)[-*]\s+/gm, '$1• ');
  return code.restore(out);
}

/** Markdown to Slack mrkdwn. */
export function markdownToSlack(text: string): string {
  const code = protectCode(text, (body) => `\`\`\`${escapeSlack(body)}\`\`\``, (body) => `\`${escapeSlack(body)}\``);
  let out = escapeSlack(code.text);
  out = out.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (match, label: string, url: string) => {
    const raw = url.replace(/&amp;/g, '&');
    return SAFE_URL.test(raw) ? `<${raw}|${label}>` : match;
  });
  out = out.replace(/^#{1,6}\s+(.+)$/gm, '*$1*');
  out = out.replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, '$1_$2_');
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '*$1*').replace(/__([^_\n]+)__/g, '*$1*');
  out = out.replace(/~~([^~\n]+)~~/g, '~$1~');
  return code.restore(out);
}

/** Discord renders Markdown itself; only make sure nothing can ping a crowd (the API call also disables mentions). */
export function markdownToDiscord(text: string): string {
  return text.replace(/@(everyone|here)/g, '@​$1');
}

/** Plain text for platforms (and fallbacks) that show no markup: strip the common Markdown marks. */
export function markdownToPlain(text: string): string {
  return text
    .replace(/```[A-Za-z0-9_+.-]*\n?/g, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, '$1 ($2)');
}

/** A short one-line form for status lines (tool arguments, titles). */
export function oneLine(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
