import { build } from "esbuild";
import { adaptDisk } from "./disk.mjs";
import { resolve, basename } from "node:path";
import { mkdirSync, readFileSync, copyFileSync, readdirSync, writeFileSync } from "node:fs";
mkdirSync("dist", { recursive: true });
copyFileSync("node_modules/sql.js/dist/sql-wasm-browser.wasm", "dist/sql-wasm-browser.wasm");
const files = {};
for (const p of ["index.html", ...readdirSync("../web/dist/legal").map((n) => "legal/" + n)])
  files["/app/public/" + p] = readFileSync("../web/dist/" + p, "utf8");
writeFileSync("dist/public.json", JSON.stringify(files));
copyFileSync(import.meta.resolve("@phi-ag/argon2/argon2.wasm").replace("file://", ""), "dist/argon2.wasm");
// Keep one dispatch implementation. Replace only the Bun boot sequence and
// listener. The input snapshot has already completed first-run migrations.
function adapter(path) {
  let src = readFileSync(path, "utf8");
  function splice(a, b, replacement) {
    const i = src.indexOf(a),
      j = b ? src.indexOf(b, i) : src.length;
    if (i < 0 || j <= i || src.lastIndexOf(a) !== i) throw Error("Review server adapter: " + a);
    src = src.slice(0, i) + replacement + "\n" + src.slice(j);
  }
  splice(
    "const RUNNER_ROOT",
    "const MAX_BODY_BYTES",
    `export function createShop(sqlite:Database) {
 const PUBLIC_DIR="/app/public";
 const DB_PATH="/data/app.db";
 const RELEASE_ID="cf-stage";`,
  );
  splice('requireStartable("server");', "const db = drizzle(sqlite);", 'requireStartable("server");');
  splice("try { initHostedShop(ctx);", "const INTERNAL_ONLY_ACTIONS", "");
  splice("setInterval(() => notePauseState", "const MAINTENANCE_HTML", "");
  splice("const server = Bun.serve", "async function answerRequest", "");
  splice(
    "console.log(\n  `qzhan listening",
    null,
    `return {
 fetch:async(req:Request)=>withSecurityHeaders(await answerRequest(req)),
 pause:()=>notePauseState(ctx), heartbeat:()=>checkMonitorHeartbeat(ctx)
 };}`,
  );
  return src;
}
await build({
  entryPoints: ["worker.ts"],
  outfile: "dist/index.mjs",
  bundle: true,
  minify: true,
  platform: "neutral",
  mainFields: ["module", "main"],
  conditions: ["worker", "import", "node"],
  format: "esm",
  target: "es2022",
  external: ["node:crypto", "cloudflare:*"],
  define: { "self.location.href": "undefined", QZHAN_CLOUD: "true", "import.meta.dir": '"/app/server/dist"' },
  inject: [resolve("bun.ts")],
  alias: {
    "qz-portable": resolve("portable.ts"),
    crypto: "node:crypto",
    "bun:sqlite": resolve("sqlite.ts"),
    "@hatch/space-sdk": resolve("../server/src/space-sdk.ts"),
  },
  plugins: [
    {
      name: "shop",
      setup(b) {
        b.onLoad({ filter: /server\/src\/server\.ts$/ }, ({ path }) => ({
          contents: adapter(path),
          loader: "ts",
        }));
        b.onLoad({ filter: /server\/src\/(jobs\/backup|modules\/(shop_import|faka_import))\.ts$/ }, adaptDisk);
        b.onResolve({ filter: /^node:/ }, ({ path, importer }) =>
          /^node:fs(\/promises)?$/.test(path) && importer.includes("/server/src/")
            ? { path: resolve("fs.ts") }
            : { path, external: true },
        );
        b.onResolve({ filter: /\.wasm$/ }, ({ path }) => ({ path: "./" + basename(path), external: true }));
      },
    },
  ],
});
