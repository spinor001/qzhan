// Run the same compiled Worker on temporary SQLite storage. No outside connections.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import init from "sql.js";
const json = (name) => JSON.parse(readFileSync(name));
const bindings = { ...json("wrangler.json").vars, ...json("dist/stage-secrets.json") };
const apiKey = readFileSync("dist/fixture/data/secrets/owner-key.txt", "utf8").trim();
const mf = new Miniflare(
  convertV4MiniflareOptions({
    compatibilityDate: "2026-04-07",
    compatibilityFlags: ["nodejs_compat"],
    bindings,
    durableObjects: { SHOP: { className: "Shop", useSQLite: true } },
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
const post = (path, body) =>
  mf.dispatchFetch("https://qa.invalid/" + path, {
    method: "POST",
    headers: { "X-Qzhan-Staging": bindings.STAGE_TOKEN, "Content-Type": "application/json" },
    body,
  });
async function rpc(action, args = {}) {
  const res = await post("actions", JSON.stringify({ action, args: { apiKey, ...args } }));
  assert.equal(res.status, 200, action);
  const { data } = await res.json();
  assert(data.ok, action + " " + data.reason?.split(":")[0]);
  console.log(action, "OK");
  return data;
}
try {
  const seed = readFileSync("dist/seed.json");
  assert.equal((await post("__seed", "{}")).status, 403);
  assert.equal((await post("__seed", seed)).status, 200);
  assert.equal((await post("__seed", seed)).status, 409);
  const { dataBase64 } = await rpc("adminExportShopData");
  await rpc("adminImportShopPack", { fileBase64: dataBase64, dryRun: true });
  const db = new (await init()).Database();
  const sample = readFileSync("../server/tests/faka-import.test.ts", "utf8")
    .split("function djnDb()")[1]
    .split("db.exec(`")[1]
    .split("`);")[0];
  db.run(sample);
  const fileBase64 = Buffer.from(db.export()).toString("base64");
  db.close();
  await rpc("adminImportFakaBackup", { fileBase64, dryRun: true });
  await rpc("adminImportFakaBackup", { fileBase64, dryRun: false });
  const counts = (await rpc("adminExportShopData")).counts;
  assert(counts["商品"] === 2 && counts["卡密"] > 0);
  console.log("PASS: clean shop, seed protection, ZIP preview and SQLite conversion");
} finally {
  await mf.dispose();
}
