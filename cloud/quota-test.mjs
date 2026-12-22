// Accelerate the clock only in this local, disconnected shop. Capture SQLite
// counters from the original compiled worker. No data leaves Miniflare.
import { readFileSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions, Log, LogLevel } from "miniflare";
const json = (name) => JSON.parse(readFileSync(name));
const bindings = {
  START: process.env.START || "",
  PREFILL: process.env.PREFILL || "0",
  ...json("wrangler.json").vars,
  ...json("dist/stage-secrets.json"),
};
const wrapper = String.raw`
import original,{Shop as Base} from './index.mjs'
export default original
const NativeDate=Date
let now=Date.now()
globalThis.Date=class extends NativeDate{
 constructor(...args){super(...(args.length?args:[now]))}
 static now(){return now}
}
export class Shop extends Base{
 constructor(ctx,env){
  super(ctx,env)
  if(env.START)now=Date.parse(env.START)
  this.state=ctx
  const sql=ctx.storage.sql
  const exec=sql.exec.bind(sql)
  sql.exec=(...args)=>{
    if(env.PREFILL==='1'&&!this.prefilled&&args[0].startsWith("SELECT key, enabled, interval_sec")){
      exec("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<500) INSERT INTO job_runs(job_key,started_at,status) SELECT jobs.key,i,'noop' FROM jobs,n WHERE jobs.enabled=1")
      this.prefilled=true
    }
    const cursor=exec(...args)
    this.cursors?.push(cursor)
    this.writes+=cursor.rowsWritten
    if(cursor.rowsWritten&&this.stats){
      const label=args[0].trim().replace(/\s+/g,' ').slice(0,45)
      this.stats[label]=(this.stats[label]||0)+cursor.rowsWritten
    }
    return cursor
  }
 }
 async fetch(req){
   if(!req.url.endsWith('/__sample'))return super.fetch(req)
   this.writes=0;this.stats={};this.cursors=[]
   now+=15000
   await super.alarm()
   const tick=await this.state.storage.get('lastTick')
   const reads=this.cursors.reduce((s,c)=>s+c.rowsRead,0)
   this.cursors=null
   return Response.json({...tick,writes:this.writes,reads,stats:this.stats})
 }
}`;
const mf = new Miniflare(
  convertV4MiniflareOptions({
    log: new Log(LogLevel.ERROR),
    compatibilityDate: "2026-04-07",
    compatibilityFlags: ["nodejs_compat"],
    bindings,
    durableObjects: { SHOP: { className: "Shop", useSQLite: true } },
    outboundService: () => new Response(null, { status: 503 }),
    modules: [
      { type: "ESModule", path: "wrapper.mjs", contents: wrapper },
      { type: "ESModule", path: "index.mjs", contents: readFileSync("dist/index.mjs", "utf8") },
      ...["sql-wasm-browser.wasm", "argon2.wasm"].map((path) => ({
        type: "CompiledWasm",
        path,
        contents: readFileSync("dist/" + path),
      })),
    ],
  }),
);
async function post(path, body) {
  const res = await mf.dispatchFetch("https://qa.invalid/" + path, {
    method: "POST",
    headers: { "X-Qzhan-Staging": bindings.STAGE_TOKEN },
    body,
  });
  if (!res.ok) throw Error((await res.text()).slice(0, 250));
  return res.json();
}
try {
  await post("__seed", readFileSync("dist/seed.json"));
  for (let hour = 1; hour <= Number(process.argv[2] || 1); hour++) {
    const totals = {};
    let ran = 0,
      reads = 0,
      writes = 0,
      failed = 0;
    for (let tick = 0; tick < 240; tick++) {
      const t = await post("__sample");
      for (const [q, n] of Object.entries(t.stats)) totals[q] = (totals[q] || 0) + n;
      ran += t.ran;
      reads += t.reads;
      writes += t.writes;
      failed += t.failed;
    }
    console.log(
      Object.entries(totals)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15),
    );
    console.log({ hour, ran, reads, writes, failed });
    if (!writes || failed) throw Error("Check counters and jobs");
  }
} finally {
  await mf.dispose();
}
