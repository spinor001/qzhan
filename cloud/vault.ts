// Separate, non-routable SQLite DO. The decryption key is kept offline.
// Keep seven completed snapshots. A failed write never evicts a good copy.
import { DurableObject } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { initPortable, snapshot } from "./portable";
import { sealBackup } from "../server/src/jobs/backup";
import type Database from "./sqlite";

const size = 512 * 1024;
export class Vault extends DurableObject {
  async fetch(req: Request) {
    const storage = this.ctx.storage,
      sql = storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS copies(id INTEGER,part INTEGER,bytes BLOB,PRIMARY KEY(id,part))");
    if (req.method === "POST") {
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.length > 17 * 1024 * 1024 || Buffer.from(bytes.subarray(0, 8)).toString() !== "AIQQBK1\n")
        return new Response(null, { status: 400 });
      const id = Date.now();
      storage.transactionSync(() => {
        for (let n = 0; n < bytes.length; n += size)
          sql.exec("INSERT INTO copies VALUES (?,?,?)", id, n, bytes.slice(n, n + size).buffer);
        sql.exec(
          "DELETE FROM copies WHERE id < (SELECT id FROM copies WHERE part=0 ORDER BY id DESC LIMIT 1 OFFSET 6)",
        );
      });
      return Response.json({ id, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
    }
    const id = new URL(req.url).searchParams.get("id");
    if (!id)
      return Response.json(
        sql.exec("SELECT id,sum(length(bytes)) bytes FROM copies GROUP BY id ORDER BY id DESC").toArray(),
      );
    const rows = sql.exec("SELECT bytes FROM copies WHERE id=? ORDER BY part", Number(id)).toArray();
    if (!rows.length) return new Response(null, { status: 404 });
    return new Response(Buffer.concat(rows.map((r) => Buffer.from(r.bytes as ArrayBuffer))), {
      headers: { "content-type": "application/octet-stream" },
    });
  }
}
export async function archive(db: Database, env: any) {
  if (!env.VAULT_PUBLIC_KEY || !env.VAULT) throw Error("No vault configured");
  await initPortable();
  const bytes = snapshot(db, true);
  const sealed = sealBackup(bytes, env.VAULT_PUBLIC_KEY, {
    kind: "shop",
    created: new Date().toISOString(),
    bytes: bytes.length,
  });
  const res = await env.VAULT.getByName("stage").fetch("https://vault.internal/", {
    method: "POST",
    body: sealed,
  });
  if (!res.ok) throw Error("Vault write failed");
  return res;
}
