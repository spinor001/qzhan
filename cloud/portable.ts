import initSqlJs from "sql.js/dist/sql-wasm-browser.js";
import wasm from "./sql-wasm-browser.wasm";
import type Database from "./sqlite";

let SQL: any;
let init: Promise<void> | undefined;
export async function initPortable() {
  return (init ??= initSqlJs({
    instantiateWasm(imports: WebAssembly.Imports, done: Function) {
      const instance = new WebAssembly.Instance(wasm, imports);
      done(instance, wasm);
      return instance.exports;
    },
  }).then((module: any) => {
    SQL = module;
  }));
}

// WASM heap, MEMFS, export and the response may all hold separate copies.
const limit = 8 * 1024 * 1024;
function check(bytes: number) {
  if (bytes > limit) throw new RangeError("Cloudflare 内存限制：SQLite 备份和导入最多 8 MiB");
}

export function openPortable(bytes: Uint8Array) {
  check(bytes.byteLength);
  if (new TextDecoder().decode(bytes.subarray(0, 16)) !== "SQLite format 3\0")
    throw new Error("Invalid SQLite header");
  const db = new SQL.Database(bytes);
  let budget = 16 * 1024 * 1024;
  const run = (sql: string) => {
    if (!/^\s*pragma\s+(trusted_schema\s*=\s*off|query_only\s*=\s*on)\s*;?\s*$/i.test(sql))
      throw new Error("Read-only SQLite import");
    db.run(sql);
  };
  try {
    run("PRAGMA trusted_schema = OFF");
    run("PRAGMA query_only = ON");
  } catch (e) {
    db.close();
    throw e;
  }
  return {
    run,
    query(sql: string) {
      return {
        all(...params: unknown[]) {
          if (!/^\s*select\s/i.test(sql)) throw new Error("Read-only SQLite import");
          const stmt = db.prepare(sql);
          try {
            stmt.bind(params);
            const rows = [];
            while (stmt.step()) {
              const row = stmt.getAsObject();
              budget -= 96;
              for (const v of Object.values(row))
                budget -= 32 + (typeof v === "string" ? v.length * 2 : v instanceof Uint8Array ? v.length : 0);
              if (budget < 0) throw new RangeError("SQLite 导入解码后超出内存限制");
              rows.push(row);
            }
            return rows;
          } finally {
            stmt.free();
          }
        },
      };
    },
    close() {
      db.close();
    },
  };
}

const reserved = (name: string) => /^(sqlite_|_cf|cloud_)/i.test(name);
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';

export function snapshot(db: Database): Uint8Array {
  const schema = db
    .query("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid")
    .all() as Record<string, string>[];
  const objects = schema.filter((o) => !reserved(o.name) && !reserved(o.tbl_name));
  const tables = objects.filter((o) => o.type === "table");
  const out = new SQL.Database();
  const size = () =>
    check(out.exec("PRAGMA page_count")[0].values[0][0] * out.exec("PRAGMA page_size")[0].values[0][0]);
  try {
    out.run("BEGIN");
    for (const table of tables) {
      out.run(table.sql);
      const name = quote(table.name);
      const names = out.exec("PRAGMA table_info(" + name + ")")[0].values;
      const columns = names.map((c: any[]) => quote(c[1])).join(",");
      const insert = out.prepare(
        "INSERT INTO " + name + "(" + columns + ") VALUES (" + names.map(() => "?").join(",") + ")",
      );
      try {
        // Iterate a raw cursor so a large table never materializes in JS.
        const rows = db["storage"].sql.exec("SELECT " + columns + " FROM " + name).raw();
        let batch = 0;
        for (const row of rows) {
          insert.run(row.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v)));
          for (const v of row)
            batch += typeof v === "string" ? v.length * 3 : v instanceof ArrayBuffer ? v.byteLength : 16;
          if (batch >= 256 * 1024) {
            size();
            batch = 0;
          }
        }
      } finally {
        insert.free();
      }
      size();
    }
    if (
      schema.some((o) => o.name === "sqlite_sequence") &&
      out.exec("SELECT name FROM sqlite_master WHERE name='sqlite_sequence'").length
    ) {
      out.run("DELETE FROM sqlite_sequence");
      for (const { name, seq } of db.query("SELECT name,seq FROM sqlite_sequence").all())
        if (tables.some((t) => t.name === name)) out.run("INSERT INTO sqlite_sequence VALUES (?,?)", [name, seq]);
    }
    for (const o of objects)
      if (o.type !== "table") {
        out.run(o.sql);
        size();
      }
    out.run("COMMIT");
    const bytes = out.export();
    check(bytes.length);
    return bytes;
  } finally {
    out.close();
  }
}
