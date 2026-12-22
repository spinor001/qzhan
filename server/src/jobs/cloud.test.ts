import { expect, test } from "bun:test";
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
  } finally {
    await s.stop();
  }
}, 60_000);
