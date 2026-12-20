import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { parseKeyRef } from "@charthouse/core/signatures";

const MAX_KEY_BYTES = 16 * 1024;
const PUBLIC_KEY = /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----$/;

/**
 * Key signers' public keys (signatures.ts): a key signer names a Kubernetes secret (`<namespace>/<secret>[:<key>]`,
 * default key cosign.pub) that is mounted into the API at `<dir>/<secret>/<key>`. The key is read per verification
 * and passed to the scanner; it's never stored. Only a PEM public key is returned: anything else (a private key,
 * garbage, a file too big) reads as not mounted.
 */
export function signatureKeyReader(dir: string) {
  return async (keyRef: string): Promise<string | null> => {
    const ref = parseKeyRef(keyRef);
    if (!ref) return null;
    try {
      const raw = await readFile(join(dir, ref.name, ref.key), "utf8");
      if (raw.length > MAX_KEY_BYTES) return null;
      const pem = raw.replace(/\r\n/g, "\n").trim();
      return PUBLIC_KEY.test(pem) ? `${pem}\n` : null;
    } catch {
      return null;
    }
  };
}
