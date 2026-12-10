import type { D1Database } from '@cloudflare/workers-types';
import { seedIfEmpty } from './seed';

/**
 * Cache only completed initialization, per binding. Pending D1 work belongs
 * to the request that started it: sharing its Promise lets a disconnected
 * request poison later requests with an unresolvable cross-request Promise.
 * Concurrent cold requests initialize independently using idempotent SQL;
 * successful warm requests skip setup without retaining request-owned work.
 */
let initializedDatabases = new WeakSet<D1Database>();

export async function ensureDatabaseInitialized(db: D1Database): Promise<void> {
  if (initializedDatabases.has(db)) return;
  await initializeDatabase(db);
  await seedIfEmpty(db);
  initializedDatabases.add(db);
}

/** Test-only: drop the per-isolate memo so the next request re-runs setup.
 * vitest-pool-workers shares module state across tests while D1 storage is
 * reset per test — without this, later tests would see an uninitialized DB. */
export function resetDatabaseInitCache(): void {
  initializedDatabases = new WeakSet<D1Database>();
}

export async function initializeDatabase(db: D1Database): Promise<void> {
  try { await db.prepare('PRAGMA foreign_keys = ON').run(); } catch { /* pragma not available in all environments */ }

  // IF NOT EXISTS makes concurrent cold starts safe. Batch setup to avoid
  // paying a network round trip and a subrequest for every table/index.
  // Let real failures propagate so a later request can retry initialization.
  await db.batch(CREATE_TABLES.map(stmt => db.prepare(stmt)));
  // The Node SQLite adapter prepares eagerly, so tables must exist before
  // preparing their indexes (D1 itself prepares on execution).
  await db.batch(CREATE_INDEXES.map(stmt => db.prepare(stmt)));

  // Idempotent column additions for databases created before the columns were
  // part of the CREATE TABLE statements above (fresh DBs no-op-fail here).
  for (const stmt of ALTER_TABLES) {
    try {
      await db.prepare(stmt).run();
    } catch (err) {
      if (!(err instanceof Error) || !/duplicate column name/i.test(err.message)) throw err;
    }
  }
}

// sing-box 版本管理（docs/design/singbox-version-management.md §3.1）：
// templates.singbox_compat —— 模板声明的兼容范围（NULL = 任意版本）；
// nodes.singbox_version —— 节点心跳上报的运行版本（舰队可视化）。
const ALTER_TABLES = [
  'ALTER TABLE templates ADD COLUMN singbox_compat TEXT',
  'ALTER TABLE nodes ADD COLUMN singbox_version TEXT',
  // NOT NULL 在 ADD COLUMN 里必须带 DEFAULT（SQLite 限制）；存量行拿 ''，
  // 新 INSERT 始终显式写该列，行为与全新库一致。
  "ALTER TABLE subscriptions ADD COLUMN singbox_version TEXT NOT NULL DEFAULT ''",
  // 同上（NOT NULL 必须带 DEFAULT）：存量行补默认类型 singbox，行为不变。
  "ALTER TABLE subscriptions ADD COLUMN type TEXT NOT NULL DEFAULT 'singbox'",
  // 重装恢复功能（66c45c2）给 client_configs 加的列：远端旧表（9-21 前部署）
  // 没有 server_config/params，CREATE TABLE IF NOT EXISTS 不会补列 → 配置同步
  // INSERT/UPDATE 报 no such column → cloud 500 → core 重试后 CLOUD_UNREACHABLE。
  // NOT NULL 在 ADD COLUMN 里必须带 DEFAULT（SQLite 限制），行为与全新库一致。
  "ALTER TABLE client_configs ADD COLUMN server_config TEXT NOT NULL DEFAULT '{}'",
  "ALTER TABLE client_configs ADD COLUMN params TEXT NOT NULL DEFAULT '{}'",
  // Per-config custom route rules (JSON array of sing-box route rule objects),
  // spliced into the client template's {{ route_rules }} at delivery. 存量行
  // 补 '[]'（无自定义规则），行为与全新库一致。
  // 【2026-10-14 重构】route_rules 已迁移到 subscriptions 表（订阅级交付语义），
  // client_configs 的该列停止写入；存量库的死列不写 DROP（SQLite 限制 + 未上
  // 线无迁移场景），全新库的 CREATE TABLE 已不含此列。
  "ALTER TABLE subscriptions ADD COLUMN route_rules TEXT NOT NULL DEFAULT '[]'",
];

// Design note: overall template bindings are split by scope —
//   nodes.server_overall_id / docker_overall_id / server_params  (node-scoped: a node runs one server + one docker compose)
//   subscriptions.overall_template_id / overall_params           (subscription-scoped: each subscriber gets a client config)
// This asymmetry is intentional: server/docker configs are deployed per-node, while client configs are delivered per-subscription.
const CREATE_TABLES = [
  `CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    hostname TEXT,
    fingerprint TEXT,
    address TEXT,
    last_seen TEXT,
    status TEXT NOT NULL DEFAULT 'offline',
    server_overall_id TEXT DEFAULT NULL,
    docker_overall_id TEXT DEFAULT NULL,
    server_params TEXT DEFAULT '{}',
    singbox_version TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  // Unified templates table.
  // category: 'protocol' | 'overall-server' | 'overall-client' | 'overall-docker'
  // singbox_compat: declared sing-box compatibility range (NULL = any version).
  `CREATE TABLE IF NOT EXISTS templates (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    name TEXT NOT NULL,
    version TEXT NOT NULL DEFAULT '1.0.0',
    server_template TEXT,
    client_template TEXT,
    template_content TEXT,
    config TEXT,
    entry_script TEXT,
    params TEXT NOT NULL DEFAULT '[]',
    description TEXT,
    singbox_compat TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  // `tag` mirrors params.tag so tags/check is an index lookup.
  `CREATE TABLE IF NOT EXISTS protocol_instances (
    id TEXT PRIMARY KEY,
    protocol_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    params TEXT NOT NULL DEFAULT '{}',
    server_config TEXT DEFAULT NULL,
    client_config TEXT DEFAULT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    tag TEXT NOT NULL DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (protocol_id) REFERENCES templates(id),
    FOREIGN KEY (node_id) REFERENCES nodes(id)
  )`,
  // singbox_version: 订阅绑定的 sing-box 版本（必填，semver）——交付端用它强制
  // 校验 overall-client 模板与各 instance 协议模板的 compat（设计 §13.1/§13.2）。
  // 注：不要在 CREATE TABLE SQL 内写 `--` 注释，eager DDL 会把它带进
  // sqlite_master 破坏 schema-fingerprint 一致性。
  // type: 'singbox'（sing-box JSON 配置交付，默认）| 'url'（分享链接交付，
  // 一行一条 vless:// hysteria2:// 等 URI）。url 型不绑定 sing-box 版本与
  // overall 模板（singbox_version 存 ''、overall_template_id 存 NULL）。
  `CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL DEFAULT 'singbox',
    singbox_version TEXT NOT NULL,
    overall_template_id TEXT DEFAULT NULL,
    overall_params TEXT NOT NULL DEFAULT '{}',
    route_rules TEXT NOT NULL DEFAULT '[]',
    token TEXT NOT NULL UNIQUE,
    active TEXT NOT NULL DEFAULT '1',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (overall_template_id) REFERENCES templates(id)
  )`,
  // Client configs synced from panels; `tag` mirrors config.tag and is
  // unique-enforced by a partial index.
  `CREATE TABLE IF NOT EXISTS client_configs (
    fingerprint TEXT NOT NULL,
    name TEXT NOT NULL,
    config TEXT NOT NULL,
    server_config TEXT NOT NULL DEFAULT '{}',
    params TEXT NOT NULL DEFAULT '{}',
    protocol_type TEXT NOT NULL,
    content_hash TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    deployed INTEGER NOT NULL DEFAULT 0,
    port INTEGER,
    tag TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (fingerprint, name)
  )`,
  // Subscription delivery cache — served stale when D1 instance/template
  // reads fail mid-delivery.
  `CREATE TABLE IF NOT EXISTS sub_delivery_cache (
    path TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    config TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  // Auth tables
  `CREATE TABLE IF NOT EXISTS tokens (
    id TEXT PRIMARY KEY,
    subject TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL DEFAULT 'admin',
    expires_at TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    subscription_url TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    resource TEXT NOT NULL,
    resource_id TEXT,
    ip TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
];

const CREATE_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_templates_category ON templates(category)',
  'CREATE INDEX IF NOT EXISTS idx_protocol_instances_node_id ON protocol_instances(node_id)',
  'CREATE INDEX IF NOT EXISTS idx_protocol_instances_protocol_id ON protocol_instances(protocol_id)',
  'CREATE INDEX IF NOT EXISTS idx_protocol_instances_tag ON protocol_instances(tag)',
  'CREATE INDEX IF NOT EXISTS idx_subscriptions_path ON subscriptions(path)',
  'CREATE INDEX IF NOT EXISTS idx_subscriptions_token ON subscriptions(token)',
  'CREATE INDEX IF NOT EXISTS idx_tokens_subject ON tokens(subject)',
  'CREATE INDEX IF NOT EXISTS idx_tokens_hash ON tokens(token_hash)',
  'CREATE INDEX IF NOT EXISTS idx_tokens_type ON tokens(type)',
  'CREATE INDEX IF NOT EXISTS idx_users_token ON users(token)',
  'CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor)',
  'CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON audit_logs(resource)',
  'CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at)',
  // Partial unique index: a node is identified by its fingerprint; multiple
  // fingerprint-less rows are allowed.
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_fingerprint ON nodes(fingerprint) WHERE fingerprint IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS idx_client_configs_fingerprint ON client_configs(fingerprint)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_client_configs_tag ON client_configs(tag) WHERE tag != \'\'',
];
