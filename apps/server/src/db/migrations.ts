import type { Database } from './database.js';
import { JOB_NOT_HIDDEN, JOB_PARENT_ID } from './job-sql.js';

/** One schema step: SQL, or a function for what SQL alone cannot decide (it runs in the step's transaction). */
export type Migration = string | ((db: Database) => void);

/** The monitor's tables of migration 2. Its samples and rollups now live in `db/metrics.sqlite` (`src/monitor/metrics-db.ts`). */
export const LEGACY_METRIC_TABLES = ['metric_samples', 'metric_rollup_1m', 'metric_rollup_1h'] as const;

/**
 * Drop the main database's old metric tables, each one only if it holds no rows; returns the names dropped.
 *
 * Rows an older version stored there are carried over to `db/metrics.sqlite` in the background after the start
 * (`LegacyMetricsCarryOver`), so at the time the migrations run they may still be the only copy: a table with rows is
 * left alone here and dropped by the carry-over itself, with this same function, the moment it has emptied it. That
 * makes "empty" the one condition in both places, and a crash at any point leaves either rows to carry or nothing.
 */
export function dropEmptyLegacyMetricTables(db: Database): string[] {
  const dropped: string[] = [];
  for (const table of LEGACY_METRIC_TABLES) {
    if (db.all(`PRAGMA table_info(${table})`).length === 0) continue;
    if (db.get(`SELECT 1 AS x FROM ${table} LIMIT 1`) !== undefined) continue;
    db.exec(`DROP TABLE ${table}`);
    dropped.push(table);
  }
  return dropped;
}

/**
 * Versioned schema. Entry N-1 moves the database from version N-1 to N (`PRAGMA user_version`).
 * Never edit a released entry: append a new one.
 *
 * Times are epoch seconds (REAL). JSON columns hold JSON text.
 */
export const MIGRATIONS: readonly Migration[] = [
  // 1: core tables
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner','operator','viewer')),
    totp_secret TEXT,
    totp_enabled INTEGER NOT NULL DEFAULT 0,
    totp_last_step INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    last_login_at REAL
  );

  CREATE TABLE sessions (
    id_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf TEXT NOT NULL,
    created_at REAL NOT NULL,
    expires_at REAL NOT NULL,
    last_seen_at REAL NOT NULL,
    ip TEXT,
    user_agent TEXT
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE api_keys (
    id TEXT PRIMARY KEY,
    key_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    last_four TEXT NOT NULL,
    name TEXT NOT NULL,
    scopes TEXT NOT NULL,
    models TEXT NOT NULL DEFAULT '[]',
    rpm INTEGER NOT NULL DEFAULT 0,
    tpm INTEGER NOT NULL DEFAULT 0,
    max_concurrent INTEGER NOT NULL DEFAULT 0,
    monthly_token_quota INTEGER NOT NULL DEFAULT 0,
    daily_job_quota INTEGER NOT NULL DEFAULT 0,
    priority TEXT NOT NULL DEFAULT 'standard' CHECK (priority IN ('interactive','standard','batch')),
    ip_allow TEXT NOT NULL DEFAULT '[]',
    expires_at REAL,
    enabled INTEGER NOT NULL DEFAULT 1,
    legacy INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_at REAL NOT NULL,
    last_used_at REAL,
    note TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE requests (
    id TEXT PRIMARY KEY,
    time REAL NOT NULL,
    key_id TEXT,
    user_id TEXT,
    model TEXT,
    route TEXT NOT NULL,
    kind TEXT NOT NULL,
    class TEXT,
    status INTEGER NOT NULL,
    stream INTEGER NOT NULL DEFAULT 0,
    queue_wait_ms REAL NOT NULL DEFAULT 0,
    ttft_ms REAL,
    duration_ms REAL NOT NULL DEFAULT 0,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    tokens_per_s REAL,
    finish_reason TEXT,
    error TEXT,
    replica TEXT,
    batch_id TEXT,
    client_ip TEXT,
    request_body TEXT,
    response_body TEXT
  );
  CREATE INDEX requests_time ON requests(time);
  CREATE INDEX requests_key_time ON requests(key_id, time);

  CREATE TABLE usage_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    time REAL NOT NULL,
    key_id TEXT,
    kind TEXT NOT NULL,
    model TEXT,
    request_id TEXT,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    jobs INTEGER NOT NULL DEFAULT 0,
    units REAL NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX usage_time ON usage_events(time);
  CREATE INDEX usage_key_time ON usage_events(key_id, time);

  CREATE TABLE batches (
    id TEXT PRIMARY KEY,
    key_id TEXT,
    user_id TEXT,
    status TEXT NOT NULL,
    concurrency INTEGER NOT NULL,
    total INTEGER NOT NULL,
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at REAL NOT NULL,
    started_at REAL,
    finished_at REAL
  );
  CREATE INDEX batches_key ON batches(key_id, created_at);

  CREATE TABLE batch_items (
    batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    custom_id TEXT,
    status TEXT NOT NULL,
    body TEXT NOT NULL,
    status_code INTEGER,
    response TEXT,
    error_code TEXT,
    error_message TEXT,
    started_at REAL,
    finished_at REAL,
    PRIMARY KEY (batch_id, idx)
  );
  CREATE INDEX batch_items_status ON batch_items(batch_id, status);

  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    time REAL NOT NULL,
    actor TEXT NOT NULL,
    actor_label TEXT,
    action TEXT NOT NULL,
    target TEXT,
    ip TEXT,
    ok INTEGER NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX audit_time ON audit_log(time);
  CREATE INDEX audit_action ON audit_log(action, time);

  -- Small key/value state owned by the server (setup flag, sealed values). Not config.json.
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL
  );
  `,
  // 2: tables the pool, monitor and generators teams write to (created here so one migration chain owns the file)
  `
  -- Every load, unload and eviction with its cause and duration (ARCHITECTURE 8, rule 7).
  CREATE TABLE switches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    time REAL NOT NULL,
    model TEXT NOT NULL,
    replica TEXT,
    gpu INTEGER,
    action TEXT NOT NULL CHECK (action IN ('load','unload','evict')),
    cause TEXT NOT NULL,
    duration_ms REAL,
    ok INTEGER NOT NULL DEFAULT 1,
    detail TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX switches_time ON switches(time);

  -- Monitor: raw samples (24 h), 1-minute rollups (30 d), 1-hour rollups (1 y). The sampler lives in src/monitor.
  CREATE TABLE metric_samples (
    time REAL NOT NULL,
    metric TEXT NOT NULL,
    labels TEXT NOT NULL DEFAULT '',
    value REAL NOT NULL,
    PRIMARY KEY (metric, labels, time)
  ) WITHOUT ROWID;
  CREATE INDEX metric_samples_time ON metric_samples(time);

  CREATE TABLE metric_rollup_1m (
    time INTEGER NOT NULL,
    metric TEXT NOT NULL,
    labels TEXT NOT NULL DEFAULT '',
    count INTEGER NOT NULL,
    sum REAL NOT NULL,
    min REAL NOT NULL,
    max REAL NOT NULL,
    PRIMARY KEY (metric, labels, time)
  ) WITHOUT ROWID;
  CREATE INDEX metric_rollup_1m_time ON metric_rollup_1m(time);

  CREATE TABLE metric_rollup_1h (
    time INTEGER NOT NULL,
    metric TEXT NOT NULL,
    labels TEXT NOT NULL DEFAULT '',
    count INTEGER NOT NULL,
    sum REAL NOT NULL,
    min REAL NOT NULL,
    max REAL NOT NULL,
    PRIMARY KEY (metric, labels, time)
  ) WITHOUT ROWID;
  CREATE INDEX metric_rollup_1h_time ON metric_rollup_1h(time);

  -- Generic generator job (ARCHITECTURE 9). Ids are prefixed by kind (img_, a3d_, snd_, vid_, avt_, tts_).
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    model TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued','loading','running','succeeded','failed','cancelled')),
    class TEXT NOT NULL DEFAULT 'standard',
    key_id TEXT,
    user_id TEXT,
    progress REAL NOT NULL DEFAULT 0,
    message TEXT,
    params TEXT NOT NULL DEFAULT '{}',
    outputs TEXT NOT NULL DEFAULT '[]',
    error_code TEXT,
    error_message TEXT,
    replica TEXT,
    gpu INTEGER,
    created_at REAL NOT NULL,
    started_at REAL,
    finished_at REAL
  );
  CREATE INDEX jobs_state ON jobs(state, created_at);
  CREATE INDEX jobs_key ON jobs(key_id, created_at);
  CREATE INDEX jobs_kind ON jobs(kind, created_at);
  `,
  // 3: imported usage history (import-legacy-usage). `import_ref` identifies the source line, so an import can be
  //    repeated; `duration_s` holds the generation time of an imported row (live rows keep theirs in requests / jobs).
  `
  ALTER TABLE usage_events ADD COLUMN import_ref TEXT;
  ALTER TABLE usage_events ADD COLUMN duration_s REAL NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX usage_import_ref ON usage_events(import_ref) WHERE import_ref IS NOT NULL;
  `,
  // 4: per-user preferences (`/api/auth/preferences`): one opaque JSON object per user, e.g. the UI theme.
  `
  CREATE TABLE user_preferences (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    data TEXT NOT NULL DEFAULT '{}',
    updated_at REAL NOT NULL
  );
  `,
  // 5: the metric tables of migration 2 go away, now that the monitor has its own file. On a new database, and on
  //    one whose metrics were already carried over, that happens here; where rows are still waiting it happens when
  //    the carry-over finishes (see dropEmptyLegacyMetricTables), and this step only moves the version on.
  (db) => void dropEmptyLegacyMetricTables(db),
  // 6: account security. A user whose password was handed to them must choose their own (`must_change_password`;
  //    existing accounts start at 0: they were made before the rule, and their owners have used them). A verified
  //    recovery email (`email` holds only a verified address; one waiting for its code lives in `auth_codes`), the
  //    mail setup an owner postponed the "add a recovery email" step for (`email_prompt_skipped`), single-use codes
  //    sent by email (verification and recovery; only keyed hashes are stored) and two-factor backup codes (hashed).
  //    Written to be safe to run on a database that has some of it already (a restored older file run again).
  (db) => {
    const columns = new Set(db.all<{ name: string }>('PRAGMA table_info(users)').map((column) => column.name));
    const add = (name: string, definition: string): void => {
      if (!columns.has(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${definition}`);
    };
    add('must_change_password', 'INTEGER NOT NULL DEFAULT 0');
    add('email', 'TEXT');
    add('email_verified_at', 'REAL');
    add('email_prompt_skipped', 'TEXT');
    add('password_changed_at', 'REAL');
    db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users(email COLLATE NOCASE) WHERE email IS NOT NULL;

    CREATE TABLE IF NOT EXISTS auth_codes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL CHECK (purpose IN ('email_verify','recovery')),
      email TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at REAL NOT NULL,
      expires_at REAL NOT NULL,
      used_at REAL
    );
    CREATE INDEX IF NOT EXISTS auth_codes_user ON auth_codes(user_id, purpose, created_at);

    CREATE TABLE IF NOT EXISTS totp_backup_codes (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      created_at REAL NOT NULL,
      used_at REAL,
      PRIMARY KEY (user_id, code_hash)
    );
    `);
  },
  // 7: incognito requests (docs/INCOGNITO.md). Their row is accounting only (no bodies, no client address); the flag
  //    lets the Monitor say so and keeps them apart from ordinary records. Safe to run again on a database that has it
  //    (a restored file whose version was set back).
  (db) => {
    const columns = new Set(db.all<{ name: string }>('PRAGMA table_info(requests)').map((column) => column.name));
    if (!columns.has('incognito')) db.exec('ALTER TABLE requests ADD COLUMN incognito INTEGER NOT NULL DEFAULT 0');
  },
  // 8: the media library (docs/LIBRARY.md): collections a person groups their generations into, and free tags on a
  //    generation. Both point at `jobs` and go away with the job. `owner` is `user:<id>` or `key:<id>`. Written to be
  //    safe to run again (IF NOT EXISTS), so it can be renumbered when branches are merged.
  `
  CREATE TABLE IF NOT EXISTS media_collections (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT 'violet',
    icon TEXT NOT NULL DEFAULT 'folder',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS media_collections_owner_name ON media_collections(owner, name COLLATE NOCASE);

  CREATE TABLE IF NOT EXISTS media_collection_items (
    collection_id TEXT NOT NULL REFERENCES media_collections(id) ON DELETE CASCADE,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    added_at REAL NOT NULL,
    PRIMARY KEY (collection_id, job_id)
  );
  CREATE INDEX IF NOT EXISTS media_collection_items_job ON media_collection_items(job_id);

  CREATE TABLE IF NOT EXISTS media_tags (
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    tag TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (job_id, tag)
  );
  CREATE INDEX IF NOT EXISTS media_tags_tag ON media_tags(tag);
  `,
  // 9: web chat history per user (docs/CHAT-HISTORY.md, src/chat/history.ts). `data` is the web chat's conversation
  //    JSON; a deleted row keeps only its id and time (`deleted = 1`, `data` empty) for a while, so the user's other
  //    devices drop their copy too. `rev` goes up on every write (a rename keeps `updated_at`), so devices see it. Times
  //    are the client's epoch milliseconds. Written with IF NOT EXISTS so it is safe
  //    to run again.
  `
  CREATE TABLE IF NOT EXISTS chat_conversations (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    pinned INTEGER NOT NULL DEFAULT 0,
    messages INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    data TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0,
    rev INTEGER NOT NULL DEFAULT 1,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    stored_at REAL NOT NULL,
    PRIMARY KEY (user_id, id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS chat_conversations_user ON chat_conversations(user_id, updated_at);
  `,
  // 10: incoming webhooks (docs/WEBHOOKS.md, src/webhooks/). `token_hash` is the SHA-256 of the URL token, which is
  //     shown once and never stored; `signature_secret` is sealed with the master key. `action` and `ip_allow` are
  //     JSON. A delivery's `body_excerpt` is cut to 2,000 characters (empty for calls refused before authentication);
  //     `idempotency_key` is unique per webhook, so a repeated event is dropped. `owner` is `user:<id>` or `key:<id>`. Written with IF NOT EXISTS
  //     so it is safe to run again.
  `
  CREATE TABLE IF NOT EXISTS webhooks (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    key_id TEXT,
    user_id TEXT,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 0,
    token_hash TEXT NOT NULL UNIQUE,
    token_hint TEXT NOT NULL,
    signature_scheme TEXT,
    signature_header TEXT,
    signature_secret TEXT,
    ip_allow TEXT NOT NULL DEFAULT '[]',
    action TEXT NOT NULL,
    rate_per_min INTEGER NOT NULL DEFAULT 10,
    max_active INTEGER NOT NULL DEFAULT 2,
    delivery_count INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS webhooks_owner ON webhooks(owner);

  CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
    received_at REAL NOT NULL,
    finished_at REAL,
    status TEXT NOT NULL,
    http_status INTEGER NOT NULL,
    test INTEGER NOT NULL DEFAULT 0,
    session_id TEXT,
    project_id TEXT,
    fresh_project INTEGER NOT NULL DEFAULT 0,
    job_ids TEXT NOT NULL DEFAULT '[]',
    body_excerpt TEXT NOT NULL DEFAULT '',
    error TEXT,
    client_ip TEXT,
    idempotency_key TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS webhook_deliveries_idempotency ON webhook_deliveries(webhook_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS webhook_deliveries_webhook ON webhook_deliveries(webhook_id, received_at);
  CREATE INDEX IF NOT EXISTS webhook_deliveries_status ON webhook_deliveries(status);
  `,
  // 11: training datasets (docs/TRAINING.md, src/generators/training/). The rows live in a file
  //     (`outputs/train-data/<id>/data.jsonl`, `file`); this table holds what the studio lists. `columns`, `mapping` and
  //     `preview` are JSON; `job_id` is the import, inspection or synthesis that fills the dataset while it runs.
  //     `owner` is `user:<id>` or `key:<id>`. Written with IF NOT EXISTS so it is safe to run again.
  `
  CREATE TABLE IF NOT EXISTS training_datasets (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    format TEXT NOT NULL,
    source TEXT NOT NULL,
    origin TEXT,
    state TEXT NOT NULL,
    job_id TEXT,
    error TEXT,
    rows INTEGER NOT NULL DEFAULT 0,
    tokens_est INTEGER NOT NULL DEFAULT 0,
    columns TEXT NOT NULL DEFAULT '[]',
    mapping TEXT NOT NULL DEFAULT '{}',
    preview TEXT NOT NULL DEFAULT '[]',
    bytes INTEGER NOT NULL DEFAULT 0,
    file TEXT,
    progress REAL NOT NULL DEFAULT 0,
    meta TEXT NOT NULL DEFAULT '{}',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS training_datasets_owner ON training_datasets(owner, created_at);
  CREATE INDEX IF NOT EXISTS training_datasets_state ON training_datasets(state);
  `,
  // 12: accounts (docs/ACCOUNTS.md). What an owner decides per user: the highest queue class (`priority`; NULL = the
  //     role's default, interactive), the rank inside a class (`queue_rank`, 0 first; NULL = the role's default: 0 for
  //     an owner, 5 for everyone else), limits (0 = unlimited, as on keys), a model allow-list (JSON, empty = all) and
  //     the scopes the user may use (JSON, NULL = everything the role allows). `disabled_at` says when an account was
  //     disabled. `usage_events.user_id` is the account a usage event counts against (the user, or the person behind
  //     the key), so per-account quotas sum sessions and keys; rows written before this step are filled in from their
  //     key's maker. Existing accounts keep their behaviour: everything defaults to "as before, unlimited". Written to
  //     be safe to run again (column checks, IF NOT EXISTS), so it can be renumbered when branches are merged.
  (db) => {
    const columns = new Set(db.all<{ name: string }>('PRAGMA table_info(users)').map((column) => column.name));
    const add = (name: string, definition: string): void => {
      if (!columns.has(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${definition}`);
    };
    add('priority', "TEXT CHECK (priority IS NULL OR priority IN ('interactive','standard','batch'))");
    add('queue_rank', 'INTEGER');
    add('rpm', 'INTEGER NOT NULL DEFAULT 0');
    add('tpm', 'INTEGER NOT NULL DEFAULT 0');
    add('max_concurrent', 'INTEGER NOT NULL DEFAULT 0');
    add('monthly_token_quota', 'INTEGER NOT NULL DEFAULT 0');
    add('daily_job_quota', 'INTEGER NOT NULL DEFAULT 0');
    add('models', "TEXT NOT NULL DEFAULT '[]'");
    add('scopes', 'TEXT');
    add('disabled_at', 'REAL');
    const usage = new Set(db.all<{ name: string }>('PRAGMA table_info(usage_events)').map((column) => column.name));
    if (!usage.has('user_id')) {
      db.exec('ALTER TABLE usage_events ADD COLUMN user_id TEXT');
      // The person at the top of each key's `created_by` chain (keys made by keys made by a user count as theirs).
      db.exec(`
      WITH RECURSIVE chain(key_id, parent, depth) AS (
        SELECT id, created_by, 0 FROM api_keys
        UNION ALL
        SELECT chain.key_id, k.created_by, chain.depth + 1 FROM chain JOIN api_keys k ON chain.parent = 'key:' || k.id WHERE chain.depth < 16
      )
      UPDATE usage_events SET user_id = (
        SELECT substr(chain.parent, 6) FROM chain WHERE chain.key_id = usage_events.key_id AND chain.parent LIKE 'user:%' LIMIT 1
      ) WHERE key_id IS NOT NULL AND user_id IS NULL;
      `);
    }
    db.exec('CREATE INDEX IF NOT EXISTS usage_user_time ON usage_events(user_id, time)');
  },
  // 13: the Dataset Library of the Training studio (docs/TRAINING.md#dataset-library). Datasets get a modality
  //     (text / image), tags, a description, the account they belong to (`account`: the user behind the key or the
  //     session, so a person sees what their keys made), a version counter and a parent (split, mix). Image datasets
  //     keep one row per picture in `dataset_images` (the files are content-addressed under the dataset folder, so
  //     snapshots only copy these rows). Written to be safe to run again (column checks, IF NOT EXISTS), so it can be
  //     renumbered when branches are merged.
  (db) => {
    const columns = new Set(db.all<{ name: string }>('PRAGMA table_info(training_datasets)').map((column) => column.name));
    const add = (name: string, definition: string): void => {
      if (!columns.has(name)) db.exec(`ALTER TABLE training_datasets ADD COLUMN ${name} ${definition}`);
    };
    add('modality', "TEXT NOT NULL DEFAULT 'text'");
    add('tags', "TEXT NOT NULL DEFAULT '[]'");
    add('description', "TEXT NOT NULL DEFAULT ''");
    add('account', 'TEXT');
    add('version', 'INTEGER NOT NULL DEFAULT 1');
    add('parent_id', 'TEXT');
    db.exec(`
    CREATE INDEX IF NOT EXISTS training_datasets_account ON training_datasets(account, created_at);
    CREATE TABLE IF NOT EXISTS dataset_images (
      id TEXT NOT NULL,
      dataset_id TEXT NOT NULL,
      name TEXT NOT NULL,
      file TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      width INTEGER NOT NULL DEFAULT 0,
      height INTEGER NOT NULL DEFAULT 0,
      bytes INTEGER NOT NULL DEFAULT 0,
      phash TEXT,
      sharpness REAL,
      caption TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '[]',
      extra TEXT NOT NULL DEFAULT '{}',
      crop TEXT,
      bucket TEXT,
      face TEXT,
      subject TEXT,
      mask TEXT,
      control TEXT,
      split TEXT NOT NULL DEFAULT 'train',
      flags TEXT NOT NULL DEFAULT '[]',
      excluded INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL DEFAULT 0,
      created_at REAL NOT NULL,
      updated_at REAL NOT NULL,
      PRIMARY KEY (dataset_id, id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS dataset_images_order ON dataset_images(dataset_id, position);
    CREATE INDEX IF NOT EXISTS dataset_images_sha ON dataset_images(dataset_id, sha256);
    `);
  },
  // 14: the addresses each user signed in from (the sign-in lockout counts a known address on its own, and that must
  //     survive a restart: docs/SECURITY.md#throttling-of-sign-in). At most 8 per user, kept by `LoginThrottle`.
  //     Idempotent (IF NOT EXISTS), so it can be renumbered when branches are merged.
  `
  CREATE TABLE IF NOT EXISTS login_known_addresses (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    last_at REAL NOT NULL,
    PRIMARY KEY (user_id, subject)
  ) WITHOUT ROWID;
  `,
  // 15: job lookups by JSON fields without a table scan (OPT-11): helper jobs by parent (every part of a speech job
  //     asks for its cached child), the library lists without hidden helper jobs, and an account's jobs. The
  //     expressions come from db/job-sql.ts, the same text the queries use (SQLite matches expression indexes by
  //     their expression). Idempotent (IF NOT EXISTS), so it can be renumbered when branches are merged.
  `
  CREATE INDEX IF NOT EXISTS jobs_parent ON jobs(${JOB_PARENT_ID}, created_at) WHERE ${JOB_PARENT_ID} IS NOT NULL;
  CREATE INDEX IF NOT EXISTS jobs_visible ON jobs(kind, created_at) WHERE ${JOB_NOT_HIDDEN};
  CREATE INDEX IF NOT EXISTS jobs_user ON jobs(user_id, created_at);
  `,
  // 16: passkeys (WebAuthn, SEC-F04, docs/SECURITY.md#passkeys). One row per registered credential: its id
  //     (base64url), the COSE public key, the signature counter and the transports the browser reported. Only public
  //     material: a passkey's private key never leaves the authenticator. Idempotent (IF NOT EXISTS), so it can be
  //     renumbered when branches are merged.
  `
  CREATE TABLE IF NOT EXISTS passkeys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT NOT NULL DEFAULT '[]',
    device_type TEXT,
    backed_up INTEGER NOT NULL DEFAULT 0,
    rp_id TEXT NOT NULL,
    created_at REAL NOT NULL,
    last_used_at REAL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys(user_id);
  `,
];
