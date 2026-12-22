// Run with Node 24 after build.mjs. Tests use only an in-memory Durable Object.
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { resolve } from "node:path";
const { outputFiles } = await build({
  stdin: {
    resolveDir: import.meta.dirname,
    contents: `
    import Database from "./sqlite";
    import * as fs from "./fs";
    import { listDirectories, tarFilesToFile, untar } from "../server/src/jobs/tar";
    export class TestShop {
      constructor(state) { this.db = new Database(state.storage); }
      fetch() { return fs.scope.run(this.db, async () => {
        let count = 0;
        const check = (ok, label) => { if (!ok) throw Error(label); count++; };
        this.db.exec("CREATE TABLE cloud_files(path TEXT,part INTEGER,bytes BLOB,PRIMARY KEY(path,part))");
        const root = "/app/public";
        const dirs = ["logos", "agent-logos", "payment-assets", "agent-assets", "activity-assets", "content-assets", "agent-qr"];
        const image = Buffer.alloc(524289, 77);
        for (const dir of dirs) {
          const folder = root + "/" + dir;
          await fs.mkdir(folder, { recursive: true });
          check(fs.readdirSync(folder).length === 0, "empty " + dir);
          await fs.writeFile(folder + "/test.png", image);
          check(fs.readFileSync("/data/uploads/" + dir + "/test.png").equals(image), dir);
        }
        check(dirs.every(d => fs.readdirSync(root).includes(d)), "public listing");
        this.db.run("INSERT INTO cloud_files VALUES(?,0,?)", "/data/uploads/content-assets/legacy/x.jpg", Buffer.from("old"));
        check(fs.readFileSync(root+"/content-assets/legacy/x.jpg","utf8") === "old" && fs.readdirSync(root+"/content-assets/legacy")[0] === "x.jpg", "legacy");
        await fs.unlink(root+"/content-assets/legacy/x.jpg");
        const logo = root + "/logos/test.png";
        let code = "";
        try { fs.writeFileSync(logo, "oops", {flag:"wx"}); } catch(e) { code = e.code; }
        check(code === "EEXIST" && fs.lstatSync(logo).size === image.length, "exclusive");
        fs.writeFileSync("/data/agent-docs/private", "private");
        check(!fs.existsSync(root + "/agent-docs/private"), "private");
        fs.writeFileSync("/data/state.tmp", "ok");
        fs.renameSync("/data/state.tmp", "/data/state");
        fs.appendFileSync("/data/state", "!");
        check(fs.readFileSync("/data/state","utf8") === "ok!", "rename");
        const list = listDirectories(root, dirs);
        check(list.files.length === 7 && list.bytes === 7 * image.length, "list");
        const tar = "/tmp/archive.tar";
        check(tarFilesToFile(list.files, tar).files === 7, "tar");
        const files = untar(fs.readFileSync(tar));
        check(files.length === 7 && files.every(f => Buffer.from(f.body).equals(image)), "untar");
        fs.rmSync(tar);
        await fs.unlink(logo);
        check(!fs.existsSync(logo), "unlink");
        fs.rmSync(root + "/agent-logos", {recursive:true});
        check(!fs.existsSync(root + "/agent-logos"), "recursive");
        return Response.json({count});
      }); }
    }
    export default {fetch(req, env) {return env.DB.get(env.DB.idFromName("unit")).fetch(req);}};
  `,
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  external: ["node:*"],
  plugins: [
    {
      name: "shop",
      setup(b) {
        b.onResolve({ filter: /^node:fs$/ }, ({ importer }) =>
          importer.endsWith("/jobs/tar.ts") ? { path: resolve(import.meta.dirname, "fs.ts") } : undefined,
        );
      },
    },
  ],
});
const mf = new Miniflare(
  convertV4MiniflareOptions({
    name: "test",
    compatibilityDate: "2026-04-07",
    compatibilityFlags: ["nodejs_compat"],
    modules: true,
    script: outputFiles[0].text,
    durableObjects: { DB: { className: "TestShop", useSQLite: true } },
  }),
);
try {
  const response = await mf.dispatchFetch("http://localhost/");
  const raw = await response.text();
  if (!response.ok || JSON.parse(raw).count !== 24) throw Error(raw);
  console.log("Cloud file roundtrip: 24/24");
} finally {
  await mf.dispose();
}
