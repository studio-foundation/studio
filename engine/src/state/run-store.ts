// Persistence layer for pipeline runs
// Three implementations: InMemoryRunStore (tests), SQLiteRunStore (local), PgRunStore (postgres)

import { createRequire } from 'node:module';
import type { PipelineRun } from '@studio-foundation/contracts';
import { reconcileOrphan } from './orphan.js';
import { openDatabase, type SyncDatabase } from './sqlite.js';

export interface RunStore {
  savePipelineRun(run: PipelineRun): void;
  getPipelineRun(id: string): PipelineRun | null;
  listPipelineRuns(options?: { limit?: number; status?: string }): PipelineRun[];
  getLatestRun(pipelineName?: string): PipelineRun | null;
  saveLogPath(runId: string, logPath: string): void;
  getLogPath(runId: string): string | null;
  close?(): void;
}

export interface AsyncRunStore {
  savePipelineRun(run: PipelineRun): Promise<void>;
  getPipelineRun(id: string): Promise<PipelineRun | null>;
  listPipelineRuns(options?: { limit?: number; status?: string }): Promise<PipelineRun[]>;
  getLatestRun(pipelineName?: string): Promise<PipelineRun | null>;
  saveLogPath(runId: string, logPath: string): Promise<void>;
  getLogPath(runId: string): Promise<string | null>;
  close?(): Promise<void>;
}

export type AnyRunStore = RunStore | AsyncRunStore;

// In-memory store for tests and simple usage
export class InMemoryRunStore implements RunStore {
  private runs: Map<string, PipelineRun> = new Map();
  private logPaths: Map<string, string> = new Map();

  savePipelineRun(run: PipelineRun): void {
    this.runs.set(run.id, structuredClone(run));
  }

  private reconcile(run: PipelineRun): PipelineRun {
    const fixed = reconcileOrphan(run);
    if (fixed !== run) this.savePipelineRun(fixed);
    return fixed;
  }

  getPipelineRun(id: string): PipelineRun | null {
    const run = this.runs.get(id);
    return run ? this.reconcile(structuredClone(run)) : null;
  }

  listPipelineRuns(options?: { limit?: number; status?: string }): PipelineRun[] {
    let runs = Array.from(this.runs.values()).map(r => this.reconcile(structuredClone(r)));

    if (options?.status) {
      runs = runs.filter(r => r.status === options.status);
    }

    // Sort by started_at descending
    runs.sort((a, b) => b.started_at.localeCompare(a.started_at));

    if (options?.limit) {
      runs = runs.slice(0, options.limit);
    }

    return runs;
  }

  getLatestRun(pipelineName?: string): PipelineRun | null {
    let runs = Array.from(this.runs.values());

    if (pipelineName) {
      runs = runs.filter(r => r.pipeline_name === pipelineName);
    }

    if (runs.length === 0) return null;

    runs.sort((a, b) => b.started_at.localeCompare(a.started_at));
    return this.reconcile(structuredClone(runs[0]));
  }

  saveLogPath(runId: string, logPath: string): void {
    this.logPaths.set(runId, logPath);
  }

  getLogPath(runId: string): string | null {
    return this.logPaths.get(runId) ?? null;
  }
}

// SQLite store for production persistence
// Uses node:sqlite (synchronous, no native build, no migrations)
// Stores the entire PipelineRun as JSON in a single column — simple, queryable by status
export class SQLiteRunStore implements RunStore {
  private db: SyncDatabase;

  constructor(dbPath: string) {
    this.db = openDatabase(dbPath);
    // First, so every later statement waits for another process's lock instead of throwing SQLITE_BUSY.
    this.db.exec('PRAGMA busy_timeout = 5000');
    try {
      this.db.exec('PRAGMA journal_mode = WAL');
    } catch {
      // Switching a new file to WAL ignores busy_timeout. Losing that race is harmless: the
      // mode is stored in the file, and an unusable file still throws in initSchema.
    }
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pipeline_runs (
        id TEXT PRIMARY KEY,
        pipeline_name TEXT NOT NULL,
        status TEXT NOT NULL,
        result TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        log_path TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_pipeline_runs_status
        ON pipeline_runs(status);
      CREATE INDEX IF NOT EXISTS idx_pipeline_runs_created
        ON pipeline_runs(created_at DESC);
    `);

    // Migration: add log_path column to existing databases
    try {
      this.db.exec('ALTER TABLE pipeline_runs ADD COLUMN log_path TEXT');
    } catch {
      // Column already exists — ignore
    }

    // Migration: add parent_run_id column to existing databases
    try {
      this.db.exec('ALTER TABLE pipeline_runs ADD COLUMN parent_run_id TEXT');
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_pipeline_runs_parent ON pipeline_runs(parent_run_id)');
    } catch {
      // Column already exists — ignore
    }
  }

  savePipelineRun(run: PipelineRun): void {
    this.db.prepare(`
      INSERT INTO pipeline_runs (id, pipeline_name, status, result, started_at, completed_at, parent_run_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        pipeline_name = excluded.pipeline_name,
        status        = excluded.status,
        result        = excluded.result,
        started_at    = excluded.started_at,
        completed_at  = excluded.completed_at,
        parent_run_id = excluded.parent_run_id
    `).run(
      run.id,
      run.pipeline_name,
      run.status,
      JSON.stringify(run),
      run.started_at,
      run.completed_at ?? null,
      run.parent_run_id ?? null,
    );
  }

  private reconcile(run: PipelineRun): PipelineRun {
    const fixed = reconcileOrphan(run);
    if (fixed !== run) this.savePipelineRun(fixed);
    return fixed;
  }

  getPipelineRun(id: string): PipelineRun | null {
    const row = this.db.prepare('SELECT result FROM pipeline_runs WHERE id = ?').get(id) as
      | { result: string }
      | undefined;

    if (!row) return null;
    return this.reconcile(JSON.parse(row.result) as PipelineRun);
  }

  listPipelineRuns(options?: { limit?: number; status?: string }): PipelineRun[] {
    let sql = 'SELECT result FROM pipeline_runs';
    const params: (string | number)[] = [];

    if (options?.status) {
      sql += ' WHERE status = ?';
      params.push(options.status);
    }

    sql += ' ORDER BY created_at DESC';

    if (options?.limit) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }

    const rows = this.db.prepare(sql).all(...params) as Array<{ result: string }>;
    let runs = rows.map(row => this.reconcile(JSON.parse(row.result) as PipelineRun));
    // Re-filter: a reconciled row's status may no longer match the requested one.
    if (options?.status) runs = runs.filter(r => r.status === options.status);
    return runs;
  }

  getLatestRun(pipelineName?: string): PipelineRun | null {
    let sql = 'SELECT result FROM pipeline_runs';
    const params: (string | number)[] = [];

    if (pipelineName) {
      sql += ' WHERE pipeline_name = ?';
      params.push(pipelineName);
    }

    sql += ' ORDER BY created_at DESC LIMIT 1';

    const row = this.db.prepare(sql).get(...params) as { result: string } | undefined;
    if (!row) return null;
    return this.reconcile(JSON.parse(row.result) as PipelineRun);
  }

  saveLogPath(runId: string, logPath: string): void {
    this.db.prepare('UPDATE pipeline_runs SET log_path = ? WHERE id = ?').run(logPath, runId);
  }

  getLogPath(runId: string): string | null {
    const row = this.db.prepare('SELECT log_path FROM pipeline_runs WHERE id = ?').get(runId) as
      | { log_path: string | null }
      | undefined;
    return row?.log_path ?? null;
  }

  /** Deletes the rows whose run id `match` accepts and returns those ids; with `dryRun`, only reports them. */
  purgePipelineRuns(match: (runId: string) => boolean, dryRun = false): string[] {
    const ids = (this.db.prepare('SELECT id FROM pipeline_runs').all() as Array<{ id: string }>)
      .map((row) => row.id)
      .filter(match);
    if (!dryRun) for (const id of ids) this.db.prepare('DELETE FROM pipeline_runs WHERE id = ?').run(id);
    return ids;
  }

  close(): void {
    this.db.close();
  }
}

// PostgreSQL store — async implementation using raw pg (no Prisma)
// Creates its own `studio_pipeline_runs` table on first use (like SQLiteRunStore does with initSchema).
// Stores the entire PipelineRun as JSON in `result` — same pattern as SQLiteRunStore.
// Uses table prefix `studio_` to avoid conflicts with the user app's own tables.
export class PgRunStore implements AsyncRunStore {
  private pool: import('pg').Pool;
  private schemaReady: Promise<void> | null = null;

  constructor(connectionString: string) {
    const _require = createRequire(import.meta.url);
    const { Pool } = _require('pg') as typeof import('pg');
    this.pool = new Pool({ connectionString });
  }

  private ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.initSchema();
    }
    return this.schemaReady;
  }

  private async initSchema(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS studio_pipeline_runs (
        id            TEXT PRIMARY KEY,
        pipeline_name TEXT NOT NULL,
        status        TEXT NOT NULL,
        result        TEXT NOT NULL,
        started_at    TEXT NOT NULL,
        completed_at  TEXT,
        log_path      TEXT,
        parent_run_id TEXT,
        created_at    TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_studio_pipeline_runs_status
        ON studio_pipeline_runs(status)
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_studio_pipeline_runs_created
        ON studio_pipeline_runs(created_at DESC)
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_studio_pipeline_runs_parent
        ON studio_pipeline_runs(parent_run_id)
    `);
  }

  async savePipelineRun(run: PipelineRun): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      `INSERT INTO studio_pipeline_runs
         (id, pipeline_name, status, result, started_at, completed_at, parent_run_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET
         pipeline_name = EXCLUDED.pipeline_name,
         status        = EXCLUDED.status,
         result        = EXCLUDED.result,
         started_at    = EXCLUDED.started_at,
         completed_at  = EXCLUDED.completed_at,
         parent_run_id = EXCLUDED.parent_run_id`,
      [
        run.id,
        run.pipeline_name,
        run.status,
        JSON.stringify(run),
        run.started_at,
        run.completed_at ?? null,
        run.parent_run_id ?? null,
      ]
    );
  }

  private async reconcile(run: PipelineRun): Promise<PipelineRun> {
    const fixed = reconcileOrphan(run);
    if (fixed !== run) await this.savePipelineRun(fixed);
    return fixed;
  }

  async getPipelineRun(id: string): Promise<PipelineRun | null> {
    await this.ensureSchema();
    const res = await this.pool.query<{ result: string }>(
      'SELECT result FROM studio_pipeline_runs WHERE id = $1',
      [id]
    );
    if (res.rows.length === 0) return null;
    return this.reconcile(JSON.parse(res.rows[0].result) as PipelineRun);
  }

  async listPipelineRuns(options?: { limit?: number; status?: string }): Promise<PipelineRun[]> {
    await this.ensureSchema();
    const params: unknown[] = [];
    let sql = 'SELECT result FROM studio_pipeline_runs';

    if (options?.status) {
      params.push(options.status);
      sql += ` WHERE status = $${params.length}`;
    }

    sql += ' ORDER BY created_at DESC';

    if (options?.limit) {
      params.push(options.limit);
      sql += ` LIMIT $${params.length}`;
    }

    const res = await this.pool.query<{ result: string }>(sql, params);
    let runs = await Promise.all(
      res.rows.map((r) => this.reconcile(JSON.parse(r.result) as PipelineRun))
    );
    // Re-filter: a reconciled row's status may no longer match the requested one.
    if (options?.status) runs = runs.filter((r) => r.status === options.status);
    return runs;
  }

  async getLatestRun(pipelineName?: string): Promise<PipelineRun | null> {
    await this.ensureSchema();
    const params: unknown[] = [];
    let sql = 'SELECT result FROM studio_pipeline_runs';

    if (pipelineName) {
      params.push(pipelineName);
      sql += ` WHERE pipeline_name = $${params.length}`;
    }

    sql += ' ORDER BY created_at DESC LIMIT 1';

    const res = await this.pool.query<{ result: string }>(sql, params);
    if (res.rows.length === 0) return null;
    return this.reconcile(JSON.parse(res.rows[0].result) as PipelineRun);
  }

  async saveLogPath(runId: string, logPath: string): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      'UPDATE studio_pipeline_runs SET log_path = $1 WHERE id = $2',
      [logPath, runId]
    );
  }

  async getLogPath(runId: string): Promise<string | null> {
    await this.ensureSchema();
    const res = await this.pool.query<{ log_path: string | null }>(
      'SELECT log_path FROM studio_pipeline_runs WHERE id = $1',
      [runId]
    );
    return res.rows[0]?.log_path ?? null;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /** Test-only: wipe table contents. Never call in production. */
  async dangerouslyTruncateForTests(): Promise<void> {
    await this.ensureSchema();
    await this.pool.query('TRUNCATE TABLE studio_pipeline_runs');
  }
}
