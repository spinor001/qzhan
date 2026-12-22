// Run with Node 24: cd cloud && node sqlite-test.ts
// Bundle a disposable, in-memory SQLite Durable Object with the same driver as Q站.
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { resolve } from "node:path";

const { outputFiles } = await build({
  stdin: {
    resolveDir: import.meta.dirname,
    contents: `
    import Database, { Database as Named } from "bun:sqlite";
    import { drizzle } from "drizzle-orm/bun-sqlite";
    import { sqliteTable, integer, text } from "drizzle-orm/sqlite-core";
    const items = sqliteTable("items", {id: integer().primaryKey(), name: text().unique()});
    export class TestShop {
      constructor(state) { this.storage = state.storage; }
      fetch() {
        let count = 0;
        const check = (condition, label) => { if (!condition) throw Error(label); count++; };
        const db = new Database(this.storage);
        check(Database === Named, "exports");
        db.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT UNIQUE)");
        const insert = db.prepare("INSERT OR IGNORE INTO items(name) VALUES(?)");
        const first = insert.run("one");
        check(first.changes === 1 && first.lastInsertRowid === 1, "insert");
        check(insert.run("one").changes === 0, "ignore");
        check(db.query("SELECT * FROM items WHERE id=?").get([99]) === null, "empty");
        check(db.query("SELECT 1 AS x,2 AS x").values()[0].join() === "1,2", "duplicate columns");
        check(db.query("SELECT ? AS data").get(new Uint8Array([4,8,7]).subarray(1)).data.join() === "8,7", "blob");
        const abort = Error("abort");
        db.transaction(() => {
          insert.run("two");
          try { db.transaction(() => { insert.run("inner"); throw abort; })(); }
          catch (e) { check(e === abort, "original error"); }
          check(db.inTransaction, "nested depth");
          insert.run("three");
        }).immediate();
        check(db.query("SELECT * FROM items").all().length === 3 && !db.inTransaction, "inner rollback");
        try { db.transaction(() => { insert.run("four"); db.run("INSERT INTO items(name) VALUES(?)","one"); })(); }
        catch(e) { check(/UNIQUE/.test(String(e)), "constraint"); }
        check(db.query("SELECT COUNT(*) AS n FROM items").get().n === 3,"outer rollback");
        const orm = drizzle(db);
        const id = orm.transaction(tx => tx.insert(items).values({name:"four"}).returning().get().id, {behavior:"exclusive"});
        check(id === 4 && orm.select().from(items).all()[3].name === "four", "drizzle");
        return Response.json({count});
      }
    }
    export default {fetch(req, env) {return env.DB.get(env.DB.idFromName("unit")).fetch(req);}};
  `,
  },
  nodePaths: [resolve(import.meta.dirname, "../server/node_modules")],
  alias: { "bun:sqlite": resolve(import.meta.dirname, "sqlite.ts") },
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
});
const mf = new Miniflare(
  convertV4MiniflareOptions({
    name: "test",
    compatibilityDate: "2026-07-01",
    modules: true,
    script: outputFiles[0].text,
    durableObjects: { DB: { className: "TestShop", useSQLite: true } },
  }),
);
try {
  const response = await mf.dispatchFetch("http://localhost/");
  const raw = await response.text();
  if (!response.ok || JSON.parse(raw).count !== 12) throw Error(raw);
  console.log("SQLite Durable Object + Drizzle: 12/12");
} finally {
  await mf.dispose();
}
