import { createHash, privateDecrypt, createDecipheriv } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import init from "sql.js";
const json = (name) => JSON.parse(readFileSync(name));
const config = json("wrangler.json");
const live = process.argv.includes("--live");
const root = live ? "dist/live/" : "dist/";
const bindings = { ...config.vars, ...json(root + "stage-secrets.json") };
const mf = new Miniflare(
  convertV4MiniflareOptions({
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    bindings,
    durableObjects: {
      SHOP: { className: "Shop", useSQLite: true },
      VAULT: { className: "Vault", useSQLite: true },
    },
    outboundService: () => new Response(null, { status: 503 }),
    modules: [
      { type: "ESModule", path: "index.mjs", contents: readFileSync("dist/index.mjs", "utf8") },
      ...["sql-wasm-browser.wasm", "argon2.wasm"].map((path) => ({
        type: "CompiledWasm",
        path,
        contents: readFileSync("dist/" + path),
      })),
    ],
  }),
);
const remote = live || process.argv.includes("--remote");
const origin = live
  ? "https://qzhan-spinor.spinor-46e.workers.dev"
  : remote
    ? "https://qzhan-spinor-stage.spinor-46e.workers.dev"
    : "https://local.test";
async function request(path, method = "GET", body) {
  const url = origin + path;
  const init = { method, body, headers: { "X-Qzhan-Staging": bindings.STAGE_TOKEN }, redirect: "error" };
  const res = remote ? await fetch(url, init) : await mf.dispatchFetch(url, init);
  if (!res.ok) throw Error("Vault response " + res.status);
  return res;
}
try {
  if (!remote) {
    await request("/__seed", "POST", readFileSync("dist/seed.json"));
    await request("/__tick", "POST");
  }
  const saved = live
    ? (await (await request("/__archive")).json())[0]
    : await (await request("/__archive", "POST")).json();
  const sealed = Buffer.from(await (await request("/__archive?id=" + saved.id)).arrayBuffer());
  assert.equal(sealed.length, saved.bytes);
  if (!live) assert.equal(createHash("sha256").update(sealed).digest("hex"), saved.sha256);
  const end = sealed.indexOf(10, 8);
  const header = JSON.parse(sealed.subarray(8, end));
  const key = privateDecrypt(
    { key: readFileSync(root + "vault-private.pem"), oaepHash: "sha256" },
    Buffer.from(header.key, "base64"),
  );
  const dec = createDecipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"));
  dec.setAuthTag(sealed.subarray(-16));
  const raw = gunzipSync(Buffer.concat([dec.update(sealed.subarray(end + 1, -16)), dec.final()]));
  const db = new (await init()).Database(raw);
  const query = (sql) => db.exec(sql)[0].values;
  assert.equal(query("PRAGMA integrity_check")[0][0], "ok");
  assert.equal(db.exec("PRAGMA foreign_key_check").length, 0);
  assert.equal(query("select count(*) from jobs")[0][0], 33);
  for (const [path, encoded] of Object.entries(json(root + "seed.json").files)) {
    const values = db.exec("SELECT bytes FROM cloud_files WHERE path=? ORDER BY part", [path])[0].values;
    assert(Buffer.concat(values.map(([chunk]) => Buffer.from(chunk))).equals(Buffer.from(encoded, "base64")));
  }
  console.log(
    "PASS: sealed backup download, decryption, SQLite integrity, foreign keys, 33 jobs and original QR bytes",
    raw.length,
    "bytes,",
    query("SELECT COUNT(*) FROM orders")[0][0],
    "orders",
  );
  db.close();
} finally {
  await mf.dispose();
}
