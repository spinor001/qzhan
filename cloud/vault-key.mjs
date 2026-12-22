import { generateKeyPairSync, createPublicKey } from "node:crypto";
import { existsSync, writeFileSync, readFileSync } from "node:fs";
const root = process.argv.includes("--live") ? "./" : "dist/";
const path = root + "vault-private.pem";
const secrets = root + "stage-secrets.json";
const env = JSON.parse(readFileSync(secrets));
if (!existsSync(path)) {
  if (env.VAULT_PUBLIC_KEY) throw Error("Missing existing vault private key");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
  writeFileSync(path, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
}
const key = createPublicKey(readFileSync(path)).export({ type: "spki", format: "pem" });
if (env.VAULT_PUBLIC_KEY && env.VAULT_PUBLIC_KEY !== key) throw Error("Vault key mismatch");
env.VAULT_PUBLIC_KEY = key;
writeFileSync(secrets, JSON.stringify(env), { mode: 0o600 });
