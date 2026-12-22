// Substitute file-backed SQLite operations only. Bun keeps its original code.
import { readFileSync } from "node:fs";
export function adaptDisk({ path }) {
  let src = readFileSync(path, "utf8");
  function edit(before, after) {
    if (src.split(before).length !== 2) throw Error("Review disk adapter: " + before);
    src = src.replace(before, () => after);
  }
  if (path.endsWith("/backup.ts")) {
    edit("const s = statfsSync(dir);", 'if(dir==="/tmp")return 16*1024*1024; const s = statfsSync(dir);');
    edit(
      "export function vacuumInto(",
      `export function vacuumInto(db:Database,path:string){
     writeFileSync(path,snapshot(db),{flag:"wx"})
   }
   function localVacuumInto(`,
    );
    edit(
      "export function databaseBytes(db: Database): number {",
      `export function databaseBytes(db:Database){return db.storage.sql.databaseSize}
   function localDatabaseBytes(db: Database): number {`,
    );
    edit(
      'const dbPath = join(work, "snapshot.db")',
      'await initPortable(); const dbPath = join(work, "snapshot.db")',
    );
    edit('"activity-assets", "content-assets"', '"activity-assets", "content-assets", "agent-qr"');
    src = 'import {writeFileSync} from "node:fs";\n' + src;
  } else if (path.endsWith("/faka_import.ts")) {
    edit("const db = new Database(path, { readonly: true });", "const db = openPortable(buf);");
    edit("writeFileSync(path, buf);", "");
  } else {
    edit("const data = readFakaBackup(", "await initPortable(); const data = readFakaBackup(");
  }
  return { contents: 'import {initPortable,openPortable,snapshot} from "qz-portable";\n' + src, loader: "ts" };
}
