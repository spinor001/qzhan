import { createHash } from "node:crypto";
import { password } from "./password";
import { readFileSync } from "./fs";
export const Bun = {
  password,
  CryptoHasher: class {
    constructor(name: string) {
      return createHash(name);
    }
  },
  file: (path: string) => new Blob([readFileSync(path)]),
  sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  hash: {
    crc32(bytes: Uint8Array) {
      let crc = -1;
      for (const byte of bytes) {
        crc ^= byte;
        for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
      return ~crc >>> 0;
    },
  },
};
