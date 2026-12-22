// Shared by the original Bun runner and the Durable Object alarm handler.
import type { JobDef } from "./definitions";
import { weeklyDue } from "./schedule";
import { notify } from "./notify";
import { now, sqlite } from "./runtime";

export const KEEP_RUNS_PER_JOB = 500;

export type JobRow = {
  key: string;
  enabled: number;
  interval_sec: number;
  run_requested: number;
  last_started_at: number | null;
  consecutive_failures: number;
};

export function row(key: string): JobRow | null {
  return sqlite.query("SELECT key, enabled, interval_sec, run_requested, last_started_at, consecutive_failures FROM jobs WHERE key = ?").get(key) as JobRow | null;
}

export function isDue(job: JobDef, r: JobRow, at: Date): boolean {
  if (r.run_requested) return true;
  if (!r.enabled) return false;
  if (job.schedule.kind === "weekly") return weeklyDue(job.schedule, at, r.last_started_at);
  const every = Math.max(60, r.interval_sec || job.schedule.seconds) * 1000;
  return at.getTime() - (r.last_started_at ?? 0) >= every;
}

function pruneRuns(key: string): void {
  sqlite
    .query("DELETE FROM job_runs WHERE job_key = ? AND id NOT IN (SELECT id FROM job_runs WHERE job_key = ? ORDER BY id DESC LIMIT ?)")
    .run(key, key, KEEP_RUNS_PER_JOB);
}

function startLocalRun(key: string, started: number): number {
  sqlite.query("UPDATE jobs SET run_requested = 0, last_started_at = ? WHERE key = ?").run(started, key);
  return Number(
    (sqlite.query("INSERT INTO job_runs (job_key, started_at) VALUES (?, ?) RETURNING id").get(key, started) as { id: number }).id,
  );
}

// A DO persists the retained IDs while starting a run. The Bun runner
// continues to prune after completion using its original SQL.
export async function runOne(job: JobDef, r: JobRow, startAndPrune?: (key: string, started: number) => number): Promise<string> {
  const started = now();
  const runId = (startAndPrune ?? startLocalRun)(job.key, started);
  let status = "error";
  let summary = "";
  let detail: unknown = {};
  try {
    const res = await job.run();
    status = res.status;
    summary = res.summary;
    detail = res.detail ?? {};
  } catch (e) {
    summary = `运行出错：${e instanceof Error ? e.message : String(e)}`;
    console.error(`[jobs] ${job.key} failed:`, e);
  }
  const finished = now();
  const failures = status === "error" ? r.consecutive_failures + 1 : 0;
  sqlite.query("UPDATE job_runs SET finished_at = ?, status = ?, summary = ?, detail_json = ? WHERE id = ?").run(
    finished,
    status,
    summary.slice(0, 2000),
    JSON.stringify(detail).slice(0, 20000),
    runId,
  );
  sqlite
    .query("UPDATE jobs SET last_finished_at = ?, last_status = ?, last_summary = ?, consecutive_failures = ?, updated_at = ? WHERE key = ?")
    .run(finished, status, summary.slice(0, 500), failures, finished, job.key);
  if (!startAndPrune) pruneRuns(job.key);
  console.log(`[jobs] ${job.key} ${status} (${finished - started} ms): ${summary}`);
  if (failures >= 3) {
    await notify(`job-failing-${job.key}`, `定时任务「${job.title}」已连续失败 ${failures} 次，最近一次：${summary}`).catch(() => {});
  }
  return status;
}
