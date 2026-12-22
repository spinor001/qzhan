// Run from cloud/ with Bun on PATH: node password-test.mjs.
// Harness uses Miniflare in process. There is no deployed test route.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const bun = (source, data) =>
  JSON.parse(execFileSync("bun", ["-e", source], { input: JSON.stringify(data), encoding: "utf8" }));
const value = "roundtrip-验证-12345";
const hashes = bun(
  `const v=await Bun.stdin.json(); console.log(JSON.stringify([await Bun.password.hash(v),await Bun.password.hash(v,'bcrypt')]))`,
  value,
);
const { outputFiles } = await build({
  stdin: {
    contents: `
    import { password } from './password.ts';
    export default {
      async fetch(req) {
        const [value, hashes] = await req.json();
        const results = [];
        for(const hash of hashes) results.push([await password.verify(value, hash), await password.verify(value+'x', hash)]);
        return Response.json({results, generated: await password.hash(value)});
      }
    }
  `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  format: "esm",
  write: false,
  plugins: [
    {
      name: "wasm",
      setup(b) {
        b.onResolve({ filter: /argon2\.wasm$/ }, () => ({ path: "./argon2.wasm", external: true }));
      },
    },
  ],
});
const mf = new Miniflare(
  convertV4MiniflareOptions({
    compatibilityDate: "2026-04-07",
    modules: [
      { type: "ESModule", path: "test.js", contents: outputFiles[0].text },
      {
        type: "CompiledWasm",
        path: "argon2.wasm",
        contents: readFileSync(createRequire(import.meta.url).resolve("@phi-ag/argon2/argon2.wasm")),
      },
    ],
  }),
);
try {
  await mf.ready;
  const start = performance.now();
  const response = await mf.dispatchFetch("https://local.test/", {
    method: "POST",
    body: JSON.stringify([value, hashes]),
  });
  const { results, generated } = await response.json();
  const elapsed = Math.round(performance.now() - start);
  assert.deepEqual(results, [
    [true, false],
    [true, false],
  ]);
  assert.ok(generated.startsWith("$argon2id$v=19$m=65536,t=2,p=1$"));
  assert.equal(
    bun(`const [v,h]=await Bun.stdin.json(); console.log(await Bun.password.verify(v,h))`, [value, generated]),
    true,
  );
  console.log(
    "Bun ↔ workerd Argon2id, Bun → workerd bcrypt, wrong password rejection passed (" +
      elapsed +
      " ms for five workerd operations)",
  );
} finally {
  await mf.dispose();
}
