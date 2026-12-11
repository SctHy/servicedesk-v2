import { PGlite } from '@electric-sql/pglite'
import pg from 'pg'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import type { Change, Job } from '../changes/types.js'

export type Auth = { role?: 'approver' | 'admin'; tenant_id: string; actor_id: string; department_id: string }
export type Ticket = Pick<Auth, 'tenant_id' | 'actor_id'> & { id: string; session?: 'normal' | 'wrong_account'; session_updated_at?: string | null; scenario: string }
export type Run = Pick<Ticket, 'tenant_id' | 'actor_id'> & {
  id: string; ticket_id: string; client_request_id: string; status: 'running' | 'completed' | 'failed'
  lease_until: string | null; resume_from?: string | null; request_fingerprint: string; created_at: string
}
export type Evidence = { id: string; ticket_id: string; source: string; observed_at: string; data: Record<string, unknown> }
export type Event = {
  run_id: string; seq: number
  data: { [key: string]: unknown } & (
    | { type: 'started' | 'question' | 'model' | 'evidence' | 'draft' | 'final' | 'error' }
    | { type: 'tool_progress'; source: string; status: 'running' | 'done' | 'failed' }
    | { type: 'reply_progress'; status: 'thinking' | 'writing' }
    | { type: 'reply_preview'; text: string }
  )
}
export type Chunk = { id: string; tenant_id: string; department_id: string; visibility: 'tenant' | 'department'; app: string; code: string; body: string }
export type Tables = {
  changes: Change; jobs: Job; demo_grants: { resource_key: string; role: string }
  change_audit: { id: string; change_id: string; actor_id: string; action: string; note: string; created_at: string }
  tickets: Ticket; runs: Run; run_events: Event; evidence: Evidence; kb_chunks: Chunk
  mask_bindings: { tenant_id: string; ticket_id: string; ref: string; cipher: string }
}
type WithDefaults<Row, Keys extends keyof Row> = Omit<Row, Keys> & Partial<Pick<Row, Keys>>
type Inserts = Omit<Tables, 'runs' | 'changes' | 'jobs'> & {
  runs: WithDefaults<Run, 'status' | 'lease_until'>
  changes: WithDefaults<Change, 'expires_at' | 'revoked_at'>
  jobs: WithDefaults<Job, 'kind' | 'run_at'>
}
type Query = (sql: string, params: unknown[]) => Promise<unknown[]>

const MIGRATIONS = [
  '001_init', '002_m3_changes', '003_m4_expiry', '004_m5_indexes',
  '005_observability', '006_tenant_relations', '007_multi_instance_runs', '008_watermarks',
  '009_run_checkpoints', '010_run_resume_source', '011_extension_version', '012_extension_scenarios',
]
const migrationCache = new Map<string, string>()
async function loadMigration(file: string) {
  let sql = migrationCache.get(file)
  if (!sql) migrationCache.set(file, (sql = await readFile(new URL(`./migrations/${file}.sql`, import.meta.url), 'utf8')))
  return sql
}
let combinedSql: Promise<string> | undefined
const allMigrations = () => (combinedSql ??= Promise.all(MIGRATIONS.map(loadMigration)).then(
  (parts) => `CREATE TABLE schema_migrations(version int PRIMARY KEY);INSERT INTO schema_migrations SELECT generate_series(1,${MIGRATIONS.length});\n` + parts.join('\n'),
))
const RESET_ALL = 'DELETE FROM run_checkpoints;DELETE FROM resource_watermarks;DELETE FROM change_audit;DELETE FROM jobs;DELETE FROM changes;DELETE FROM mask_bindings;DELETE FROM evidence;DELETE FROM run_events;UPDATE runs SET resume_from=NULL WHERE resume_from IS NOT NULL;DELETE FROM runs;DELETE FROM tickets;DELETE FROM kb_chunks;DELETE FROM demo_grants'

const esc = pg.escapeIdentifier
const whereSql = (keys: string[], off = 0) => keys.map((k, i) => `${esc(k)} IS NOT DISTINCT FROM $${off + i + 1}`).join(' AND ')
function normalizeRows<T>(rows: unknown[]): T[] {
  for (const r of rows as Record<string, unknown>[]) for (const k in r) if (r[k] instanceof Date) r[k] = (r[k] as Date).toISOString()
  return rows as T[]
}

export class Store {
  constructor(private read: Query, readonly exec: (sql: string) => Promise<void>, readonly tx: <T>(fn: (db: Store) => Promise<T>) => Promise<T>, private lockPrefix = '') {}
  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> { return normalizeRows<T>(await this.read(sql, params)) }
  locked<T>(key: string, work: (db: Store) => Promise<T>) {
    return this.tx(async (db) => {
      await db.query('SELECT pg_advisory_xact_lock($1)', [createHash('sha256').update(this.lockPrefix + key).digest().readBigInt64BE().toString()])
      return work(db)
    })
  }
  async removeGrant(key: string, role: string) { await this.query('DELETE FROM demo_grants WHERE resource_key=$1 AND role=$2', [key, role]) }
  rows<K extends keyof Tables>(table: K, filter: Partial<Tables[K]>) {
    const keys = Object.keys(filter)
    return this.query<Tables[K]>(`SELECT * FROM ${esc(table)}${keys.length ? ' WHERE ' + whereSql(keys) : ''}`, Object.values(filter))
  }
  async add<K extends keyof Tables>(table: K, row: Inserts[K]) {
    const entries = Object.entries(row)
    await this.query(
      `INSERT INTO ${esc(table)} (${entries.map(([k]) => esc(k)).join(',')}) VALUES (${entries.map((_, i) => '$' + (i + 1)).join(',')})`,
      entries.map(([k, v]) => (k === 'evidence_ids' ? JSON.stringify(v) : v)),
    )
  }
  async update<K extends keyof Tables>(table: K, filter: Partial<Tables[K]>, patch: Partial<Tables[K]>) {
    const pKeys = Object.keys(patch), fKeys = Object.keys(filter)
    return (await this.query(
      `UPDATE ${esc(table)} SET ${pKeys.map((k, i) => `${esc(k)}=$${i + 1}`).join(',')} WHERE ${whereSql(fKeys, pKeys.length)} RETURNING 1`,
      [...Object.values(patch), ...Object.values(filter)],
    )).length
  }
  async migrate() {
    await this.locked('migration', async (db) => {
      await db.exec('CREATE TABLE IF NOT EXISTS schema_migrations(version int PRIMARY KEY)')
      for (const [i, file] of MIGRATIONS.entries()) {
        if ((await db.query('SELECT 1 FROM schema_migrations WHERE version=$1', [i + 1])).length) continue
        await db.exec(await loadMigration(file))
        await db.query('INSERT INTO schema_migrations VALUES ($1)', [i + 1])
      }
    })
  }
}

const scoped = (query: Query, exec: Store['exec'], lockPrefix = ''): Store => { const db: Store = new Store(query, exec, (fn) => fn(db), lockPrefix); return db }

export class PgStore extends Store {
  constructor(readonly pool: pg.Pool) {
    super(
      async (s, p) => (await pool.query(s, p)).rows,
      async (s) => { await pool.query(s) },
      async (fn) => {
        const c = await pool.connect()
        try {
          await c.query('BEGIN')
          const out = await fn(scoped(async (s, p) => (await c.query(s, p)).rows, async (s) => { await c.query(s) }))
          await c.query('COMMIT')
          return out
        } catch (err) { await c.query('ROLLBACK'); throw err } finally { c.release() }
      },
    )
  }
  async listenEvents(receive: (payload: string) => void) {
    const c = await this.pool.connect()
    const forward = (m: pg.Notification) => { if (m.channel === 'desk_events' && m.payload) receive(m.payload) }
    c.on('notification', forward)
    try { await c.query('LISTEN desk_events') } catch (e) { c.release(true); throw e }
    return async () => { c.off('notification', forward); try { await c.query('UNLISTEN desk_events') } finally { c.release(true) } }
  }
  close() { return this.pool.end() }
}

let sharedEngine: PGlite | undefined, activeSchema = '', schemaCounter = 0
const freeSchemas: string[] = []
const getEngine = () => (sharedEngine ??= new PGlite())
const switchSchema = (engine: PGlite, schema: string) => {
  if (activeSchema !== schema) { activeSchema = schema; void engine.exec(`SET search_path TO "${schema}"`).catch(() => { activeSchema = '' }) }
}

export class MemoryStore extends Store {
  private readonly schema: string
  private readonly ready: Promise<void>
  private readonly state: { dirty: boolean }
  private closed = false

  constructor() {
    const engine = getEngine(), reused = freeSchemas.pop(), schema = reused ?? `m_${++schemaCounter}`, state = { dirty: false }
    const ready = reused ? Promise.resolve() : (async () => { activeSchema = schema; await engine.exec(`CREATE SCHEMA "${schema}"; SET search_path TO "${schema}"; ${await allMigrations()}`) })()
    super(
      async (s, p) => { await ready; switchSchema(engine, schema); return (await engine.query(s, p)).rows },
      async (s) => { await ready; state.dirty = true; switchSchema(engine, schema); await engine.exec(s) },
      async (fn) => {
        await ready; switchSchema(engine, schema)
        return engine.transaction((t) => fn(scoped(async (s, p) => (await t.query(s, p)).rows, async (s) => { state.dirty = true; await t.exec(s) }, schema + ':')))
      },
      schema + ':',
    )
    this.schema = schema; this.ready = ready; this.state = state
  }
  async close() {
    if (this.closed) return
    this.closed = true
    const engine = getEngine()
    try {
      await this.ready
      if (this.state.dirty) { activeSchema = ''; await engine.exec(`DROP SCHEMA IF EXISTS "${this.schema}" CASCADE`) }
      else { switchSchema(engine, this.schema); await engine.exec(RESET_ALL); freeSchemas.push(this.schema) }
    } catch { activeSchema = '' }
  }
  [Symbol.asyncDispose]() { return this.close() }
}
