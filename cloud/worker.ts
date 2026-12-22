import { DurableObject } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { timingSafeEqual, createHash } from "node:crypto";
import { createShop } from "../server/src/server";
import Database from "./sqlite";
import { scope, writeFileSync } from "./fs";
import { tickCloudJobs } from "./jobs";

export default {
  async fetch(req: Request, env: any) {
    const supplied = Buffer.from(req.headers.get("X-Qzhan-Staging") || "");
    const expected = Buffer.from(env.STAGE_TOKEN || "");
    if (expected.length < 32 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      return new Response("private", { status: 403 });
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/(r|pay|legal)\/(?:[^/]+\/)?(?=assets\/|fonts\/)/, "/");
    if (/^\/(assets\/|fonts\/|legal\/[^/]+\.md$|qz-icon\.svg$|og-qzhan[-\d]*\.png$)/.test(path)) {
      url.pathname = path;
      return env.ASSETS.fetch(new Request(url, { method: req.method }));
    }
    const clean = new Request(req);
    clean.headers.delete("X-Qzhan-Staging");
    clean.headers.set("x-real-ip", req.headers.get("cf-connecting-ip") || "127.0.0.1");
    clean.headers.delete("x-forwarded-for");
    const response = await env.SHOP.getByName("stage").fetch(clean);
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
  lastCheck = { pause: 0, heartbeat: 0 };
  async alarm() {
    await scope.run(this.db, async () => {
      let delay = 15000;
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
        if (this.env.ALARMS !== "1") await this.ctx.storage.put("lastTick", { ...result, at: Date.now() });
        if (result.pending) delay = 1000;
      } finally {
        if (this.env.ALARMS === "1") await this.ctx.storage.setAlarm(Date.now() + delay);
      }
    });
  }
}
