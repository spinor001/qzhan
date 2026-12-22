import Argon2, { Argon2Type, Argon2Version } from "@phi-ag/argon2";
// @ts-ignore Wrangler imports .wasm files as precompiled WebAssembly.Module objects.
import wasm from "@phi-ag/argon2/argon2.wasm";
import { compareSync, truncates } from "bcryptjs";

// Only called in the Durable Object. A Worker Free HTTP handler has too
// little CPU time for the shop's password policy. One synchronous instance
// per isolate avoids allocating another 64 MiB on each request.
let instance: Argon2 | undefined;
function argon() {
  return (instance ??= new Argon2(new WebAssembly.Instance(wasm)));
}

export const password = {
  async hash(value: string): Promise<string> {
    if (typeof value !== "string" || !value.length) throw new Error("Password required");
    return argon().hash(value, {
      type: Argon2Type.Argon2id,
      version: Argon2Version.Version13,
      memoryCost: 65536,
      timeCost: 2,
      parallelism: 1,
      hashLength: 32,
      salt: crypto.getRandomValues(new Uint8Array(32)),
    }).encoded;
  },

  async verify(value: string, encoded: string): Promise<boolean> {
    if (!value || typeof value !== "string" || typeof encoded !== "string") return false;
    // Bound resource use for records from imported databases.
    const match =
      /^\$argon2id\$v=19\$m=(\d{1,5}),t=(\d{1,2}),p=(\d{1,2})\$[A-Za-z0-9+/]{11,128}\$[A-Za-z0-9+/]{6,128}$/.exec(
        encoded,
      );
    if (match) {
      if (+match[1]! > 65536 || +match[2]! > 10 || +match[3]! > 8) return false;
      return argon().tryVerify(encoded, value, Argon2Type.Argon2id).success;
    }
    // Bun can prehash overlength bcrypt passwords. Never silently truncate.
    if (!/^\$2[aby]\$(0[4-9]|1[0-4])\$[./A-Za-z0-9]{53}$/.test(encoded) || truncates(value)) return false;
    return compareSync(value, encoded);
  },
};
