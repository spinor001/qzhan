// The jobs table's rows, made at every start of the jobs process (runner.ts). Its own file so a test can run it on a
// copy of a database without starting the runner's loop (tests/hosted-unpaid-cancel.test.ts).
import { JOBS } from "./definitions";
import { now, sqlite } from "./runtime";
import { hostedJobsOn } from "../core/hosted";

// New job rows start DISABLED by default (JOBS_START_ENABLED=1 overrides).
// During cut-over the same job may still be running on Muse; each job is
// switched on here only after it has been switched off there, so nothing
// runs twice. A new weekly job is marked as already run this period, so a
// deploy on a Tuesday afternoon cannot create a duplicate settlement.
export function ensureJobRows(): void {
  const startEnabled = process.env.JOBS_START_ENABLED === "1" ? 1 : 0;
  const ins = sqlite.query(
    "INSERT OR IGNORE INTO jobs (key, title, enabled, interval_sec, schedule, last_started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const setTitle = sqlite.query("UPDATE jobs SET title = ?1, schedule = ?2 WHERE key = ?3 AND (title != ?1 OR schedule != ?2)");
  for (const j of JOBS) {
    const interval = j.schedule.kind === "interval" ? j.schedule.seconds : 0;
    const sched = JSON.stringify(j.schedule);
    // a job marked startEnabled:false (e.g. buying stock) always starts off, whatever JOBS_START_ENABLED says
    ins.run(j.key, j.title, j.startEnabled === true ? 1 : j.startEnabled === false ? 0 : startEnabled, interval, sched, j.schedule.kind === "weekly" ? now() : null, now());
    setTitle.run(j.title, sched, j.key);
  }
  // 2026-10-30: gpt-poll went from every 10 min to every minute; existing rows keep their stored interval, so
  // the old default is moved once (an interval the owner changed by hand is left alone)
  sqlite.query("UPDATE jobs SET interval_sec = 60 WHERE key = 'gpt-poll' AND interval_sec = 600").run();
  hostedJobsOn(sqlite, JOBS.filter((j) => j.hostedOn).map((j) => j.key));
}
