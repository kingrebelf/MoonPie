/**
 * Finds hard-coded colours in source files, for the "no hard-coded colours" tests of @moonpie/ui and the web app.
 *
 * A colour belongs in a token (`--mp-*`), so that every palette, light and dark, reaches it. What is NOT a finding:
 *   - the fallback of a `var(--token, <literal>)` (the token wins wherever a theme is loaded);
 *   - the fallback argument of a helper that reads a token: `cssVar(el, '--mp-x', '<literal>')`;
 *   - `#000` / `#fff` in a `mask` declaration (a mask is alpha, not a colour);
 *   - neutral shade and shine: `rgba(0, 0, 0, a)` and `rgba(255, 255, 255, a)` (also written `rgb(0 0 0 / a)` or
 *     `oklch(0 0 0 / a)`, `oklch(1 0 0 / a)`): shadows, inset highlights, glass over pictures; an opaque black or
 *     white is a finding;
 *   - a line that says why, in a comment containing `colour-ok:`;
 *   - comments.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export interface ColourFinding {
  file: string;
  line: number;
  literal: string;
  text: string;
}

const LITERAL = /(?<![\w&-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(\s*[\d.]+[^)]*\)/g;
const VAR_FALLBACK = /var\(\s*--[\w-]+\s*,\s*(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch)\([^()]*\)|[^(),]+)\s*\)/g;
const TOKEN_READ_FALLBACK = /(['"`])--[\w-]+\1\s*,\s*(['"`])[^'"`]*\2/g;
const NEUTRAL_ALPHA = /^(?:rgba\(\s*(?:0\s*,\s*0\s*,\s*0|255\s*,\s*255\s*,\s*255)\s*,\s*[\d.]+\s*\)|rgb\(\s*(?:0 0 0|255 255 255)\s*\/\s*[\d.]+%?\s*\)|oklch\(\s*[01](?:\.0+)?%? 0 0\s*\/\s*[\d.]+%?\s*\))$/;

export function listFiles(root: string, extensions: readonly string[]): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (extensions.some((e) => name.endsWith(e))) out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

/** Blank out block comments, keeping line numbers. Lines holding `colour-ok:` are blanked whole. */
function prepare(source: string): string[] {
  const marked = source.split('\n').map((line) => (line.includes('colour-ok:') ? '' : line));
  const noBlocks = marked.join('\n').replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '));
  return noBlocks.split('\n').map((line) => line.replace(/(^|\s)\/\/.*$/, '$1'));
}

export function scanSource(source: string, file: string): ColourFinding[] {
  const findings: ColourFinding[] = [];
  prepare(source).forEach((raw, index) => {
    let line = raw;
    for (let pass = 0; pass < 3; pass++) line = line.replace(VAR_FALLBACK, 'var(--x)');
    line = line.replace(TOKEN_READ_FALLBACK, "'--x'");
    const isMask = /\bmask(?:-image|-border)?\s*:|[Mm]askImage|WebkitMask/.test(line);
    for (const match of line.matchAll(LITERAL)) {
      const literal = match[0];
      if (NEUTRAL_ALPHA.test(literal)) continue;
      if (isMask && /^#(?:000|fff|000000|ffffff)$/i.test(literal)) continue;
      findings.push({ file, line: index + 1, literal, text: raw.trim().slice(0, 160) });
    }
  });
  return findings;
}

/** Scan every file under `root` except those whose path (relative, `/`-separated) starts with an allowed prefix. */
export function scanTree(root: string, extensions: readonly string[], allow: Readonly<Record<string, string>>): ColourFinding[] {
  const prefixes = Object.keys(allow);
  const findings: ColourFinding[] = [];
  for (const full of listFiles(root, extensions)) {
    const rel = relative(root, full).split('\\').join('/');
    if (prefixes.some((p) => rel === p || (p.endsWith('/') && rel.startsWith(p)))) continue;
    findings.push(...scanSource(readFileSync(full, 'utf8'), rel));
  }
  return findings;
}

export const formatFindings = (findings: readonly ColourFinding[]): string =>
  findings.map((f) => `${f.file}:${f.line}  ${f.literal}\n    ${f.text}`).join('\n');
