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
// Keep room for a base64 request, decoded data, WASM and the application.
// This is an application budget, not a measurement of the isolate heap.
export const portableLimit = 16 * 1024 * 1024;
function check(bytes: number) {
  if (bytes > portableLimit) throw new RangeError("Cloudflare 内存限制：SQLite 备份和导入最多 16 MiB");
}

function openReadOnly(bytes: Uint8Array) {
  check(bytes.byteLength);
  if (new TextDecoder().decode(bytes.subarray(0, 16)) !== "SQLite format 3\0")
    throw new Error("Invalid SQLite header");
  const db = new SQL.Database(bytes);
  const run = (sql: string) => {
    if (!/^\s*pragma\s+(trusted_schema\s*=\s*off|query_only\s*=\s*on)\s*;?\s*$/i.test(sql))
      throw new Error("Read-only SQLite import");
    db.run(sql);
  };
  try {
    db.run("PRAGMA cache_size=-512");
    run("PRAGMA trusted_schema = OFF");
    run("PRAGMA query_only = ON");
  } catch (e) {
    db.close();
    throw e;
  }
  return { db, run };
}

export function openPortable(bytes: Uint8Array) {
  const { db, run } = openReadOnly(bytes);
  let budget = portableLimit;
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
                budget -=
                  32 +
                  (typeof v === "string"
                    ? v.length * (/^[\x00-\x7f]*$/.test(v) ? 1 : 2)
                    : v instanceof Uint8Array
                      ? v.length
                      : 0);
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

export function snapshot(db: Database, includeFiles = false): Uint8Array {
  const schema = db
    .query("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid")
    .all() as Record<string, string>[];
  const objects = schema.filter(
    (o) =>
      (includeFiles && o.name === "cloud_files" && o.type === "table") ||
      (!reserved(o.name) && !reserved(o.tbl_name)),
  );
  const tables = objects.filter((o) => o.type === "table");
  const out = new SQL.Database();
  const size = () =>
    check(out.exec("PRAGMA page_count")[0].values[0][0] * out.exec("PRAGMA page_size")[0].values[0][0]);
  try {
    out.run("PRAGMA page_size=4096");
    out.run("PRAGMA max_page_count=" + portableLimit / 4096);
    out.run("PRAGMA cache_size=-512");
    // Disposable, newly created database. Discard on any failure.
    out.run("PRAGMA journal_mode=OFF");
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
  } catch (error) {
    if (error instanceof Error && error.message.includes("database or disk is full"))
      throw new RangeError("Cloudflare 内存限制：SQLite 备份最多 16 MiB");
    throw error;
  } finally {
    out.close();
  }
}

// Restore a verified backup into an unused DO only. The caller supplies
// trusted application DDL from the matching release, never from the file.
// Recreate triggers after loading rows so historical events are not replayed.
export function restorePortable(
  target: Database,
  bytes: Uint8Array,
  trusted: { schema: string[]; indexes: string[] },
) {
  const { db } = openReadOnly(bytes);
  try {
    if (db.exec("PRAGMA integrity_check(1)")[0]?.values[0]?.[0] !== "ok")
      throw Error("SQLite 备份完整性检查未通过");
    return target.transaction(() => {
      const schemaSql = "SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name";
      const objects = () =>
        target
          .query(schemaSql)
          .all()
          .filter((o) => !reserved(String(o.name)));
      if (objects().length || target.query("SELECT name FROM sqlite_master WHERE name='cloud_files'").get())
        throw Error("仅允许恢复到未初始化的数据库");
      target.exec("PRAGMA defer_foreign_keys=ON");
      for (const sql of trusted.schema) target.exec(sql);
      const tables = objects().filter((o) => o.type === "table");
      let count = 0;
      for (const table of tables) {
        const name = quote(String(table.name));
        const cols = target
          .query("PRAGMA table_info(" + name + ")")
          .all()
          .map((c) => quote(String(c.name)));
        const select = db.prepare("SELECT " + cols.join(",") + " FROM " + name);
        const insert = target.prepare(
          "INSERT INTO " + name + "(" + cols.join(",") + ") VALUES(" + cols.map(() => "?").join(",") + ")",
        );
        try {
          while (select.step()) {
            insert.run(...select.get());
            count++;
          }
        } finally {
          select.free();
          insert.finalize();
        }
      }
      if (target.query("SELECT name FROM sqlite_master WHERE name='sqlite_sequence'").get()) {
        target.run("DELETE FROM sqlite_sequence");
        const seq = db.exec("SELECT name,seq FROM sqlite_sequence")[0]?.values ?? [];
        for (const [name, id] of seq) {
          if (!tables.some((t) => t.name === name)) throw Error("未知自增序列表");
          target.run("INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)", name, id);
        }
      }
      for (const sql of trusted.indexes) target.exec(sql);
      const expected = objects().map((o) => [o.type, o.name, o.sql]);
      const actual = db.exec(schemaSql)[0]?.values.filter((r: string[]) => !r[1].startsWith("sqlite_"));
      if (JSON.stringify(expected) !== JSON.stringify(actual)) throw Error("备份与目标数据库结构不一致");
      if (target.query("PRAGMA foreign_key_check").get()) throw Error("恢复后外键检查未通过");
      target.exec("CREATE TABLE cloud_files(path TEXT,part INTEGER,bytes BLOB,PRIMARY KEY(path,part))");
      return { tables: tables.length, rows: count };
    })();
  } finally {
    db.close();
  }
}
