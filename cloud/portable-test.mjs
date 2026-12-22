import { adaptDisk } from "./disk.mjs";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
    import {initPortable, snapshot, openPortable} from './portable.ts';
    import Database from './sqlite.ts';
    import {readFakaBackup} from '../server/src/modules/faka_import.ts';
    import {Buffer} from 'node:buffer';
    export class Shop {
      constructor(ctx){ this.db = new Database(ctx.storage); }
      async fetch(req) {
        await initPortable();
        const db = this.db;
        if(req.method==='POST'){
          const {fileBase64}=await req.json();
          const data=readFakaBackup(Buffer.from(fileBase64,'base64'));
          if(typeof data==='string')throw Error(data);
          return Response.json({kind:data.kind,product:data.products[0].name,codes:data.products[0].specs[0].codes.length});
        }
        db.run('CREATE TABLE items(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, b BLOB)');
        db.run('CREATE INDEX ix ON items(title)');
        db.run('CREATE TABLE cloud_files(id INTEGER)');
        db.run("INSERT INTO items(title,b) VALUES ('测试',x'00ff'),('gone',NULL)");
        db.run("DELETE FROM items WHERE id=2");
        db.run("CREATE TRIGGER tr AFTER INSERT ON items BEGIN UPDATE items SET title='inserted' WHERE id=new.id; END");
        db.run('CREATE TABLE products(id INTEGER PRIMARY KEY,title TEXT)');
        db.run("INSERT INTO products VALUES(1,'测试商品')");
        db.run('CREATE TABLE card_secrets(product_id INTEGER,status TEXT,secret TEXT)');
        for(let i=0;i<120;i++)db.run("INSERT INTO card_secrets VALUES(1,'available',hex(randomblob(61440)))");
        const bytes = snapshot(db);
        if(bytes.length<14*1024*1024)throw Error('small fixture');
        for(let i=0;i<20;i++)db.run("INSERT INTO card_secrets VALUES(1,'available',hex(randomblob(61440)))");
        let tooLarge=false;
        try {snapshot(db)} catch(err){ tooLarge=err instanceof RangeError }
        if(!tooLarge)throw Error("snapshot overflow not rejected");
        const file = openPortable(bytes);
        try {
          const [item] = file.query('SELECT * FROM items').all();
          if(item.title!=='测试' || item.b[1]!==255) throw Error('data');
          let rejected=0;
          try {file.run('PRAGMA query_only=OFF')} catch {rejected++}
          try {file.query('DELETE FROM items').all()} catch {rejected++}
          try {openPortable(new Uint8Array(16777217))} catch(e) {if(e instanceof RangeError)rejected++}
          if(rejected!==3) throw Error('limits');
        } finally {file.close()}
        return new Response(bytes);
      }
    }
    export default {fetch(r,e){return e.DB.get(e.DB.idFromName('a')).fetch(r)}}
  `,
  },
  bundle: true,
  define: { "self.location.href": "undefined" },
  format: "esm",
  write: false,
  external: ["./sql-wasm-browser.wasm", "node:*"],
  alias: { "qz-portable": resolve("portable.ts"), "bun:sqlite": resolve("sqlite.ts") },
  plugins: [
    {
      name: "disk",
      setup(b) {
        b.onLoad({ filter: /modules\/faka_import\.ts$/ }, adaptDisk);
      },
    },
  ],
});
const mf = new Miniflare(
  convertV4MiniflareOptions({
    compatibilityFlags: ["nodejs_compat"],
    compatibilityDate: "2026-04-07",
    durableObjects: { DB: { className: "Shop", useSQLite: true } },
    modules: [
      { type: "ESModule", path: "test.js", contents: outputFiles[0].text },
      {
        type: "CompiledWasm",
        path: "sql-wasm-browser.wasm",
        contents: readFileSync("node_modules/sql.js/dist/sql-wasm-browser.wasm"),
      },
    ],
  }),
);
try {
  const res = await mf.dispatchFetch("https://local.test/");
  if (!res.ok) throw Error(await res.text());
  const bytes = new Uint8Array(await res.arrayBuffer());
  const imported = await mf.dispatchFetch("https://local.test/import", {
    method: "POST",
    body: JSON.stringify({ fileBase64: Buffer.from(bytes).toString("base64") }),
  });
  if (!imported.ok) throw Error(await imported.text());
  assert.deepEqual(await imported.json(), { kind: "djn", product: "测试商品", codes: 120 });
  const { default: init } = await import("sql.js");
  const db = new (await init()).Database(bytes);
  try {
    assert.deepEqual(
      db.exec("select name from sqlite_master where name not like 'sqlite_%' order by name")[0].values.flat(),
      ["card_secrets", "items", "ix", "products", "tr"],
    );
    db.run("insert into items(title) values ('new')");
    assert.deepEqual(db.exec("select id,title from items order by id")[0].values, [
      [1, "测试"],
      [3, "inserted"],
    ]);
    assert.equal(db.exec("pragma integrity_check")[0].values[0][0], "ok");
    console.log("Portable SQLite workerd roundtrip passed", bytes.length);
  } finally {
    db.close();
  }
} finally {
  await mf.dispose();
}
