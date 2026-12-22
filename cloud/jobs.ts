// Called after the DO's migrations and key provisioning. Never start a timer
// here. The caller schedules the next alarm, including on failure.
import { JOBS } from "../server/src/jobs/definitions";
import { ensureJobRows } from "../server/src/jobs/rows";
import { callAction, withCloudJobs } from "../server/src/jobs/runtime";
import { isDue, row, runOne, KEEP_RUNS_PER_JOB, type JobRow } from "../server/src/jobs/scheduler";
import { markJobsProcess } from "../server/src/core/telegram";

// At bundle time bun:sqlite resolves to ./sqlite. The original type is
// still useful for exercising the same scheduler with Bun in tests.
type BunDatabase = Parameters<typeof withCloudJobs>[0];
type Database = BunDatabase | import("./sqlite").Database;
const initialized = new WeakMap<Database, { key: string; ready: Promise<void> }>();
const running = new WeakSet<Database>();

// Keep explicit IDs on migration, so the latest row always determines the next
// ID. SQLite can omit both the sqlite_sequence write and the secondary index.
export function prepareRunLog(db: Database) {
  const row = db.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='job_runs'").get() as {
    sql: string;
  } | null;
  if (!row || !/\bAUTOINCREMENT\b/i.test(row.sql)) return;
  (db as BunDatabase).transaction(() => {
    db.exec("ALTER TABLE job_runs RENAME TO cloud_previous_runs");
    db.exec(row.sql.replace(/\bAUTOINCREMENT\b/i, ""));
    db.exec("INSERT INTO job_runs SELECT * FROM cloud_previous_runs ORDER BY id");
  })();
}
// A queue of IDs per job survives DO eviction. The queue is updated with
// the existing job start write, so a cold start no longer requires reading
// up to 33 * 500 rows. Older databases are indexed once, on the first tick
// after the job catalog and any imported history have been initialized.
const needsIndex = new WeakSet<Database>();
function indexHistory(db: Database) {
  (db as BunDatabase).transaction(() => {
    db.exec("ALTER TABLE jobs ADD COLUMN cloud_run_ids TEXT NOT NULL DEFAULT '[]'");
    const groups = new Map<string, number[]>();
    const rows = db.query("SELECT id, job_key FROM job_runs ORDER BY id").all() as {
      id: number;
      job_key: string;
    }[];
    for (const { id, job_key } of rows) {
      const ids = groups.get(job_key) ?? [];
      ids.push(id);
      groups.set(job_key, ids);
    }
    for (const [key, ids] of groups) {
      for (const id of ids.slice(0, -KEEP_RUNS_PER_JOB)) {
        db.query("DELETE FROM job_runs WHERE id = ? AND job_key = ?").run(id, key);
      }
      db.query("UPDATE jobs SET cloud_run_ids = ? WHERE key = ?").run(JSON.stringify(ids.slice(-KEEP_RUNS_PER_JOB)), key);
    }
  })();
  needsIndex.delete(db);
}

function startAndPrune(db: Database, key: string, started: number): number {
  return (db as BunDatabase).transaction(() => {
    const state = db.query("SELECT cloud_run_ids FROM jobs WHERE key = ?").get(key) as { cloud_run_ids: string };
    const ids: number[] = JSON.parse(state.cloud_run_ids);
    const { id } = db.query("INSERT INTO job_runs (job_key, started_at) VALUES (?, ?) RETURNING id").get(key, started) as { id: number };
    ids.push(id);
    if (ids.length > KEEP_RUNS_PER_JOB) {
      db.query("DELETE FROM job_runs WHERE id = ? AND job_key = ?").run(ids.shift()!, key);
    }
    db.query("UPDATE jobs SET run_requested = 0, last_started_at = ?, cloud_run_ids = ? WHERE key = ?").run(started, JSON.stringify(ids), key);
    return id;
  })();
}

export async function ensureCloudJobs(sqlite: Database, jobsApiKey: string): Promise<void> {
  if (!jobsApiKey) throw new Error("jobs: missing JOBS_API_KEY");
  const previous = initialized.get(sqlite);
  if (previous?.key === jobsApiKey) return previous.ready;
  if (previous && running.has(sqlite)) throw new Error("jobs: key changed during alarm");
  const ready = withCloudJobs(sqlite as BunDatabase, jobsApiKey, async () => {
    const me = await callAction<{ ok: boolean; isOwner: boolean; scopes: string[] }>("adminLogin");
    const need = ["orders:read", "orders:confirm_paid", "dashboard:read", "settings:write"];
    if (!me.ok || (!me.isOwner && !need.every((scope) => me.scopes.includes(scope)))) {
      throw new Error("jobs: invalid key or missing scopes");
    }
    const columns = sqlite.query("PRAGMA table_info(jobs)").all() as { name: string }[];
    const indexed = columns.some((c) => c.name === "cloud_run_ids");
    if (!indexed) {
      prepareRunLog(sqlite);
      needsIndex.add(sqlite);
    }
    // After migration only the newest row can be interrupted. The alarm
    // never starts a second job until the first one's completion is durable.
    const interrupted = "UPDATE job_runs SET status = 'error', summary = '进程中断', finished_at = ? WHERE status = 'running'";
    sqlite.query(indexed ? interrupted + " AND id = (SELECT max(id) FROM job_runs)" : interrupted).run(Date.now());
    ensureJobRows();
    markJobsProcess();
  });
  initialized.set(sqlite, { key: jobsApiKey, ready });
  try {
    await ready;
  } catch (error) {
    if (initialized.get(sqlite)?.ready === ready) initialized.delete(sqlite);
    throw error;
  }
}

export async function tickCloudJobs(sqlite: Database, jobsApiKey: string, maxJobs = 1) {
  const result = { total: JOBS.length, ran: 0, failed: 0, pending: false, busy: false };
  if (running.has(sqlite)) return { ...result, pending: true, busy: true };
  await ensureCloudJobs(sqlite, jobsApiKey);
  if (running.has(sqlite)) return { ...result, pending: true, busy: true };
  running.add(sqlite);
  try {
    return await withCloudJobs(sqlite as BunDatabase, jobsApiKey, async () => {
      const rows = sqlite
        .query("SELECT key, enabled, interval_sec, run_requested, last_started_at, consecutive_failures FROM jobs")
        .all() as JobRow[];
      if (needsIndex.has(sqlite)) indexHistory(sqlite);
      const byKey = new Map(rows.map((r) => [r.key, r]));
      const at = new Date();
      // Prioritize manual triggers, then the oldest start time so frequent
      // jobs cannot monopolize the budget when the alarm runs one at a time.
      const due = JOBS.flatMap((job) => {
        const r = byKey.get(job.key);
        return r && isDue(job, r, at) ? [{ job, r }] : [];
      }).sort(
        (a, b) => b.r.run_requested - a.r.run_requested || (a.r.last_started_at ?? 0) - (b.r.last_started_at ?? 0),
      );
      for (const { job, r } of due) {
        if (result.ran >= maxJobs) {
          result.pending = true;
          break;
        }
        // A foreground request can change the schedule during an await.
        const current = result.ran ? row(job.key) : r;
        if (!current || !isDue(job, current, at)) continue;
        if ((await runOne(job, current, (key, started) => startAndPrune(sqlite, key, started))) === "error")
          result.failed++;
        result.ran++;
      }
      return result;
    });
  } finally {
    running.delete(sqlite);
  }
}
