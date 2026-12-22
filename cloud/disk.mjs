// Substitute file-backed SQLite operations only. Bun keeps its original code.
import { readFileSync } from "node:fs";
export function adaptDisk({ path }) {
  let src = readFileSync(path, "utf8");
  function edit(before, after) {
    if (src.split(before).length !== 2) throw Error("Review disk adapter: " + before);
    src = src.replace(before, () => after);
  }
  if (path.endsWith("/backup.ts")) {
    // DO databaseSize includes uploads and free pages. Only the compact
    // business snapshot counts here. SQLite enforces the limit as it writes.
    edit("const full = prepare(dir, opts.dbBytes ?? 0, opts);", "const full = prepare(dir, 0, opts);");
    edit(
      "const free = (opts.freeBytes ?? freeDiskBytes)(dir);",
      'if(need>portableLimit)return "Cloudflare 内存限制：上传文件归档最多 16 MiB"; const free = opts.freeBytes?.(dir) ?? Infinity;',
    );
    // Bun.file() on this target copies the entire ciphertext into a Blob.
    edit(
      "Bun.file(path).stream()",
      "Readable.toWeb(createReadStream(path,{highWaterMark:65536}),{strategy:{highWaterMark:1}})",
    );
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
    src = 'import {Readable} from "node:stream"; import {writeFileSync} from "node:fs";\n' + src;
  } else if (path.endsWith("/faka_import.ts")) {
    edit("const db = new Database(path, { readonly: true });", "const db = openPortable(buf);");
    edit("writeFileSync(path, buf);", "");
    edit(
      '  } catch {\n    return "bad_backup: 这个 .db',
      '  } catch (err) {\n    if(err instanceof RangeError)return "bad_backup: "+err.message;\n    return "bad_backup: 这个 .db',
    );
    edit("const FAKA_MAX_UNPACKED = 200 * 1024 * 1024;", "const FAKA_MAX_UNPACKED = portableLimit;");
    src = src.replaceAll("超过 200 MB", "超过 16 MiB");
    edit(
      "let buf = file;",
      'if(file.length>portableLimit)return "bad_backup: Cloudflare 内存限制，备份文件最多 16 MiB"; let buf=file;',
    );
    // Avoid quadratic copying when thousands of secrets belong to one SKU.
    edit(
      "cards.set(k, [...(cards.get(k) ?? []), secret]);",
      "const group=cards.get(k); if(group)group.push(secret); else cards.set(k,[secret]);",
    );
  } else {
    edit(
      "const data = readFakaBackup(",
      `if(args.fileBase64.length>Math.ceil(portableLimit/3)*4) return {ok:false,reason:"bad_backup: Cloudflare 内存限制，备份文件最多 16 MiB",plan:none};
      await initPortable(); const data = readFakaBackup(`,
    );
  }
  return {
    contents: 'import {initPortable,openPortable,snapshot,portableLimit} from "qz-portable";\n' + src,
    loader: "ts",
  };
}
