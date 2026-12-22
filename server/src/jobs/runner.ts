// Jobs process entry point: `bun dist/jobs.js`, run by systemd as its own
// service next to the web server. It ticks every 15 s, runs whatever is due,
// and records every run in the jobs / job_runs tables so the admin page can
// show status, toggle jobs, change intervals and trigger a run now.
//
// Safety:
// - one job at a time (no overlapping runs of anything);
// - a job that throws is recorded as "error"; after 3 consecutive errors an
//   alert is sent (once a day) but the job keeps its schedule;
// - JOBS_API_KEY must be set, otherwise every action call would be refused.
// first: stop before anything opens the database when the shop is not set up to start (core/start_guard.ts)
import "./start_check";
import { JOBS } from "./definitions";
import { isDue, row, runOne } from "./scheduler";
import { notify } from "./notify";
import { callAction, JOBS_API_KEY, jobTablesReady, now, sqlite } from "./runtime";
import { markJobsProcess } from "../core/telegram";
import { ensureJobRows } from "./rows";
import { backupWorkDir, sweepBackupLeftovers } from "./backup";

const TICK_MS = 15_000;

let busy = false;

async function tick(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const at = new Date();
    for (const job of JOBS) {
      const r = row(job.key);
      if (r && isDue(job, r, at)) await runOne(job, r);
    }
  } finally {
    busy = false;
  }
}

async function main(): Promise<void> {
  if (!JOBS_API_KEY) {
    console.error("[jobs] JOBS_API_KEY is not set; refusing to start (every action call would be denied).");
    process.exit(1);
  }
  while (!jobTablesReady()) {
    console.log("[jobs] waiting for the server to create the jobs tables (migration 0068)…");
    await Bun.sleep(10_000);
  }
  // A run left "running" by a crash is closed out as an error.
  sqlite.query("UPDATE job_runs SET status = 'error', summary = '进程中断', finished_at = ? WHERE status = 'running'").run(now());
  // and a backup it was making leaves an unencrypted copy of the database: out now, not at the next backup
  const swept = sweepBackupLeftovers(backupWorkDir(sqlite.filename));
  if (swept) console.log(`[jobs] removed ${swept} unfinished backup folder(s)`);
  ensureJobRows();
  // 2026-10-20: the jobs key is an ordinary admin key; a missing right made a
  try {
    const me = await callAction<{ ok: boolean; isOwner: boolean; scopes: string[] }>("adminLogin", {});
    const need = ["orders:read", "orders:confirm_paid", "dashboard:read", "settings:write"];
    const missing = !me.ok ? need : me.isOwner ? [] : need.filter((x) => !me.scopes.includes(x));
    if (missing.length > 0) {
      console.error(`[jobs] JOBS_API_KEY lacks scopes: ${missing.join(", ")}`);
      await notify("jobs-key-scopes", `定时任务用的密钥缺少权限：${missing.join("、")}。相关任务会一直失败，请在后台「系统 / 密钥」给这个密钥补上。`, 24 * 3600 * 1000);
    }
  } catch (e) {
    console.error("[jobs] scope check failed:", e);
  }
  // 地基 A: only this process reads Telegram (getUpdates), see core/telegram.ts
  markJobsProcess();
  console.log(`[jobs] started with ${JOBS.length} jobs; tick ${TICK_MS / 1000}s`);
  await tick();
  setInterval(() => {
    tick().catch((e) => console.error("[jobs] tick failed:", e));
  }, TICK_MS);
}

await main();
