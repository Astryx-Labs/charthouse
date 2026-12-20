/**
 * The hub's command signing key (direct-driver deliveries, AGENTS.md): an
 * Ed25519 private key read from a mounted secret and kept in memory only.
 * Agents get the public half at install (COMMAND_PUBLIC_KEY).
 *
 * - COMMAND_SIGNING_KEY_FILE set: the file is re-read when it changes (mtime or
 *   size; checked at most every few seconds), like the GitHub App key, so a
 *   rotated or late-mounted secret takes effect without a restart. Missing,
 *   unreadable or not an Ed25519 key: a clear warning, and signing is off until
 *   it's fixed. The API never crashes over it.
 * - Not set, production: signing is off.
 * - Not set, elsewhere: a dev key is generated into .dev/command-signing-key.pem
 *   (and reused) so local direct delivery works; it's logged as a dev key.
 *
 * With signing off, direct-driver deliveries are held at delivery ("command
 * signing key not configured", packages/domain/src/commands.ts) and agents'
 * leases get 503: nothing unsigned ever reaches a cluster.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { generateSigningKey } from "@charthouse/core/commands";
import { commands, type CommandSigner } from "@charthouse/domain";

/** Bigger than any PEM private key: refuse to read it. */
const MAX_KEY_BYTES = 16 * 1024;
/** How often the key file is stat'ed at most (each lease and RPC asks for the signer). */
const CHECK_EVERY_MS = 5_000;

export type SigningKeyState = { state: "ok" | "missing" | "unreadable" | "invalid" | "off" | "dev"; message: string };

/** The current signer, re-read when the key file changes; null while signing is off. */
export type CommandSignerSource = { current(): CommandSigner | null; status(): SigningKeyState };

type Fs = { stat(path: string): { mtimeMs: number; size: number }; read(path: string): string };
const nodeFs: Fs = { stat: (p) => statSync(p), read: (p) => readFileSync(p, "utf8") };

export function commandSignerSource(
  env: { COMMAND_SIGNING_KEY_FILE?: string; NODE_ENV: string },
  opts: { devDir?: string; log?: (msg: string) => void; fs?: Fs; now?: () => number; checkEveryMs?: number } = {},
): CommandSignerSource {
  const log = opts.log ?? ((m: string) => console.log(m));
  const path = env.COMMAND_SIGNING_KEY_FILE;
  if (!path) {
    if (env.NODE_ENV === "production") {
      log("[api] COMMAND_SIGNING_KEY_FILE is not set: direct-driver commands can't be signed, so direct deliveries are held (command signing key not configured)");
      const off: SigningKeyState = { state: "off", message: "COMMAND_SIGNING_KEY_FILE is not set" };
      return { current: () => null, status: () => off };
    }
    const file = join(opts.devDir ?? join(process.cwd(), ".dev"), "command-signing-key.pem");
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, generateSigningKey().privateKeyPem, { mode: 0o600 });
    }
    const signer = commands.commandSigner(readFileSync(file, "utf8"));
    log(`[api] using a DEV command signing key ${signer.keyId} from ${file} (development only; set COMMAND_SIGNING_KEY_FILE in production)`);
    const dev: SigningKeyState = { state: "dev", message: `dev key ${signer.keyId}` };
    return { current: () => signer, status: () => dev };
  }

  const fs = opts.fs ?? nodeFs;
  const now = opts.now ?? Date.now;
  const every = opts.checkEveryMs ?? CHECK_EVERY_MS;
  let signer: CommandSigner | null = null;
  let state: SigningKeyState = { state: "missing", message: "" };
  let seen: { mtimeMs: number; size: number } | null = null;
  let checkedAt = -Infinity;

  const set = (next: SigningKeyState, s: CommandSigner | null) => {
    const changed = next.state !== state.state || next.message !== state.message;
    state = next;
    signer = s;
    if (!changed) return;
    if (next.state === "ok") log(`[api] command signing key ${s!.keyId} loaded from ${path}`);
    else log(`[api] WARNING: ${next.message}. Direct-driver commands can't be signed, so direct deliveries are held (command signing key not configured) until it's fixed; the API keeps running and picks the key up when the file appears or changes`);
  };

  const check = () => {
    checkedAt = now();
    let st: { mtimeMs: number; size: number };
    try {
      st = fs.stat(path);
    } catch (err) {
      seen = null;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") set({ state: "missing", message: `No command signing key at ${path} (COMMAND_SIGNING_KEY_FILE): mount the charthouse-command-signing secret there` }, null);
      else set({ state: "unreadable", message: `Can't read the command signing key at ${path}: ${(err as Error).message}` }, null);
      return;
    }
    if (seen && seen.mtimeMs === st.mtimeMs && seen.size === st.size) return;
    seen = { mtimeMs: st.mtimeMs, size: st.size };
    if (st.size > MAX_KEY_BYTES) return set({ state: "invalid", message: `${path} is larger than a private key` }, null);
    let pem: string;
    try {
      pem = fs.read(path);
    } catch (err) {
      seen = null;
      return set({ state: "unreadable", message: `Can't read the command signing key at ${path}: ${(err as Error).message}` }, null);
    }
    try {
      const s = commands.commandSigner(pem);
      set({ state: "ok", message: `key ${s.keyId}` }, s);
    } catch (err) {
      set({ state: "invalid", message: `The command signing key at ${path} isn't an Ed25519 private key in PEM: ${(err as Error).message}` }, null);
    }
  };

  check();
  return {
    current() {
      if (now() - checkedAt >= every) check();
      return signer;
    },
    status() {
      if (now() - checkedAt >= every) check();
      return state;
    },
  };
}

/** The signer as it is right now (one read, no reloading); kept for scripts and tests. */
export function loadCommandSigner(env: { COMMAND_SIGNING_KEY_FILE?: string; NODE_ENV: string }, opts: { devDir?: string; log?: (msg: string) => void } = {}): CommandSigner | null {
  return commandSignerSource(env, opts).current();
}
