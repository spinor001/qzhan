// Local workerd test. Generate ephemeral backup credentials, never contact S3.
import { createHash, generateKeyPairSync, privateDecrypt, createDecipheriv } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { adaptDisk } from "./disk.mjs";
import init from "sql.js";
import assert from "node:assert/strict";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const sealed = [];
const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
import Database from './sqlite'
import {initPortable,restorePortable} from './portable'
import {createHash} from 'node:crypto'
import {scope,writeFileSync,readFileSync} from './fs'
import {vacuumInto,runOffsiteBackup,runFilesBackup,databaseBytes} from '../server/src/jobs/backup'
import {extractTar} from '../server/src/jobs/tar'
export class Shop{
 constructor(ctx,env){this.db=new Database(ctx.storage);this.env=env}
 async fetch(req){
  return scope.run(this.db,async()=>{
   const db=this.db
   const path=new URL(req.url).pathname
   const extra="CREATE TABLE payload(id INTEGER PRIMARY KEY AUTOINCREMENT,b BLOB)"
   const digest=()=>{
     const h=createHash("sha256");
     for(const [b] of db.storage.sql.exec("SELECT b FROM payload ORDER BY id").raw())h.update(new Uint8Array(b));
     return h.digest('hex');
   }
   if(path==='/files'){
     const count=extractTar(new Uint8Array(await req.arrayBuffer()),'/data/uploads')
     const hashes=Object.keys(this.files).map(p=>createHash('sha256').update(readFileSync(p)).digest('hex'))
     return Response.json({count,hashes})
   }
   if(path==='/restore'){
     await initPortable()
     const bytes=new Uint8Array(await req.arrayBuffer())
     const trusted=this.trusted
     let rollback=false
     try{restorePortable(db,bytes,{schema:trusted.schema,indexes:[]})}catch(e){rollback=String(e).includes('结构不一致')}
     if(!rollback)throw Error("schema check failed")
     const result=restorePortable(db,bytes,trusted)
     const hash=digest()
     const next=db.run("INSERT INTO payload(b) VALUES(NULL)").lastInsertRowid
     let occupied=false
     try{restorePortable(db,bytes,trusted)}catch(e){occupied=String(e).includes('未初始化')}
     return Response.json({...result,hash,next,occupied})
   }
   const {schema,data,indexes,files}=await req.json()
   schema.push(extra)
   if(path==='/prepare'){this.files=files;this.trusted={schema,indexes};return new Response('ready')}
   db.transaction(()=>{
     db.exec("PRAGMA defer_foreign_keys=ON")
     for(const sql of schema)db.exec(sql)
     for(const [sql,args] of data)db.run(sql,...args)
     for(const sql of indexes)db.exec(sql)
     for(let i=0;i<49;i++)db.run("INSERT INTO payload(b) VALUES(randomblob(262144))")
     db.run("DELETE FROM payload WHERE id=49")
     db.exec("CREATE TABLE cloud_files(path TEXT,part INTEGER,bytes BLOB,PRIMARY KEY(path,part))")
     for(const [p,bytes] of Object.entries(files))writeFileSync(p,Buffer.from(bytes,'base64'))
   })()
   const put=async(url,req)=>this.env.SINK.fetch('https://local.test/put',req)
   const result=await runOffsiteBackup(path=>vacuumInto(db,path),{workDir:'/tmp',dbBytes:databaseBytes(db),put})
   if(result.status!=='ok')throw Error(result.summary)
   const f=await runFilesBackup({root:'/app/public',workDir:'/tmp',put})
   if(f.status!=='ok')throw Error(f.summary)
   return Response.json({hash:digest()})
  })
 }
}
export default {fetch(r,e){return e.DB.getByName(new URL(r.url).pathname==='/'?'test':'restored').fetch(r)}}
`,
  },
  bundle: true,
  platform: "neutral",
  mainFields: ["main"],
  define: { "self.location.href": "undefined" },
  format: "esm",
  write: false,
  alias: { "qz-portable": resolve("portable.ts") },
  external: ["./sql-wasm-browser.wasm"],
  plugins: [
    {
      name: "disk",
      setup(b) {
        b.onLoad({ filter: /jobs\/backup\.ts$/ }, adaptDisk);
        b.onResolve({ filter: /^node:/ }, ({ path, importer }) =>
          path === "node:fs" && importer.includes("/server/src/")
            ? { path: resolve("fs.ts") }
            : { path, external: true },
        );
      },
    },
  ],
});
const mf = new Miniflare(
  convertV4MiniflareOptions({
    compatibilityDate: "2026-04-07",
    compatibilityFlags: ["nodejs_compat"],
    serviceBindings: {
      SINK: async (req) => {
        const bytes = Buffer.from(await req.arrayBuffer());
        assert.equal(
          createHash("sha256").update(bytes).digest("hex"),
          req.headers.get("x-amz-content-sha256"),
        );
        sealed.push(bytes);
        return new Response("ok");
      },
    },
    bindings: {
      BACKUP_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }),
      BACKUP_AWS_ACCESS_KEY_ID: "local",
      BACKUP_AWS_SECRET_ACCESS_KEY: "local",
      BACKUP_S3_BUCKET: "local",
    },
    durableObjects: { DB: { className: "Shop", useSQLite: true } },
    modules: [
      { type: "ESModule", path: "test.js", contents: outputFiles[0].text },
      {
        type: "CompiledWasm",
        path: "sql-wasm-browser.wasm",
        contents: readFileSync("dist/sql-wasm-browser.wasm"),
      },
    ],
  }),
);
try {
  const body = readFileSync("dist/seed.json");
  const res = await mf.dispatchFetch("https://local.test/", { method: "POST", body });
  if (!res.ok) throw Error((await res.text()).slice(0, 350));
  const { hash } = await res.json();
  const [bytes, tar] = sealed.map((data) => {
    const end = data.indexOf(10, 8);
    const header = JSON.parse(data.subarray(8, end));
    const key = privateDecrypt({ key: privateKey, oaepHash: "sha256" }, Buffer.from(header.key, "base64"));
    const decrypt = createDecipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"));
    decrypt.setAuthTag(data.subarray(-16));
    return gunzipSync(Buffer.concat([decrypt.update(data.subarray(end + 1, -16)), decrypt.final()]));
  });
  const db = new (await init()).Database(bytes);
  assert.equal(db.exec("PRAGMA integrity_check")[0].values[0][0], "ok");
  assert.equal(
    db.exec("SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")[0]
      .values[0][0],
    JSON.parse(body).schema.length + 1,
  );
  for (const file of Object.values(JSON.parse(body).files)) assert(tar.includes(Buffer.from(file, "base64")));
  db.close();
  assert(bytes.length > 12 * 1024 * 1024);
  const prepared = await mf.dispatchFetch("https://local.test/prepare", { method: "POST", body });
  assert.equal(await prepared.text(), "ready");
  const restored = await mf.dispatchFetch("https://local.test/restore", { method: "POST", body: bytes });
  if (!restored.ok) throw Error(await restored.text());
  assert.deepEqual(await restored.json(), {
    hash,
    tables: JSON.parse(body).schema.length + 1,
    rows: JSON.parse(body).data.length + 48,
    next: 50,
    occupied: true,
  });
  const restoredFiles = await mf.dispatchFetch("https://local.test/files", { method: "POST", body: tar });
  if (!restoredFiles.ok) throw Error(await restoredFiles.text());
  const files = Object.values(JSON.parse(body).files);
  assert.deepEqual(await restoredFiles.json(), {
    count: files.length,
    hashes: files.map((f) => createHash("sha256").update(Buffer.from(f, "base64")).digest("hex")),
  });
  console.log(
    "PASS encrypted SQLite and upload archives, empty DO restore and rollback, local PUT substitute",
    bytes.length,
  );
} finally {
  await mf.dispose();
}
