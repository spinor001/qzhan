// Uploads live in the shop's Durable Object. Only scratch files use the
// Worker's native per-request filesystem. The bundled public files are immutable.
import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import { normalize } from "node:path";
import * as native from "node:fs";
import type Database from "./sqlite";
import publicFiles from "./dist/public.json";
export * from "node:fs";

export const scope = new AsyncLocalStorage<Database>();
const bundled: Record<string, string> = publicFiles;
const uploads = new Set([
  "logos",
  "agent-logos",
  "payment-assets",
  "agent-assets",
  "activity-assets",
  "content-assets",
  "agent-qr",
]);
const root = "/data/uploads";
const chunkSize = 512 * 1024;

function db() {
  const client = scope.getStore();
  if (!client) throw new Error("No shop storage context");
  return client;
}
function fail(code: string, path: string): never {
  throw Object.assign(new Error(code + ": " + path), { code, path });
}
function uploadRoots() {
  return [
    process.env.SA_PUBLIC_DIR,
    process.env.BACKUP_UPLOADS_DIR,
    "/app/public",
    "/app/server/public",
    "/opt/starry-ai-v2/shared/uploads",
  ]
    .filter((dir): dir is string => !!dir)
    .map((dir) => normalize(dir).replace(/\/$/, ""));
}
function key(path: string) {
  if (path.includes("\0")) fail("EINVAL", path);
  const k = normalize(path).replace(/\/$/, "") || "/";
  if (k === "/tmp" || k.startsWith("/tmp/")) return k;
  for (const dir of uploadRoots()) {
    const prefix = dir + "/";
    if (k.startsWith(prefix)) {
      const rel = k.slice(prefix.length);
      if (uploads.has(rel.split("/")[0])) return root + "/" + rel;
    }
  }
  return k;
}
const temp = (k: string) => k === "/tmp" || k.startsWith("/tmp/");
function writable(k: string) {
  if (!k.startsWith("/data/")) fail("EROFS", k);
}
type Encoding = BufferEncoding | { encoding?: BufferEncoding | null } | null;
type Options = { flag?: string; encoding?: BufferEncoding; mode?: number };
type Data = string | Uint8Array;
export function readFileSync(path: string, enc: BufferEncoding): string;
export function readFileSync(path: string): Buffer;
export function readFileSync(path: string, enc?: Encoding): Buffer | string;
export function readFileSync(path: string, enc?: Encoding): Buffer | string {
  const k = key(path);
  if (temp(k)) {
    const encoding = typeof enc === "string" ? enc : enc?.encoding;
    return encoding ? native.readFileSync(k, encoding) : native.readFileSync(k);
  }
  let bytes: Buffer;
  if (typeof bundled[k] === "string") bytes = Buffer.from(bundled[k]);
  else {
    const rows = scope.getStore()?.query("SELECT bytes FROM cloud_files WHERE path=? ORDER BY part").all(k);
    if (!rows?.length) fail("ENOENT", k);
    bytes = Buffer.concat(rows.map((row) => Buffer.from(row.bytes as Uint8Array)));
  }
  const encoding = typeof enc === "string" ? enc : enc?.encoding;
  return encoding ? bytes.toString(encoding) : bytes;
}
export function writeFileSync(path: string, value: Data, opts?: Options | BufferEncoding) {
  const k = key(path);
  if (temp(k)) return native.writeFileSync(k, value, opts);
  writable(k);
  const options = typeof opts === "string" ? { encoding: opts } : opts;
  const data = typeof value === "string" ? Buffer.from(value, options?.encoding) : Buffer.from(value);
  const client = db();
  client.transaction(() => {
    if (options?.flag === "wx") {
      if (existsSync(k)) fail("EEXIST", k);
    } else client.run("DELETE FROM cloud_files WHERE path=?", k);
    for (let i = 0; i < Math.max(1, data.length); i += chunkSize)
      client.run("INSERT INTO cloud_files(path,part,bytes) VALUES(?,?,?)", k, i, data.subarray(i, i + chunkSize));
  })();
}
export function rmSync(path: string, opts?: { force?: boolean; recursive?: boolean }) {
  const k = key(path);
  if (temp(k)) return native.rmSync(k, opts);
  writable(k);
  const result = opts?.recursive
    ? db().run("DELETE FROM cloud_files WHERE path=? OR (path>=? AND path<?)", k, k + "/", k + "0")
    : db().run("DELETE FROM cloud_files WHERE path=?", k);
  if (!result.changes && !opts?.force) fail("ENOENT", k);
}

// Prefix ranges use '/' followed immediately by '0' in SQLite binary order.
// This matches literal filenames, including underscores, without LIKE scans.
function directory(k: string) {
  return (
    Object.keys(bundled).some((p) => p.startsWith(k + "/")) ||
    !!scope
      .getStore()
      ?.query("SELECT 1 FROM cloud_files WHERE path>=? AND path<? LIMIT 1")
      .get(k + "/", k + "0")
  );
}
export function statSync(path: string) {
  const k = key(path);
  if (temp(k)) return native.statSync(k);
  const size =
    typeof bundled[k] === "string"
      ? Buffer.byteLength(bundled[k])
      : scope.getStore()?.query("SELECT sum(length(bytes)) AS size FROM cloud_files WHERE path=?").get(k)?.size;
  const isDir = size == null;
  if (isDir && !directory(k)) fail("ENOENT", k);
  // The original cloud_files schema has no timestamps. Use the Unix epoch
  // for deterministic tar headers without inventing an upload date.
  return {
    isFile: () => !isDir,
    isDirectory: () => isDir,
    isSymbolicLink: () => false,
    size: Number(size ?? 0),
    mtimeMs: 0,
  };
}
export function lstatSync(path: string) {
  return temp(key(path)) ? native.lstatSync(path) : statSync(path);
}
export function existsSync(path: string) {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}
export function mkdirSync(path: string, opts?: { recursive?: boolean; mode?: number }) {
  const k = key(path);
  if (temp(k)) return native.mkdirSync(k, opts);
  writable(k);
  // A trailing slash denotes an empty directory. Older uploads without
  // markers are discovered from their file paths as well.
  if (!directory(k))
    db().run("INSERT OR IGNORE INTO cloud_files(path,part,bytes) VALUES(?,0,?)", k + "/", Buffer.alloc(0));
}
export function readdirSync(path: string): string[] {
  const k = key(path);
  if (temp(k)) return native.readdirSync(k);
  const prefix = k + "/";
  const names = new Set<string>();
  const rows = db()
    .query("SELECT DISTINCT path FROM cloud_files WHERE path>=? AND path<?")
    .all(prefix, k + "0");
  const add = (p: string) => {
    const name = p.slice(prefix.length).split("/")[0];
    if (name) names.add(name);
  };
  for (const row of rows) add(String(row.path));
  for (const p of Object.keys(bundled)) if (p.startsWith(prefix)) add(p);
  if (uploadRoots().includes(k)) {
    for (const dir of uploads) if (directory(root + "/" + dir)) names.add(dir);
  }
  if (!rows.length && !names.size) fail("ENOENT", k);
  return [...names].sort();
}
export async function mkdir(path: string, opts?: { recursive?: boolean; mode?: number }) {
  return mkdirSync(path, opts);
}
export async function writeFile(path: string, value: Data, opts?: Options | BufferEncoding) {
  writeFileSync(path, value, opts);
}
export async function unlink(path: string) {
  if (temp(key(path))) return native.unlinkSync(path);
  rmSync(path);
}
export function appendFileSync(path: string, value: Data) {
  if (temp(key(path))) return native.appendFileSync(path, value);
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  writeFileSync(path, existsSync(path) ? Buffer.concat([readFileSync(path), bytes]) : bytes);
}
export function renameSync(a: string, b: string) {
  const src = key(a),
    dst = key(b);
  if (temp(src) && temp(dst)) return native.renameSync(src, dst);
  if (temp(src) || temp(dst)) fail("EXDEV", src);
  writable(src);
  writable(dst);
  if (src === dst) return;
  db().transaction(() => {
    db().run("DELETE FROM cloud_files WHERE path=?", dst);
    if (!db().run("UPDATE cloud_files SET path=? WHERE path=?", dst, src).changes) fail("ENOENT", src);
  })();
}
