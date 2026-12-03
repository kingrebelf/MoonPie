/**
 * A stand-in for the Hugging Face API and its file CDN, for the model library's tests and the web E2E run.
 *
 *   GET /api/models?search=&author=&sort=&limit=     the list (with `gguf` metadata, as `expand[]=gguf` gives it)
 *   GET /api/models/{owner}/{name}?blobs=true         one repository with every file's size
 *   GET /{owner}/{name}/raw/{rev}/README.md           the model card
 *   GET /{owner}/{name}/resolve/{rev}/{path}          302 to the CDN host (`cdn.<hub host>`), like the real hub
 *   GET /cdn/{owner}/{name}/{path}                    the file, with Range / ETag
 *   GET /api/organizations/{name}/avatar               `{ avatarUrl }` of an organisation in `avatars` (404 otherwise)
 *   GET /api/users/{name}/avatar                       the same for a user
 *   GET /avatars/{name}                                the picture, on the avatar host (`avatars.<hub host>`)
 *
 * A repository is `{ id, sha?, files: { path: Buffer }, gguf?, cardData?, gated?, readme?, downloads?, likes?, tags?,
 * pipeline_tag? }`. A gated repository's files answer 401 unless the request carries `Authorization: Bearer <token>`.
 * Plain JavaScript so the E2E harness (node, no TypeScript) can run it too.
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

export async function startFakeHub(options) {
  const repos = new Map(options.repos.map((repo) => [repo.id, { sha: createHash('sha1').update(repo.id).digest('hex'), downloads: 1000, likes: 10, tags: ['gguf'], ...repo }]));
  const state = { requests: [], ranges: [], authorized: [] };
  const host = options.host ?? 'hub.test';
  let port = options.port ?? 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    state.requests.push({ path: url.pathname, search: url.search, host: req.headers.host, auth: req.headers.authorization ?? null, range: req.headers.range ?? null });
    const send = (status, body, headers = {}) => {
      const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
      res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain' : Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json', ...headers });
      res.end(data);
    };
    const list = (repo) => ({
      _id: repo.sha.slice(0, 24), id: repo.id, author: repo.id.split('/')[0], gated: repo.gated ?? false, lastModified: '2026-11-01T00:00:00.000Z', likes: repo.likes,
      trendingScore: 1, downloads: repo.downloads, pipeline_tag: repo.pipeline_tag, tags: repo.tags, gguf: repo.gguf,
    });
    if (url.pathname === '/api/models') {
      const q = (url.searchParams.get('search') ?? '').toLowerCase();
      const author = url.searchParams.get('author');
      const limit = Number(url.searchParams.get('limit') ?? 30);
      const found = [...repos.values()].filter((r) => r.id.toLowerCase().includes(q) && (!author || r.id.startsWith(`${author}/`))).slice(0, limit);
      return send(200, found.map(list));
    }
    const api = /^\/api\/models\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (api) {
      const repo = repos.get(`${decodeURIComponent(api[1])}/${decodeURIComponent(api[2])}`);
      if (!repo) return send(404, { error: 'Repository not found' });
      return send(200, {
        ...list(repo), sha: repo.sha, private: false, disabled: false, cardData: repo.cardData ?? {},
        siblings: Object.entries(repo.files).map(([path, data]) => ({ rfilename: path, size: data.length, ...(path.endsWith('.gguf') ? { lfs: { sha256: createHash('sha256').update(data).digest('hex'), size: data.length } } : {}) })),
      });
    }
    const raw = /^\/([^/]+)\/([^/]+)\/raw\/[^/]+\/README\.md$/.exec(url.pathname);
    if (raw) {
      const repo = repos.get(`${raw[1]}/${raw[2]}`);
      return repo?.readme ? send(200, repo.readme) : send(404, 'not found');
    }
    const resolve = /^\/([^/]+)\/([^/]+)\/resolve\/[^/]+\/(.+)$/.exec(url.pathname);
    if (resolve) {
      const repo = repos.get(`${resolve[1]}/${resolve[2]}`);
      const path = decodeURIComponent(resolve[3]);
      if (!repo || !repo.files[path]) return send(404, 'Entry not found');
      if (repo.gated) {
        if (req.headers.authorization !== `Bearer ${options.token}`) return send(401, { error: 'Access to this repository is restricted' });
        state.authorized.push(path);
      }
      return send(302, '', { location: `http://cdn.${host}:${port}/cdn/${repo.id}/${resolve[3]}` });
    }
    const avatar = /^\/api\/(organizations|users)\/([^/]+)\/avatar$/.exec(url.pathname);
    if (avatar) {
      const entry = (options.avatars ?? {})[decodeURIComponent(avatar[2])];
      const kind = avatar[1] === 'users' ? 'user' : 'org';
      if (!entry || (entry.kind ?? 'org') !== kind) return send(404, { error: 'not found' });
      return send(200, { avatarUrl: entry.url ?? `http://avatars.${host}:${port}/avatars/${encodeURIComponent(avatar[2])}` });
    }
    const picture = /^\/avatars\/([^/]+)$/.exec(url.pathname);
    if (picture) {
      const entry = (options.avatars ?? {})[decodeURIComponent(picture[1])];
      if (!entry?.data) return send(404, 'not found');
      res.writeHead(200, { 'content-type': entry.type ?? 'image/png', 'content-length': String(entry.data.length) });
      return res.end(entry.data);
    }
    const cdn = /^\/cdn\/([^/]+)\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (cdn) {
      const repo = repos.get(`${cdn[1]}/${cdn[2]}`);
      const data = repo?.files[decodeURIComponent(cdn[3])];
      if (!data) return send(404, 'not found');
      const etag = `"${createHash('sha1').update(data).digest('hex')}"`;
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      if (range && (!req.headers['if-range'] || req.headers['if-range'] === etag)) {
        const start = Number(range[1]);
        const end = Math.min(data.length - 1, range[2] ? Number(range[2]) : data.length - 1);
        if (start >= data.length) return send(416, '', { 'content-range': `bytes */${data.length}` });
        state.ranges.push({ path: cdn[3], start, end });
        res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-length': String(end - start + 1), 'content-range': `bytes ${start}-${end}/${data.length}`, etag, 'accept-ranges': 'bytes' });
        return res.end(data.subarray(start, end + 1));
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(data.length), etag, 'accept-ranges': 'bytes' });
      return res.end(data);
    }
    send(404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  port = server.address().port;
  return {
    port,
    host,
    url: `http://${host}:${port}`,
    state,
    repos,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
