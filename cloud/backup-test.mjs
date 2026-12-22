// Local workerd test. Generate ephemeral backup credentials, never contact S3.
import { generateKeyPairSync, privateDecrypt, createDecipheriv } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { adaptDisk } from "./disk.mjs";
import init from "sql.js";
import assert from "node:assert/strict";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
import Database from './sqlite'
import {scope,writeFileSync,readFileSync} from './fs'
import {vacuumInto,runOffsiteBackup,runFilesBackup,databaseBytes} from '../server/src/jobs/backup'
import {untar} from '../server/src/jobs/tar'
const Bun={file:path=>new Blob([readFileSync(path)])}
globalThis.Bun=Bun
export class Shop{
 constructor(ctx){this.db=new Database(ctx.storage)}
 async fetch(req){
  return scope.run(this.db,async()=>{
   const db=this.db
   const {schema,data,indexes,files}=await req.json()
   db.transaction(()=>{
     db.exec("PRAGMA defer_foreign_keys=ON")
     for(const sql of schema)db.exec(sql)
     for(const [sql,args] of data)db.run(sql,...args)
     for(const sql of indexes)db.exec(sql)
     db.exec("CREATE TABLE cloud_files(path TEXT,part INTEGER,bytes BLOB,PRIMARY KEY(path,part))")
     for(const [p,bytes] of Object.entries(files))writeFileSync(p,Buffer.from(bytes,'base64'))
   })()
   const sealed=[]
   const put=async(url,req)=>{sealed.push(Buffer.from(await new Response(req.body).arrayBuffer()).toString('base64'));return new Response('ok')}
   const result=await runOffsiteBackup(path=>vacuumInto(db,path),{workDir:'/tmp',dbBytes:databaseBytes(db),put})
   if(result.status!=='ok')throw Error(result.summary)
   const f=await runFilesBackup({root:'/app/public',workDir:'/tmp',put})
   if(f.status!=='ok')throw Error(f.summary)
   return Response.json(sealed)
  })
 }
}
export default {fetch(r,e){return e.DB.getByName('test').fetch(r)}}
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
  const [bytes, tar] = (await res.json()).map((value) => {
    const data = Buffer.from(value, "base64"),
      end = data.indexOf(10, 8);
    const header = JSON.parse(data.subarray(8, end));
    const key = privateDecrypt({ key: privateKey, oaepHash: "sha256" }, Buffer.from(header.key, "base64"));
    const decrypt = createDecipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"));
    decrypt.setAuthTag(data.subarray(-16));
    return gunzipSync(Buffer.concat([decrypt.update(data.subarray(end + 1, -16)), decrypt.final()]));
  });
  const db = new (await init()).Database(bytes);
  assert.equal(db.exec("PRAGMA integrity_check")[0].values[0][0], "ok");
  assert.equal(
    db.exec("SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")[0].values[0][0],
    JSON.parse(body).schema.length,
  );
  for (const file of Object.values(JSON.parse(body).files)) assert(tar.includes(Buffer.from(file, "base64")));
  db.close();
  console.log("PASS encrypted SQLite and upload archives, local PUT substitute");
} finally {
  await mf.dispose();
}
