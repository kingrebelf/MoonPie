import { createReadStream, existsSync, statSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

/**
 * Serve a file of the built web UI, falling back to `index.html` (or `fallbackPage`: `studio.html` on the
 * `studio:<kind>` listeners) for client-side routes. Returns false when the
 * directory holds nothing to serve for this path (the caller then answers 404).
 */
export function serveStatic(res: ServerResponse, webDir: string, pathname: string, headOnly: boolean, fallbackPage = 'index.html'): boolean {
  const root = resolve(webDir);
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded.includes('\0')) return false;
  // Hidden files and folders (`.env`, `.git/`, `.htpasswd`) are never served, whatever ends up in the folder; only
  // `/.well-known/` is public by convention.
  if (decoded.split(/[\\/]/).some((segment) => segment.startsWith('.') && segment !== '.well-known' && segment !== '.' && segment !== '..')) return false;
  let file = resolve(join(root, normalize(decoded)));
  if (file !== root && !file.startsWith(root + sep)) return false;
  let fallback = false;
  if (!existsSync(file) || !statSync(file).isFile()) {
    // A missing asset (anything with an extension) is a real 404; a missing page is a client-side route.
    if (extname(decoded) !== '') return false;
    file = join(root, fallbackPage);
    fallback = true;
    if (!existsSync(file)) return false;
  }
  const stat = statSync(file);
  const isHtml = file.endsWith('.html');
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': isHtml || fallback ? 'no-cache' : decoded.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
  });
  if (headOnly) {
    res.end();
    return true;
  }
  createReadStream(file).on('error', () => res.destroy()).pipe(res);
  return true;
}
