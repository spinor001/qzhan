import { challenge } from "./challenge";
import { archive } from "./vault";
export { Vault } from "./vault";
import { DurableObject } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { timingSafeEqual, createHash } from "node:crypto";
import { createShop } from "../server/src/server";
import Database from "./sqlite";
import { scope, writeFileSync } from "./fs";
import { tickCloudJobs } from "./jobs";

export default {
  async fetch(req: Request, env: any) {
    const url = new URL(req.url);
    const live = env.SHOP_MODE === "production";
    if (!live && url.pathname === "/__verify") return challenge(req, env);
    const throughGateway = live && url.hostname === "ai.spinor4d.com" && !url.pathname.startsWith("/__");

    const supplied = Buffer.from(req.headers.get(throughGateway ? "X-Qzhan-Gateway" : "X-Qzhan-Staging") || "");
    const expected = Buffer.from((throughGateway ? env.GATEWAY_KEY : env.STAGE_TOKEN) || "");
    if (expected.length < 32 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      return new Response("private", { status: 403 });

    const path = url.pathname.replace(/^\/(r|pay|legal)\/(?:[^/]+\/)?(?=assets\/|fonts\/)/, "/");
    if (/^\/(assets\/|fonts\/|legal\/[^/]+\.md$|qz-icon\.svg$|og-qzhan[-\d]*\.png$)/.test(path)) {
      url.pathname = path;
      return env.ASSETS.fetch(new Request(url, { method: req.method }));
    }
    const clean = new Request(req);
    clean.headers.delete("X-Qzhan-Staging");
    clean.headers.delete("X-Qzhan-Gateway");
    if (throughGateway) clean.headers.set("Host", "ai.spinor4d.com");
    clean.headers.set("x-real-ip", req.headers.get("cf-connecting-ip") || "127.0.0.1");
    clean.headers.delete("x-forwarded-for");
    const response = await env.SHOP.getByName(live ? "live" : "stage").fetch(clean);
    const result = new Response(response.body, response);
    result.headers.set("Cache-Control", "private, no-store");
    return result;
  },
};
export class Shop extends DurableObject<any> {
  db = new Database(this.ctx.storage);
  app?: ReturnType<typeof createShop>;
  initialize() {
    return (this.app ??= createShop(this.db));
  }
  async fetch(req: Request) {
    return scope.run(this.db, async () => {
      const path = new URL(req.url).pathname;
      if (path === "/__seed" && req.method === "POST") {
        const raw = await req.text();
        if (createHash("sha256").update(raw).digest("hex") !== this.env.SEED_HASH)
          return new Response("invalid", { status: 403 });
        const { schema, data, indexes, files } = JSON.parse(raw);
        if (this.db.query("SELECT 1 FROM sqlite_master WHERE name='cloud_files'").get())
          return new Response("initialized", { status: 409 });
        this.db.transaction(() => {
          this.db.exec("PRAGMA defer_foreign_keys=ON");
          for (const sql of schema) this.db.exec(sql);
          for (const [sql, args] of data) this.db.run(sql, ...args);
          for (const sql of indexes) this.db.exec(sql);
          this.db.exec("CREATE TABLE cloud_files(path TEXT,part INTEGER,bytes BLOB,PRIMARY KEY(path,part))");
          for (const [path, value] of Object.entries(files))
            writeFileSync(path, Buffer.from(value as string, "base64"));
        })();
        return Response.json({ tables: schema.length, rows: data.length, files: Object.keys(files).length });
      }
      if (this.env.ALARMS === "1" && (await this.ctx.storage.getAlarm()) === null)
        await this.ctx.storage.setAlarm(Date.now() + 1000);
      const app = this.initialize();
      if (this.env.SHOP_MODE === "production" && ["/__soak", "/__verified"].includes(path))
        return new Response("disabled", { status: 404 });
      if (path === "/__verified") {
        if (new URL(req.url).hostname === "internal.invalid" && req.method === "POST")
          await this.ctx.storage.put("verified", Date.now());
        return Response.json({ at: (await this.ctx.storage.get("verified")) ?? null });
      }
      if (path === "/__archive") {
        if (req.method === "POST") return archive(this.db, this.env);
        return this.env.VAULT.getByName("stage").fetch("https://vault.internal/" + new URL(req.url).search);
      }
      if (path === "/__soak") {
        if (req.method === "POST") {
          const start = Date.now();
          await this.ctx.storage.put("soak", { start, until: start + 10 * 60000, count: 0, ran: 0, failed: 0 });
          await this.ctx.storage.setAlarm(start + 1000);
        }
        const state = await this.ctx.storage.get<any>("soak");
        if (!state) return Response.json(null);
        const stats = this.db
          .query(
            "SELECT status,count(*) n,count(distinct job_key) jobs FROM job_runs WHERE started_at>=? GROUP BY status",
          )
          .all(state.start);
        return Response.json({ ...state, stats, next: await this.ctx.storage.getAlarm() });
      }
      if (path === "/__alarm" && req.method === "POST") {
        await this.ctx.storage.setAlarm(Date.now() + 1000);
        return Response.json({ scheduled: true });
      }
      if (path === "/__alarm") return Response.json((await this.ctx.storage.get("lastTick")) ?? null);
      if (path === "/__tick" && req.method === "POST")
        return Response.json(await tickCloudJobs(this.db, this.env.JOBS_KEY));
      return app.fetch(req);
    });
  }
  // Eviction only causes an extra heartbeat. Avoid writing three rows per alarm.
  nextArchive = 0;
  lastCheck = { pause: 0, heartbeat: 0 };
  async alarm() {
    await scope.run(this.db, async () => {
      let delay = 15000;
      const sample = this.env.ALARMS === "1" ? null : await this.ctx.storage.get<any>("soak");
      const running = sample && Date.now() < sample.until;
      try {
        const app = this.initialize(),
          now = Date.now();
        for (const [name, interval] of [
          ["pause", 30000],
          ["heartbeat", 60000],
        ] as const) {
          if (now - this.lastCheck[name] >= interval) {
            await app[name]();
            this.lastCheck[name] = now;
          }
        }
        const result = await tickCloudJobs(this.db, this.env.JOBS_KEY, 4);
        if (running) {
          await this.ctx.storage.put("soak", {
            ...sample,
            count: sample.count + 1,
            ran: sample.ran + result.ran,
            failed: sample.failed + result.failed,
            last: Date.now(),
          });
        } else if (this.env.ALARMS !== "1") await this.ctx.storage.put("lastTick", { ...result, at: Date.now() });
        if (result.pending) delay = 1000;
        if (this.env.ALARMS === "1" && this.env.VAULT_PUBLIC_KEY && now >= this.nextArchive) {
          this.nextArchive = now + 3600000;
          const last = (await this.ctx.storage.get<number>("archivedAt")) ?? 0;
          if (now - last >= 86400000) {
            await archive(this.db, this.env);
            await this.ctx.storage.put("archivedAt", now);
          }
        }
      } finally {
        if (this.env.ALARMS === "1" || (running && Date.now() + delay < sample.until))
          await this.ctx.storage.setAlarm(Date.now() + delay);
      }
    });
  }
}
