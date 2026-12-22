import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { OWNER_KEY, startServer } from "../../tests/helpers";

// Compile the Worker branch separately to keep the Bun runner's default
// import-time database connection out of the test process.
test("cloud alarms register the job catalog, enforce scopes and serialize manual runs", async () => {
  const s = await startServer();
  try {
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, "../../../cloud/jobs.ts")],
      target: "bun",
      define: { QZHAN_CLOUD: "true" },
      outdir: s.dir,
    });
    if (!build.success) throw new AggregateError(build.logs);
    const { tickCloudJobs, ensureCloudJobs } = await import(build.outputs[0].path);
    const create = async (name: string, scopes: string[]) =>
      (await s.call("adminCreateKey", { apiKey: OWNER_KEY, name, scopes })).plainKey;
    const reader = await create("reader", ["orders:read"]);
    await expect(ensureCloudJobs(s.db, reader)).rejects.toThrow("missing scopes");
    const key = await create("jobs", ["orders:read", "orders:confirm_paid", "dashboard:read", "settings:write"]);
    await ensureCloudJobs(s.db, key);
    expect(s.db.query("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 33 });
    s.db.exec("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<500) INSERT INTO job_runs(job_key,started_at,status) SELECT 'foundation-ticks',i,'noop' FROM n");
    s.db.exec("UPDATE jobs SET enabled=0, run_requested=CASE WHEN key IN ('pending-orders-cleanup','foundation-ticks') THEN 1 ELSE 0 END");
    const [first, overlap] = await Promise.all([tickCloudJobs(s.db, key), tickCloudJobs(s.db, key)]);
    expect(first).toMatchObject({ ran: 1, failed: 0, pending: true });
    expect(overlap).toMatchObject({ ran: 0, busy: true });
    expect(await tickCloudJobs(s.db, key)).toMatchObject({ ran: 1, failed: 0, pending: false });
    expect(await tickCloudJobs(s.db, key)).toMatchObject({ ran: 0, pending: false });
    expect(s.db.query("SELECT count(DISTINCT job_key) AS n FROM job_runs WHERE finished_at IS NOT NULL").get()).toEqual({ n: 2 });
    s.db.exec("UPDATE jobs SET run_requested=1 WHERE key='foundation-ticks'");
    expect(await tickCloudJobs(s.db, key)).toMatchObject({ ran: 1, failed: 0 });
    expect(s.db.query("SELECT count(*) AS n, min(started_at) AS oldest FROM job_runs WHERE job_key='foundation-ticks'").get()).toEqual({ n: 500, oldest: 3 });
    // Simulate an eviction after a run was interrupted, with a new
    // connection to the same database and no scheduler memory.
    s.db.exec("UPDATE job_runs SET status='running', finished_at=NULL WHERE id=(SELECT max(id) FROM job_runs)");
    s.db.exec("UPDATE jobs SET run_requested=1 WHERE key='foundation-ticks'");
    const cold = new Database(s.db.filename);
    try {
      const statements: string[] = [];
      const query = cold.query.bind(cold);
      cold.query = ((sql: string) => { statements.push(sql); return query(sql); }) as typeof cold.query;
      expect(await tickCloudJobs(cold, key)).toMatchObject({ ran: 1, failed: 0 });
      expect(statements.some(sql => /SELECT id, job_key FROM job_runs/i.test(sql))).toBe(false);
      expect(cold.query("SELECT count(*) AS n, min(started_at) AS oldest FROM job_runs WHERE job_key='foundation-ticks'").get()).toEqual({ n: 500, oldest: 4 });
      expect(cold.query("SELECT count(*) AS n FROM job_runs WHERE status='error' AND summary='进程中断'").get()).toEqual({ n: 1 });
      const queue = cold.query("SELECT cloud_run_ids AS ids FROM jobs WHERE key='foundation-ticks'").get() as { ids: string };
      const runs = cold.query("SELECT id FROM job_runs WHERE job_key='foundation-ticks' ORDER BY id").all() as { id: number }[];
      expect(JSON.parse(queue.ids)).toEqual(runs.map(r => r.id));
    } finally {
      cold.close();
    }
  } finally {
    await s.stop();
  }
}, 60_000);
