#!/usr/bin/env node
// Checks every relative link and image in the repository's Markdown files.
//
//   node docs/check-links.mjs           human-readable report; exit 1 if a link is broken
//   node docs/check-links.mjs --json    the same as JSON: { files, links, broken: [{ file, line, target, reason }] }
//
// What is checked: `[text](path)`, `![alt](path)`, `[ref]: path` definitions and `<img src>` / `<a href>` in
// every *.md file the repository holds (tracked, or new and not ignored by .gitignore; without git: every *.md
// outside node_modules, dist, release and out). A relative target must exist;
// a `#anchor` must match a heading of the target file (GitHub slug rules) or an explicit `id` / `name`
// attribute. Links inside code fences and inline code are ignored. External links (http, https, mailto, ...) are
// not fetched.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'release', 'out', '.git']);

function markdownFiles(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      markdownFiles(full, found);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      found.push(full);
    }
  }
  return found;
}

/** Lines of a Markdown file with fenced code blanked out, so line numbers stay right. */
function proseLines(text) {
  const lines = text.split('\n');
  let fence = null;
  return lines.map((line) => {
    const match = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (match && match[1][0] === fence[0] && match[1].length >= fence.length && line.trim() === match[1]) fence = null;
      return '';
    }
    if (match) {
      fence = match[1];
      return '';
    }
    return line;
  });
}

const stripInlineCode = (line) => line.replace(/(`+)(.+?)\1/g, (whole) => ' '.repeat(whole.length));

/** GitHub's heading slug: lower case, drop everything but letters, digits, `-`, `_` and spaces, spaces to `-`. */
function slug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-');
}

/** Heading text as GitHub renders it: no emphasis marks, links reduced to their text, code kept without ticks. */
function headingText(raw) {
  return raw
    .replace(/\s+#+\s*$/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/`/g, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(^|[^\w*])\*([^*]+)\*/g, '$1$2');
}

const anchorCache = new Map();
function anchorsOf(file) {
  if (anchorCache.has(file)) return anchorCache.get(file);
  const anchors = new Set();
  const seen = new Map();
  const text = readFileSync(file, 'utf8');
  const lines = proseLines(text);
  lines.forEach((line, index) => {
    let title = null;
    const atx = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line);
    if (atx) title = atx[1];
    else if (line.trim() && index + 1 < lines.length && /^\s{0,3}(=+|-+)\s*$/.test(lines[index + 1]) && !/^\s*([-*+]|\d+\.)\s/.test(line) && !line.includes('|')) title = line;
    if (title !== null) {
      const base = slug(headingText(title));
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      anchors.add(count === 0 ? base : `${base}-${count}`);
    }
    for (const match of line.matchAll(/<[a-zA-Z][^>]*\s(?:id|name)\s*=\s*["']([^"']+)["']/g)) anchors.add(match[1]);
  });
  anchorCache.set(file, anchors);
  return anchors;
}

function linksOf(file) {
  const found = [];
  const lines = proseLines(readFileSync(file, 'utf8')).map(stripInlineCode);
  lines.forEach((line, index) => {
    const add = (target) => found.push({ line: index + 1, target: target.trim() });
    // [text](target "title") and ![alt](target); the target may be wrapped in <>.
    for (const match of line.matchAll(/!?\[(?:[^\]\\]|\\.)*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g)) {
      add(match[1].replace(/^<|>$/g, ''));
    }
    // [ref]: target
    const definition = /^\s{0,3}\[[^\]]+\]:\s+(<[^>]*>|\S+)/.exec(line);
    if (definition) add(definition[1].replace(/^<|>$/g, ''));
    for (const match of line.matchAll(/<(?:img|a|source|video)\b[^>]*?\s(?:src|href)\s*=\s*["']([^"']+)["']/gi)) add(match[1]);
  });
  return found;
}

const isExternal = (target) => /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || target.startsWith('//');

function check(file, link) {
  const { target } = link;
  if (!target || isExternal(target)) return null;
  const hash = target.indexOf('#');
  const rawPath = hash >= 0 ? target.slice(0, hash) : target;
  const anchor = hash >= 0 ? target.slice(hash + 1) : '';
  let pathPart;
  try {
    pathPart = decodeURIComponent(rawPath.split('?')[0]);
  } catch {
    return 'the path is not valid percent-encoding';
  }
  let destination = file;
  if (pathPart) {
    destination = pathPart.startsWith('/') ? join(repo, pathPart) : resolve(dirname(file), pathPart);
    if (!destination.startsWith(repo + sep) && destination !== repo) return 'points outside the repository';
    if (!existsSync(destination)) return 'no such file or directory';
    if (ignoredByGit(destination)) return 'the target is ignored by .gitignore, so it is not in a clone of the repository';
  }
  if (!anchor) return null;
  if (statSync(destination).isDirectory()) {
    const readme = ['README.md', 'readme.md'].map((name) => join(destination, name)).find(existsSync);
    if (!readme) return 'an anchor on a directory without a README.md';
    destination = readme;
  }
  if (!destination.toLowerCase().endsWith('.md')) return null;
  let wanted;
  try {
    wanted = decodeURIComponent(anchor);
  } catch {
    wanted = anchor;
  }
  // GitHub matches anchors case-insensitively against its lower-case slugs; line anchors (#L10) are for code.
  if (anchorsOf(destination).has(wanted) || anchorsOf(destination).has(wanted.toLowerCase())) return null;
  return `no heading for #${anchor} in ${relative(repo, destination)}`;
}

/** True when git would not ship this path (it is listed in .gitignore). False outside a git checkout. */
function ignoredByGit(path) {
  try {
    execFileSync('git', ['-C', repo, 'check-ignore', '-q', '--', relative(repo, path)], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** The Markdown files git knows (tracked, or untracked and not ignored): private folders listed in .gitignore are left out. */
function gitMarkdownFiles() {
  try {
    const out = execFileSync('git', ['-C', repo, 'ls-files', '-co', '--exclude-standard', '-z', '--', '*.md', '*.MD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split('\0').filter(Boolean).map((name) => join(repo, name)).filter((file) => existsSync(file) && !file.split(sep).some((part) => SKIP_DIRS.has(part)));
  } catch {
    return null;
  }
}

const files = (gitMarkdownFiles() ?? markdownFiles(repo)).sort();
const broken = [];
let total = 0;
for (const file of files) {
  for (const link of linksOf(file)) {
    if (isExternal(link.target)) continue;
    total += 1;
    const reason = check(file, link);
    if (reason) broken.push({ file: relative(repo, file), line: link.line, target: link.target, reason });
  }
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ files: files.length, links: total, broken }, null, 2));
} else {
  for (const entry of broken) console.log(`${entry.file}:${entry.line}  ${entry.target}  ->  ${entry.reason}`);
  console.log(`${files.length} Markdown files, ${total} relative links, ${broken.length} broken`);
}
process.exit(broken.length ? 1 : 0);
