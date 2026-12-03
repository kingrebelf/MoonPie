/** Seed data for the mock agent host: projects, file contents and the phrase pools the scripted agents draw from. */
import type { ProjectMcpServer, ProjectOrigin, ProjectTemplateInfo, SandboxNetwork } from '@moonpie/shared';

export interface SeedProject {
  id: string;
  name: string;
  description: string;
  origin: ProjectOrigin;
  network: SandboxNetwork;
  /** Days since it was created / hours since it was last touched. */
  created_days: number;
  updated_hours: number;
  /** Path → content. `null` = a placeholder body is generated from the extension. */
  files: Record<string, string | null>;
  shared_with?: string[];
  mcp_servers?: ProjectMcpServer[];
  over_quota?: boolean;
  /** Hours since it was moved to the trash. */
  trashed_hours?: number;
}

/** The built-in templates of the real server (`apps/server/src/agents/templates.ts`). */
export const TEMPLATES: ProjectTemplateInfo[] = [
  { id: 'blank', name: 'Blank', description: 'An empty workspace with a MOONPIE.md for project instructions.', files: ['MOONPIE.md'] },
  { id: 'node-script', name: 'Node script', description: 'A Node.js script with a test, no dependencies. Run with `node index.mjs`, test with `node --test`.', files: ['MOONPIE.md', 'package.json', 'index.mjs', 'index.test.mjs', '.gitignore'] },
  { id: 'python-script', name: 'Python script', description: 'A Python 3 script with a unittest, standard library only. Run with `python3 main.py`.', files: ['MOONPIE.md', 'main.py', 'test_main.py', '.gitignore'] },
];

export const TEMPLATE_FILES: Record<string, Record<string, string>> = {
  blank: { 'MOONPIE.md': '# Project instructions\n\nNotes for the agents that work in this folder: what it is, how to run it, what to leave alone.\n' },
  'node-script': {
    'MOONPIE.md': '# Project instructions\n\nA small Node.js script. Run it with `node index.mjs`, test it with `node --test`. No dependencies.\n',
    'package.json': '{\n  "name": "node-script",\n  "version": "0.1.0",\n  "private": true,\n  "type": "module",\n  "scripts": { "start": "node index.mjs", "test": "node --test" }\n}\n',
    'index.mjs': "export function greet(name = 'world') {\n  return `Hello, ${name}!`;\n}\n\nif (import.meta.url === `file://${process.argv[1]}`) {\n  console.log(greet(process.argv[2]));\n}\n",
    'index.test.mjs': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { greet } from './index.mjs';\n\ntest('greets', () => {\n  assert.equal(greet('Moon'), 'Hello, Moon!');\n});\n",
    '.gitignore': 'node_modules/\n',
  },
  'python-script': {
    'MOONPIE.md': '# Project instructions\n\nA small Python 3 script, standard library only. Run it with `python3 main.py`, test it with `python3 -m unittest`.\n',
    'main.py': 'import sys\n\n\ndef greet(name: str = "world") -> str:\n    return f"Hello, {name}!"\n\n\nif __name__ == "__main__":\n    print(greet(*sys.argv[1:2]))\n',
    'test_main.py': 'import unittest\n\nfrom main import greet\n\n\nclass GreetTest(unittest.TestCase):\n    def test_greets(self) -> None:\n        self.assertEqual(greet("Moon"), "Hello, Moon!")\n\n\nif __name__ == "__main__":\n    unittest.main()\n',
    '.gitignore': '__pycache__/\n',
  },
};

const INVENTORY_SERVER = `import Fastify from 'fastify';
import { openDb } from './db';
import { itemRoutes } from './routes/items';
import { userRoutes } from './routes/users';

export async function buildServer(dbPath = process.env.DB_PATH ?? 'inventory.sqlite') {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });
  const db = openDb(dbPath);

  app.decorate('db', db);
  app.get('/health', async () => ({ ok: true, items: db.countItems() }));

  await app.register(itemRoutes, { prefix: '/items' });
  await app.register(userRoutes, { prefix: '/users' });

  app.addHook('onClose', async () => db.close());
  return app;
}

if (import.meta.url === \`file://\${process.argv[1]}\`) {
  const app = await buildServer();
  await app.listen({ host: '127.0.0.1', port: Number(process.env.PORT ?? 4100) });
}
`;

const INVENTORY_ITEMS = `import type { FastifyPluginAsync } from 'fastify';

interface ItemBody {
  sku: string;
  name: string;
  quantity: number;
  location?: string;
}

export const itemRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', async (req) => {
    const { q, limit = '50', offset = '0' } = req.query as Record<string, string>;
    return app.db.listItems({ q, limit: Math.min(Number(limit), 200), offset: Number(offset) });
  });

  app.get('/:sku', async (req, reply) => {
    const { sku } = req.params as { sku: string };
    const item = app.db.getItem(sku);
    if (!item) return reply.code(404).send({ error: { code: 'not_found', message: \`No item \${sku}\` } });
    return item;
  });

  app.post('/', async (req, reply) => {
    const body = req.body as ItemBody;
    if (!body.sku || body.quantity < 0) {
      return reply.code(400).send({ error: { code: 'invalid', message: 'sku is required and quantity must be >= 0' } });
    }
    return reply.code(201).send(app.db.upsertItem(body));
  });

  app.post('/:sku/adjust', async (req, reply) => {
    const { sku } = req.params as { sku: string };
    const { delta } = req.body as { delta: number };
    const item = app.db.adjust(sku, delta);
    if (!item) return reply.code(404).send({ error: { code: 'not_found', message: \`No item \${sku}\` } });
    return item;
  });
};
`;

const INVENTORY_DB = `import { DatabaseSync } from 'node:sqlite';

export interface Item {
  sku: string;
  name: string;
  quantity: number;
  location: string | null;
  updated_at: number;
}

export function openDb(path: string) {
  const db = new DatabaseSync(path);
  db.exec(\`
    CREATE TABLE IF NOT EXISTS items (
      sku TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 0,
      location TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS items_name ON items(name);
  \`);

  return {
    countItems: () => (db.prepare('SELECT count(*) AS n FROM items').get() as { n: number }).n,
    getItem: (sku: string) => db.prepare('SELECT * FROM items WHERE sku = ?').get(sku) as Item | undefined,
    listItems({ q, limit, offset }: { q?: string; limit: number; offset: number }) {
      const where = q ? 'WHERE name LIKE ? OR sku LIKE ?' : '';
      const args = q ? [\`%\${q}%\`, \`%\${q}%\`] : [];
      return db.prepare(\`SELECT * FROM items \${where} ORDER BY name LIMIT ? OFFSET ?\`).all(...args, limit, offset) as Item[];
    },
    upsertItem(i: Omit<Item, 'updated_at' | 'location'> & { location?: string }) {
      db.prepare(
        'INSERT INTO items (sku, name, quantity, location, updated_at) VALUES (?, ?, ?, ?, ?) ' +
          'ON CONFLICT(sku) DO UPDATE SET name = excluded.name, quantity = excluded.quantity, location = excluded.location, updated_at = excluded.updated_at',
      ).run(i.sku, i.name, i.quantity, i.location ?? null, Date.now());
      return this.getItem(i.sku)!;
    },
    adjust(sku: string, delta: number) {
      db.prepare('UPDATE items SET quantity = max(0, quantity + ?), updated_at = ? WHERE sku = ?').run(delta, Date.now(), sku);
      return this.getItem(sku);
    },
    close: () => db.close(),
  };
}
`;

const INVENTORY_TEST = `import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildServer } from '../src/server';

let app: Awaited<ReturnType<typeof buildServer>>;
beforeAll(async () => {
  app = await buildServer(':memory:');
});
afterAll(() => app.close());

test('creates and reads an item', async () => {
  const created = await app.inject({ method: 'POST', url: '/items', payload: { sku: 'BOLT-M6', name: 'M6 bolt', quantity: 400 } });
  expect(created.statusCode).toBe(201);
  const read = await app.inject({ method: 'GET', url: '/items/BOLT-M6' });
  expect(read.json().quantity).toBe(400);
});

test('adjust never goes below zero', async () => {
  const res = await app.inject({ method: 'POST', url: '/items/BOLT-M6/adjust', payload: { delta: -1000 } });
  expect(res.json().quantity).toBe(0);
});
`;

const INVENTORY_PKG = `{
  "name": "inventory-api",
  "version": "0.4.2",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "tsx watch src/server.ts",
    "build": "tsc -p tsconfig.json",
    "test": "vitest run",
    "lint": "eslint src test"
  },
  "dependencies": {
    "fastify": "^5.6.0"
  },
  "devDependencies": {
    "tsx": "^4.20.0",
    "typescript": "^5.9.0",
    "vitest": "^5.1.0"
  }
}
`;

const INVENTORY_README = `# Inventory API

A small stock-keeping service: items, quantities and locations over HTTP, stored in SQLite.

## Run

\`\`\`bash
npm install
npm run dev        # http://127.0.0.1:4100
npm test
\`\`\`

## Routes

| Method | Path | What it does |
|---|---|---|
| GET | \`/health\` | Liveness and item count |
| GET | \`/items?q=&limit=&offset=\` | Search items |
| GET | \`/items/:sku\` | One item |
| POST | \`/items\` | Create or replace an item |
| POST | \`/items/:sku/adjust\` | Add or remove stock (\`{ "delta": -3 }\`) |

## Open work

- [ ] Pagination metadata on \`/items\`
- [ ] Users and per-user audit trail
- [x] Quantity can no longer go negative
`;

const ETL_PIPELINE = `"""Read raw sensor CSV drops, clean them and write hourly Parquet partitions."""
from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from pathlib import Path

from .parse import Reading, parse_file

log = logging.getLogger("sensor_etl")


@dataclass
class Config:
    inbox: Path
    out_dir: Path
    max_gap_s: int = 120
    drop_outliers: bool = True

    @classmethod
    def load(cls, path: Path) -> "Config":
        raw = json.loads(path.read_text())
        return cls(Path(raw["inbox"]), Path(raw["out_dir"]), raw.get("max_gap_s", 120), raw.get("drop_outliers", True))


def clean(readings: list[Reading], cfg: Config) -> list[Reading]:
    readings.sort(key=lambda r: (r.sensor_id, r.ts))
    if not cfg.drop_outliers:
        return readings
    kept: list[Reading] = []
    for r in readings:
        if -40.0 <= r.temp_c <= 125.0 and 0.0 <= r.humidity <= 100.0:
            kept.append(r)
    log.info("kept %d of %d readings", len(kept), len(readings))
    return kept


def run(cfg: Config) -> int:
    total = 0
    for path in sorted(cfg.inbox.glob("*.csv")):
        rows = clean(parse_file(path), cfg)
        if not rows:
            continue
        write_partitions(rows, cfg.out_dir)
        path.rename(path.with_suffix(".done"))
        total += len(rows)
    return total


def write_partitions(rows: list[Reading], out_dir: Path) -> None:
    by_hour: dict[str, list[Reading]] = {}
    for r in rows:
        by_hour.setdefault(r.ts.strftime("%Y-%m-%d/%H"), []).append(r)
    for hour, chunk in by_hour.items():
        target = out_dir / hour
        target.mkdir(parents=True, exist_ok=True)
        (target / "readings.jsonl").write_text("\\n".join(json.dumps(r.as_dict()) for r in chunk))
`;

const ETL_PARSE = `from __future__ import annotations

import csv
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path


@dataclass(frozen=True)
class Reading:
    sensor_id: str
    ts: datetime
    temp_c: float
    humidity: float

    def as_dict(self) -> dict:
        d = asdict(self)
        d["ts"] = self.ts.isoformat()
        return d


def parse_row(row: dict[str, str]) -> Reading | None:
    try:
        return Reading(
            sensor_id=row["sensor"].strip(),
            ts=datetime.fromtimestamp(float(row["epoch"]), tz=timezone.utc),
            temp_c=float(row["temp"]),
            humidity=float(row["rh"]),
        )
    except (KeyError, ValueError):
        return None


def parse_file(path: Path) -> list[Reading]:
    with path.open(newline="") as fh:
        return [r for r in map(parse_row, csv.DictReader(fh)) if r is not None]
`;

const ETL_TEST = `from etl.parse import parse_row


def test_parse_row_ok():
    r = parse_row({"sensor": " s-01 ", "epoch": "1795300000", "temp": "21.5", "rh": "40"})
    assert r is not None and r.sensor_id == "s-01" and r.temp_c == 21.5


def test_parse_row_bad_number():
    assert parse_row({"sensor": "s-01", "epoch": "x", "temp": "21.5", "rh": "40"}) is None
`;

const ETL_CONFIG = `{
  "inbox": "/data/sensors/inbox",
  "out_dir": "/data/sensors/hourly",
  "max_gap_s": 120,
  "drop_outliers": true
}
`;

const ETL_README = `# sensor-etl

Turns the CSV files the greenhouse sensors drop every few minutes into clean hourly partitions.

\`\`\`bash
python -m venv .venv && . .venv/bin/activate
pip install -e .[dev]
python -m etl config.json
pytest -q
\`\`\`

> Outlier limits are deliberately wide (-40 to 125 °C); the probes report garbage when a cable is loose.

Next: write Parquet instead of JSON lines, and backfill October.
`;

const DOCS_INDEX = `# Moon-Pie handbook

Notes for people who run this server.

1. [Getting started](getting-started.md)
2. [Connecting a client](clients.md)
3. [The GPU pool](pool.md)

## Quick check

\`\`\`bash
curl -s https://api.example.com/health
curl -s https://api.example.com/v1/models -H "Authorization: Bearer $MOONPIE_API_KEY"
\`\`\`
`;

const TOOLS_TILEMAP = `export interface TileMap {
  width: number;
  height: number;
  tiles: Uint16Array;
}

/** Flood-fill from (x, y) and return the indices of every tile reachable through walkable tiles. */
export function reachable(map: TileMap, x: number, y: number, walkable: (tile: number) => boolean): Set<number> {
  const seen = new Set<number>();
  const stack = [y * map.width + x];
  while (stack.length > 0) {
    const i = stack.pop()!;
    if (seen.has(i) || !walkable(map.tiles[i] ?? 0)) continue;
    seen.add(i);
    const cx = i % map.width;
    if (cx > 0) stack.push(i - 1);
    if (cx < map.width - 1) stack.push(i + 1);
    if (i >= map.width) stack.push(i - map.width);
    if (i < map.width * (map.height - 1)) stack.push(i + map.width);
  }
  return seen;
}
`;

const LAB_EVAL = `"""Run a prompt set against the local server and score the answers."""
import json
import os
import sys
import urllib.request

BASE = os.environ.get("MOONPIE_BASE_URL", "http://127.0.0.1:7700/v1")
KEY = os.environ["MOONPIE_API_KEY"]


def ask(prompt: str, model: str = "qwen3.8-27b") -> str:
    body = json.dumps({"model": model, "messages": [{"role": "user", "content": prompt}], "temperature": 0}).encode()
    req = urllib.request.Request(f"{BASE}/chat/completions", body, {"Authorization": f"Bearer {KEY}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=300) as res:
        return json.load(res)["choices"][0]["message"]["content"]


def main(path: str) -> None:
    cases = [json.loads(line) for line in open(path)]
    passed = sum(case["expect"].lower() in ask(case["prompt"]).lower() for case in cases)
    print(f"{passed}/{len(cases)} passed")


if __name__ == "__main__":
    main(sys.argv[1])
`;

export const SEED_PROJECTS: SeedProject[] = [
  {
    id: 'prj_inventory', name: 'inventory-api', description: 'Stock-keeping HTTP service (Fastify + SQLite). Adding users and an audit trail.',
    origin: { type: 'git', url: 'https://git.example.com/workshop/inventory-api.git' }, network: 'egress', created_days: 41, updated_hours: 0.1,
    files: {
      'README.md': INVENTORY_README, 'package.json': INVENTORY_PKG, 'tsconfig.json': null, '.gitignore': null,
      'src/server.ts': INVENTORY_SERVER, 'src/db.ts': INVENTORY_DB, 'src/routes/items.ts': INVENTORY_ITEMS, 'src/routes/users.ts': null,
      'src/lib/audit.ts': null, 'src/lib/pagination.ts': null, 'test/items.test.ts': INVENTORY_TEST, 'test/users.test.ts': null,
      'docs/api.md': null, 'scripts/seed.ts': null,
    },
  },
  {
    id: 'prj_sensor_etl', name: 'sensor-etl', description: 'Cleans greenhouse sensor CSV drops into hourly partitions.',
    origin: { type: 'template', template: 'python-script' }, network: 'egress', created_days: 23, updated_hours: 0.4, shared_with: ['k7f3a9c2'],
    files: {
      'README.md': ETL_README, 'pyproject.toml': null, 'config.json': ETL_CONFIG, 'etl/__init__.py': null, 'etl/__main__.py': null,
      'etl/pipeline.py': ETL_PIPELINE, 'etl/parse.py': ETL_PARSE, 'tests/test_parse.py': ETL_TEST, 'tests/test_pipeline.py': null,
      'samples/2026-11-20.csv': null,
    },
  },
  {
    id: 'prj_handbook', name: 'handbook', description: 'Static documentation site for the people who run this server.',
    origin: { type: 'git', url: 'https://git.example.com/workshop/handbook.git' }, network: 'egress', created_days: 60, updated_hours: 27,
    files: {
      'index.md': DOCS_INDEX, 'getting-started.md': null, 'clients.md': null, 'pool.md': null, 'site.json': null, 'assets/style.css': null,
      'assets/logo.svg': null, 'build.sh': null,
    },
  },
  {
    id: 'prj_level_tools', name: 'level-tools', description: 'Command-line helpers for tile maps: validation, reachability, export.',
    origin: { type: 'git', url: 'https://git.example.com/games/level-tools.git' }, network: 'egress', created_days: 12, updated_hours: 5, mcp_servers: [{ name: 'tiled', transport: 'stdio', command: 'npx', args: ['-y', 'tiled-mcp'], env: { TILED_HOME: '***' }, enabled: true }, { name: 'docs', transport: 'http', url: 'https://mcp.example.com/docs', headers: { Authorization: '***' }, enabled: false }],
    files: {
      'README.md': null, 'package.json': null, 'tsconfig.json': null, 'src/cli.ts': null, 'src/tilemap.ts': TOOLS_TILEMAP, 'src/export.ts': null,
      'src/validate.ts': null, 'test/tilemap.test.ts': null, 'maps/depot.json': null, 'maps/tunnel-03.json': null,
    },
  },
  {
    id: 'prj_prompt_lab', name: 'prompt-lab', description: 'Small evaluation harness: prompt sets scored against the local models.',
    origin: { type: 'template', template: 'python-script' }, network: 'none', created_days: 8, updated_hours: 50, over_quota: true,
    files: { 'README.md': null, 'eval.py': LAB_EVAL, 'cases/arithmetic.jsonl': null, 'cases/extraction.jsonl': null, 'results/2026-11-21.json': null, 'requirements.txt': null, 'notes.md': null, 'compare.py': null },
  },
  {
    id: 'prj_scratch', name: 'scratch', description: 'Throwaway workspace for quick experiments.',
    origin: { type: 'empty' }, network: 'egress', created_days: 3, updated_hours: 70,
    files: { 'notes.md': null, 'try.py': null, 'data/sample.json': null, 'out/.keep': null, 'fizz.ts': null, 'todo.md': null, 'bench.sh': null, 'data/words.txt': null },
  },
  {
    id: 'prj_old_spike', name: 'old-spike', description: 'A finished experiment, waiting in the trash.',
    origin: { type: 'template', template: 'python-script' }, network: 'egress', created_days: 30, updated_hours: 200, trashed_hours: 40,
    files: { 'MOONPIE.md': null, 'main.py': null, 'test_main.py': null },
  },
];

export function languageOf(path: string): string {
  const ext = path.includes('.') ? path.slice(path.lastIndexOf('.') + 1).toLowerCase() : '';
  const map: Record<string, string> = {
    ts: 'ts', tsx: 'tsx', js: 'js', mjs: 'js', cjs: 'js', py: 'py', md: 'md', json: 'json', jsonl: 'json', toml: 'toml', sh: 'bash', css: 'css', svg: 'xml', csv: 'csv', txt: 'text',
  };
  return map[ext] ?? 'text';
}

/** A believable short body for files without seeded content. */
export function placeholderContent(path: string, project: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const base = name.replace(/\.[^.]+$/, '');
  switch (languageOf(path)) {
    case 'ts':
      return `// ${path}\nexport function ${base.replace(/[^a-zA-Z0-9]/g, '') || 'main'}(input: string): string {\n  // TODO: implement\n  return input.trim();\n}\n`;
    case 'py':
      return `"""${base} for ${project}."""\n\n\ndef main() -> None:\n    raise NotImplementedError("${base} is not written yet")\n\n\nif __name__ == "__main__":\n    main()\n`;
    case 'md':
      return `# ${base.replace(/[-_]/g, ' ')}\n\nNotes for **${project}**.\n\n- Nothing here yet.\n`;
    case 'json':
      if (name === 'package.json') return `{\n  "name": "${project}",\n  "version": "0.1.0",\n  "private": true,\n  "type": "module",\n  "scripts": { "build": "tsc -p tsconfig.json", "test": "vitest run" }\n}\n`;
      if (name === 'tsconfig.json') return `{\n  "compilerOptions": { "target": "ES2023", "module": "NodeNext", "strict": true, "outDir": "dist" },\n  "include": ["src", "test"]\n}\n`;
      return `{\n  "name": "${base}",\n  "project": "${project}",\n  "items": []\n}\n`;
    case 'toml':
      return `[project]\nname = "${project}"\nversion = "0.1.0"\nrequires-python = ">=3.11"\n\n[project.optional-dependencies]\ndev = ["pytest"]\n`;
    case 'bash':
      return `#!/usr/bin/env bash\nset -euo pipefail\n\necho "${base}: nothing to do yet"\n`;
    case 'css':
      return `:root {\n  --ink: #1b1d22;\n  --paper: #fbfaf7;\n}\n\nbody {\n  font: 16px/1.55 system-ui, sans-serif;\n  color: var(--ink);\n  background: var(--paper);\n}\n`;
    case 'csv':
      return 'sensor,epoch,temp,rh\ns-01,1795300000,21.5,40.2\ns-01,1795300060,21.6,40.1\ns-02,1795300004,19.8,55.0\n';
    case 'xml':
      return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="26" fill="#f4d58d"/><circle cx="24" cy="26" r="5" fill="#d9b765"/></svg>\n';
    default:
      return name.startsWith('.') ? 'node_modules/\ndist/\n.venv/\n*.sqlite\n' : `${base}\n`;
  }
}

export const THINKING_POOL: string[] = [
  'The route returns a bare array today, so any pagination metadata has to wrap it. That changes the response shape; I should check who calls it before touching the handler.',
  'Two tests cover this path. One of them builds the server with an in-memory database, so I can extend it rather than add a fixture.',
  'The helper already clamps the limit to 200. I only need the total count, which is one extra query with the same WHERE clause.',
  'Before editing I want to see how errors are shaped elsewhere in this project so the new branch matches.',
  'The failing assertion compares timestamps to the millisecond. That is the likely source of the flakiness; rounding in the test is wrong, the code should return what it stored.',
  'There are three places that would need the same change. A small shared function is justified here; I will put it next to the existing helpers.',
  'The simplest version that satisfies the request is a single function and one call site. I will not add configuration nobody asked for.',
  'I should run the tests first to learn what is already red, so I do not blame my own change for an old failure.',
];

export const TEXT_POOL: string[] = [
  'I read the handler and its test. The change is small: wrap the list in an object with `items`, `total`, `limit` and `offset`, and update the two callers.',
  'The tests pass now (`14 passed`). I also ran the type checker, which is clean.',
  'Next I will update the README table so the documented response matches what the route returns.',
  'One thing to flag: `adjust` silently clamps at zero. That is what the README promises, so I left it, but a caller cannot tell a clamp happened.',
  'I found the cause. The cache key ignored the `offset` parameter, so page two returned page one. The fix is a one-line change plus a regression test.',
  'Done with this step. Moving on to the next item on the list.',
  'The build is green. Summary of what changed:\n\n- `src/lib/pagination.ts`: new `paginate()` helper\n- `src/routes/items.ts`: uses it and returns `total`\n- `test/items.test.ts`: two new cases',
  'I could not verify the migration against real data, only the in-memory database. It should be run once on a copy before it goes live.',
];

export const TODO_SETS: string[][] = [
  ['Read the items route and its tests', 'Add a paginate() helper', 'Return total, limit and offset from GET /items', 'Update the tests', 'Update the README table'],
  ['Reproduce the failing test', 'Find the cause', 'Fix it with the smallest change', 'Add a regression test', 'Run the whole suite'],
  ['Sketch the users table', 'Add the users route', 'Record who changed each item', 'Write tests for the audit trail', 'Document the new routes'],
];

export const FLEET_PROMPTS: string[] = [
  'Add input validation to POST /items and tests for each rejected case',
  'Write the users route (list, create, disable) with tests',
  'Add an audit table and record every quantity change',
  'Return pagination metadata from GET /items',
  'Document every route in docs/api.md with curl examples',
  'Add a /metrics route with request counts and latencies',
  'Write scripts/seed.ts to load 500 sample items',
  'Make the server shut down cleanly on SIGTERM',
  'Add an ETag to GET /items/:sku and honour If-None-Match',
  'Replace console.log calls with the request logger',
  'Add a CSV export route for the whole inventory',
  'Reject unknown query parameters with a 400',
];
