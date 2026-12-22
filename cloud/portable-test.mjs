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
    export class Shop {
      constructor(ctx){ this.db = new Database(ctx.storage); }
      async fetch() {
        await initPortable();
        const db = this.db;
        db.run('CREATE TABLE items(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, b BLOB)');
        db.run('CREATE INDEX ix ON items(title)');
        db.run('CREATE TABLE cloud_files(id INTEGER)');
        db.run("INSERT INTO items(title,b) VALUES ('测试',x'00ff'),('gone',NULL)");
        db.run("DELETE FROM items WHERE id=2");
        db.run("CREATE TRIGGER tr AFTER INSERT ON items BEGIN UPDATE items SET title='inserted' WHERE id=new.id; END");
        const bytes = snapshot(db);
        const file = openPortable(bytes);
        try {
          const [item] = file.query('SELECT * FROM items').all();
          if(item.title!=='测试' || item.b[1]!==255) throw Error('data');
          let rejected=0;
          try {file.run('PRAGMA query_only=OFF')} catch {rejected++}
          try {file.query('DELETE FROM items').all()} catch {rejected++}
          try {openPortable(new Uint8Array(8388609))} catch {rejected++}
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
  external: ["./sql-wasm-browser.wasm"],
});
const mf = new Miniflare(
  convertV4MiniflareOptions({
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
  const { default: init } = await import("sql.js");
  const db = new (await init()).Database(bytes);
  try {
    assert.deepEqual(
      db.exec("select name from sqlite_master where name not like 'sqlite_%' order by name")[0].values.flat(),
      ["items", "ix", "tr"],
    );
    db.run("insert into items(title) values ('new')");
    assert.deepEqual(db.exec("select id,title from items order by id")[0].values, [
      [1, "测试"],
      [3, "inserted"],
    ]);
    assert.equal(db.exec("pragma integrity_check")[0].values[0][0], "ok");
    console.log("Portable SQLite workerd roundtrip passed");
  } finally {
    db.close();
  }
} finally {
  await mf.dispose();
}
