// Disposable workerd process for read-test.ts. RPC over pipes, no live shop URL.
import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import assert from "node:assert/strict";

import { providerBindings, providerRows, outboundService, checkProviders } from "./provider-test.mjs";
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const seed = JSON.parse(readFileSync("dist/seed.json"));
seed.data.push(...providerRows, ...JSON.parse((await input.next()).value));
const body = JSON.stringify(seed);
const wrangler = JSON.parse(readFileSync("wrangler.json"));
const bindings = {
  ...wrangler.vars,
  ...JSON.parse(readFileSync("dist/stage-secrets.json")),
  SEED_HASH: createHash("sha256").update(body).digest("hex"),
  ...providerBindings,
  STAGE_TOKEN: randomUUID(),
  ALARMS: "0",
};
const mf = new Miniflare(
  convertV4MiniflareOptions({
    compatibilityDate: wrangler.compatibility_date,
    compatibilityFlags: wrangler.compatibility_flags,
    bindings,
    durableObjects: { SHOP: { className: "Shop", useSQLite: true } },
    outboundService,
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
const post = (path, body, cookie = "") =>
  mf.dispatchFetch("https://qa.invalid/" + path, {
    method: "POST",
    headers: { "X-Qzhan-Staging": bindings.STAGE_TOKEN, "Content-Type": "application/json", cookie },
    body,
  });
try {
  assert.equal((await post("__seed", body)).status, 200, "test seed");
  for await (const line of input) {
    const { action, args, cookie } = JSON.parse(line);
    const res = await post("actions", JSON.stringify({ action, args }), cookie);
    process.stdout.write(
      "QA_RESULT:" +
        JSON.stringify({
          status: res.status,
          cookie: res.headers.get("set-cookie") || "",
          body: await res.text(),
        }) +
        "\n",
    );
  }
  checkProviders();
} finally {
  await mf.dispose();
}
