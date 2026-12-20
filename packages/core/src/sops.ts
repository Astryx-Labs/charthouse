/**
 * SOPS (github.com/getsops/sops) documents encrypted to age recipients, in
 * pure TypeScript: the browser encrypts chart secrets with this, the spoke
 * agent decrypts them in-cluster, and the hub only ever validates ciphertext.
 * Charthouse's servers never hold an age private key.
 *
 * The format, as sops 3.x writes it (and reads it back):
 * - a random 32-byte data key;
 * - every leaf selected for encryption becomes
 *   `ENC[AES256_GCM,data:<b64>,iv:<b64>,tag:<b64>,type:<str|int|float|bool>]`:
 *   AES-256-GCM with a 32-byte IV, the additional data being the leaf's key
 *   path joined with ":" plus a trailing ":" (list items don't add to the path);
 * - the MAC: SHA-512 over every leaf's plaintext (strings as-is, ints/floats
 *   formatted like Go, booleans "True"/"False"), in document order, as upper-case
 *   hex, then encrypted like a leaf with the `lastmodified` timestamp (RFC 3339)
 *   as additional data;
 * - a `sops` block: one `age` entry per recipient whose `enc` is the data key
 *   age-encrypted (armored) to that recipient, `lastmodified`, `mac`, the
 *   encryption selector (`encrypted_regex` or `unencrypted_suffix`), `version`.
 *
 * Only YAML maps with string keys that aren't integer-like are supported (JS
 * object key order must equal document order); comments are not kept.
 */
import { armor, Decrypter, Encrypter } from "age-encryption";
import { Document, isScalar, parse } from "yaml";

export const SOPS_VERSION = "3.9.0";
/** What Kubernetes Secret manifests use: only data/stringData is encrypted; apiVersion, kind and metadata stay readable. */
export const SECRET_ENCRYPTED_REGEX = "^(data|stringData)$";

/** X25519 age recipients (age1 + 58 bech32 characters): what sops and Flux accept. */
const AGE_RECIPIENT = /^age1[02-9ac-hj-np-z]{58}$/;
const AGE_IDENTITY = /^AGE-SECRET-KEY-1[02-9AC-HJ-NP-Z]{58}$/;
const ENC = /^ENC\[AES256_GCM,data:([A-Za-z0-9+/=]*),iv:([A-Za-z0-9+/=]+),tag:([A-Za-z0-9+/=]+),type:(str|int|float|bool|bytes)\]$/;

export const isAgeRecipient = (s: string) => AGE_RECIPIENT.test(s.trim());
export const isAgeIdentity = (s: string) => AGE_IDENTITY.test(s.trim());
export const isEncryptedValue = (v: unknown) => typeof v === "string" && ENC.test(v);

type Tree = Record<string, unknown>;
const isMap = (v: unknown): v is Tree => !!v && typeof v === "object" && !Array.isArray(v);

// ---------------------------------------------------------------------------
// Bytes

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder("utf-8", { fatal: true });

function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const hexUpper = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const ab = (u: Uint8Array) => u.slice().buffer as ArrayBuffer;

type Leaf = string | number | boolean;

/** A leaf as sops stringifies it for the MAC and for encryption. */
function leafBytes(v: Leaf): { bytes: Uint8Array; type: "str" | "int" | "float" | "bool" } {
  if (typeof v === "string") return { bytes: utf8.encode(v), type: "str" };
  if (typeof v === "boolean") return { bytes: utf8.encode(v ? "True" : "False"), type: "bool" };
  if (Number.isInteger(v)) return { bytes: utf8.encode(String(v)), type: "int" };
  return { bytes: utf8.encode(goFloat(v)), type: "float" };
}

/** strconv.FormatFloat(f, 'f', -1, 64): shortest representation, never exponent notation. */
function goFloat(f: number): string {
  const s = String(f);
  if (!/e/i.test(s)) return s;
  return f.toFixed(20).replace(/0+$/, "").replace(/\.$/, "");
}

function fromLeafBytes(bytes: Uint8Array, type: string): Leaf {
  const s = fromUtf8.decode(bytes);
  if (type === "int") return Number.parseInt(s, 10);
  if (type === "float") return Number.parseFloat(s);
  if (type === "bool") return s.toLowerCase() === "true";
  return s;
}

async function aesKey(dataKey: Uint8Array) {
  return crypto.subtle.importKey("raw", ab(dataKey), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function encryptLeaf(v: Leaf, key: CryptoKey, aad: string): Promise<string> {
  const { bytes, type } = leafBytes(v);
  if (type === "str" && bytes.length === 0) return ""; // sops leaves empty strings as they are
  const iv = random(32);
  const out = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: ab(iv), additionalData: ab(utf8.encode(aad)), tagLength: 128 }, key, ab(bytes)));
  return `ENC[AES256_GCM,data:${b64(out.subarray(0, out.length - 16))},iv:${b64(iv)},tag:${b64(out.subarray(out.length - 16))},type:${type}]`;
}

async function decryptLeaf(v: string, key: CryptoKey, aad: string): Promise<Leaf> {
  if (v === "") return "";
  const m = ENC.exec(v);
  if (!m) throw new Error(`Not a sops-encrypted value at ${aad || "(mac)"}`);
  const [, data, iv, tag, type] = m;
  const sealed = new Uint8Array([...unb64(data!), ...unb64(tag!)]);
  let plain: Uint8Array;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: ab(unb64(iv!)), additionalData: ab(utf8.encode(aad)), tagLength: 128 }, key, ab(sealed)));
  } catch {
    throw new Error(`Can't decrypt the value at ${aad || "(mac)"}: wrong key or tampered`);
  }
  return fromLeafBytes(plain, type!);
}

// ---------------------------------------------------------------------------
// Tree walk (document order; list items keep their parent's path)

type Selector = { encryptedRegex?: string; unencryptedSuffix?: string };

function selected(path: string[], sel: Selector): boolean {
  if (sel.encryptedRegex) {
    const re = new RegExp(sel.encryptedRegex);
    return path.some((p) => re.test(p));
  }
  const suffix = sel.unencryptedSuffix ?? "_unencrypted";
  return !path.some((p) => p.endsWith(suffix));
}

async function walk(node: unknown, path: string[], onLeaf: (v: Leaf, path: string[]) => Promise<unknown>): Promise<unknown> {
  if (Array.isArray(node)) {
    const out: unknown[] = [];
    for (const item of node) out.push(await walk(item, path, onLeaf));
    return out;
  }
  if (isMap(node)) {
    const out: Tree = {};
    for (const [k, v] of Object.entries(node)) {
      if (/^(0|[1-9]\d*)$/.test(k)) throw new Error(`Integer-like key ${JSON.stringify(k)} isn't supported`);
      out[k] = await walk(v, [...path, k], onLeaf);
    }
    return out;
  }
  if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") return onLeaf(node, path);
  return node; // null: left alone, not part of the MAC
}

const aadOf = (path: string[]) => `${path.join(":")}:`;
const rfc3339 = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

// ---------------------------------------------------------------------------
// Encrypt / decrypt

export type SopsAgeEntry = { recipient: string; enc: string };
export type SopsMetadata = {
  age: SopsAgeEntry[];
  lastmodified: string;
  mac: string;
  encrypted_regex?: string;
  unencrypted_suffix?: string;
  version: string;
};

export type EncryptOptions = {
  /** age public keys (age1…); at least one. */
  recipients: string[];
  /** Encrypt only leaves under a key matching this (e.g. SECRET_ENCRYPTED_REGEX); default: every leaf except `*_unencrypted`. */
  encryptedRegex?: string;
  now?: Date;
};

/** Encrypt a values tree into a sops YAML document. */
export async function encryptSops(tree: Tree, opts: EncryptOptions): Promise<string> {
  const recipients = [...new Set(opts.recipients.map((r) => r.trim()))];
  if (!recipients.length) throw new Error("At least one age recipient is needed");
  for (const r of recipients) if (!isAgeRecipient(r)) throw new Error(`Not an age public key: ${r.slice(0, 12)}…`);
  if ("sops" in tree) throw new Error("The document already has a sops block");

  const dataKey = random(32);
  const key = await aesKey(dataKey);
  const sel: Selector = opts.encryptedRegex ? { encryptedRegex: opts.encryptedRegex } : { unencryptedSuffix: "_unencrypted" };
  const hashed: Uint8Array[] = [];
  const encrypted = (await walk(tree, [], async (v, path) => {
    hashed.push(leafBytes(v).bytes);
    return selected(path, sel) ? encryptLeaf(v, key, aadOf(path)) : v;
  })) as Tree;

  const lastmodified = rfc3339(opts.now ?? new Date());
  const mac = await encryptLeaf(await macOf(hashed), key, lastmodified);
  const age: SopsAgeEntry[] = [];
  for (const r of recipients) {
    const e = new Encrypter();
    e.addRecipient(r);
    age.push({ recipient: r, enc: armor.encode(await e.encrypt(dataKey)) });
  }
  const sops: SopsMetadata = {
    age,
    lastmodified,
    mac,
    ...(opts.encryptedRegex ? { encrypted_regex: opts.encryptedRegex } : { unencrypted_suffix: "_unencrypted" }),
    version: SOPS_VERSION,
  };
  const out = new Document({ ...encrypted, sops });
  // sops reads an unquoted timestamp as a YAML time and refuses it: keep it a string.
  const lm = out.getIn(["sops", "lastmodified"], true);
  if (isScalar(lm)) lm.type = "QUOTE_DOUBLE";
  return out.toString({ lineWidth: 0 });
}

async function macOf(parts: Uint8Array[]): Promise<string> {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  return hexUpper(new Uint8Array(await crypto.subtle.digest("SHA-512", ab(all))));
}

function splitDocument(doc: string | Tree): { body: Tree; meta: SopsMetadata } {
  const parsed = typeof doc === "string" ? (parse(doc) as unknown) : doc;
  if (!isMap(parsed) || !isMap(parsed.sops)) throw new Error("Not a sops document (no sops block)");
  const { sops, ...body } = parsed;
  return { body, meta: sops as unknown as SopsMetadata };
}

/**
 * Decrypt a sops document with age identities (AGE-SECRET-KEY-1…) and verify
 * its MAC. For the spoke agent (in-cluster) and the browser editor; never run
 * on the hub.
 */
export async function decryptSops(doc: string | Tree, identities: string[]): Promise<Tree> {
  const { body, meta } = splitDocument(doc);
  const ids = identities.map((i) => i.trim()).filter(Boolean);
  if (!ids.length) throw new Error("No age identity given");
  for (const i of ids) if (!isAgeIdentity(i)) throw new Error("Not an age identity (AGE-SECRET-KEY-1…)");

  let dataKey: Uint8Array | null = null;
  for (const entry of meta.age ?? []) {
    try {
      const d = new Decrypter();
      for (const i of ids) d.addIdentity(i);
      dataKey = await d.decrypt(armor.decode(entry.enc));
      break;
    } catch {
      // not for this identity: try the next entry
    }
  }
  if (!dataKey) throw new Error("None of the given age identities is a recipient of this document");
  if (dataKey.length !== 32) throw new Error("The data key isn't 32 bytes");
  const key = await aesKey(dataKey);
  const sel: Selector = meta.encrypted_regex ? { encryptedRegex: meta.encrypted_regex } : { unencryptedSuffix: meta.unencrypted_suffix ?? "_unencrypted" };

  const hashed: Uint8Array[] = [];
  const plain = (await walk(body, [], async (v, path) => {
    const out = selected(path, sel) && typeof v === "string" ? await decryptLeaf(v, key, aadOf(path)) : v;
    hashed.push(leafBytes(out).bytes);
    return out;
  })) as Tree;

  const expected = await decryptLeaf(meta.mac, key, meta.lastmodified);
  if (expected !== (await macOf(hashed))) throw new Error("MAC mismatch: the document was modified after encryption");
  return plain;
}

// ---------------------------------------------------------------------------
// Validation (the hub: ciphertext only, never a key)

export type SopsCheck = { ok: boolean; problems: string[]; recipients: string[]; lastModified: string | null };

/**
 * Is this a well-formed sops document encrypted to age, with every selected
 * leaf encrypted? Doesn't (can't) verify the MAC: that needs the data key.
 */
export function checkSopsDocument(doc: string | Tree): SopsCheck {
  const problems: string[] = [];
  let body: Tree;
  let meta: SopsMetadata;
  try {
    ({ body, meta } = splitDocument(doc));
  } catch (err) {
    return { ok: false, problems: [(err as Error).message], recipients: [], lastModified: null };
  }
  const age = Array.isArray(meta.age) ? meta.age : [];
  if (!age.length) problems.push("sops.age: no age recipients");
  for (const e of age) {
    if (!isMap(e) || typeof e.recipient !== "string" || !isAgeRecipient(e.recipient)) problems.push("sops.age: a recipient isn't an age public key");
    else if (typeof e.enc !== "string" || !e.enc.includes("-----BEGIN AGE ENCRYPTED FILE-----")) problems.push(`sops.age: no encrypted data key for ${e.recipient}`);
  }
  const extraKeys = ["kms", "gcp_kms", "azure_kv", "hc_vault", "pgp"].filter((k) => Array.isArray((meta as Record<string, unknown>)[k]) && ((meta as Record<string, unknown>)[k] as unknown[]).length);
  if (extraKeys.length) problems.push(`sops: only age is supported (found ${extraKeys.join(", ")})`);
  if (typeof meta.lastmodified !== "string" || Number.isNaN(Date.parse(meta.lastmodified))) problems.push("sops.lastmodified missing");
  if (!isEncryptedValue(meta.mac)) problems.push("sops.mac missing or not encrypted");
  if (typeof meta.version !== "string") problems.push("sops.version missing");
  if (meta.encrypted_regex !== undefined && typeof meta.encrypted_regex !== "string") problems.push("sops.encrypted_regex isn't a string");

  const sel: Selector = meta.encrypted_regex ? { encryptedRegex: meta.encrypted_regex } : { unencryptedSuffix: meta.unencrypted_suffix ?? "_unencrypted" };
  let encryptedLeaves = 0;
  const visit = (node: unknown, path: string[]) => {
    if (Array.isArray(node)) node.forEach((n) => visit(n, path));
    else if (isMap(node)) for (const [k, v] of Object.entries(node)) visit(v, [...path, k]);
    else if (node !== null && node !== undefined && selected(path, sel)) {
      if (isEncryptedValue(node)) encryptedLeaves++;
      else problems.push(`${path.join(".")}: plaintext where sops encrypts`);
    }
  };
  try {
    visit(body, []);
  } catch (err) {
    problems.push((err as Error).message);
  }
  if (!encryptedLeaves && !problems.length) problems.push("Nothing is encrypted");
  return { ok: problems.length === 0, problems, recipients: age.filter((e) => isMap(e) && typeof e.recipient === "string").map((e) => e.recipient), lastModified: typeof meta.lastmodified === "string" ? meta.lastmodified : null };
}

// ---------------------------------------------------------------------------
// Kubernetes Secret manifests

/** Secret data keys: what Kubernetes allows, and dotted value paths (auth.password) fit. */
export const SECRET_KEY = /^[-._a-zA-Z0-9]{1,253}$/;
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** The plaintext Secret manifest (before encryption, or after in-cluster decryption). */
export function secretManifest(input: { name: string; namespace: string; values: Record<string, string>; labels?: Record<string, string> }) {
  if (!DNS_SUBDOMAIN.test(input.name)) throw new Error(`Not a valid Secret name: ${input.name}`);
  if (!DNS_LABEL.test(input.namespace)) throw new Error(`Not a valid namespace: ${input.namespace}`);
  const keys = Object.keys(input.values).sort();
  for (const k of keys) if (!SECRET_KEY.test(k)) throw new Error(`Not a valid Secret key: ${k}`);
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: input.name, namespace: input.namespace, labels: { "app.kubernetes.io/managed-by": "charthouse", ...input.labels } },
    type: "Opaque",
    stringData: Object.fromEntries(keys.map((k) => [k, input.values[k]!])),
  };
}

/** A SOPS-encrypted Secret manifest: only stringData is encrypted, so Flux and Charthouse can read its name and keys. */
export async function encryptSecretManifest(input: { name: string; namespace: string; values: Record<string, string>; recipients: string[]; labels?: Record<string, string>; now?: Date }): Promise<string> {
  for (const [k, v] of Object.entries(input.values)) if (typeof v !== "string" || !v) throw new Error(`${k}: a secret value can't be empty`);
  return encryptSops(secretManifest(input), { recipients: input.recipients, encryptedRegex: SECRET_ENCRYPTED_REGEX, now: input.now });
}

export type SecretDocumentCheck = SopsCheck & { name: string | null; namespace: string | null; keys: string[] };

/** What the hub accepts: a v1 Secret, stringData only, every value sops-encrypted to age recipients. */
export function checkSecretDocument(doc: string): SecretDocumentCheck {
  let parsed: unknown;
  try {
    parsed = parse(doc);
  } catch (err) {
    return { ok: false, problems: [`Not valid YAML: ${(err as Error).message.split("\n")[0]}`], recipients: [], lastModified: null, name: null, namespace: null, keys: [] };
  }
  const base = checkSopsDocument(isMap(parsed) ? parsed : {});
  const problems = [...base.problems];
  const m = isMap(parsed) ? parsed : {};
  const meta = isMap(m.metadata) ? m.metadata : {};
  if (m.apiVersion !== "v1" || m.kind !== "Secret") problems.push("Must be a v1 Secret manifest");
  if (m.data !== undefined) problems.push("Use stringData, not data");
  const sopsMeta = isMap(m.sops) ? m.sops : {};
  if (sopsMeta.encrypted_regex !== SECRET_ENCRYPTED_REGEX) problems.push(`sops.encrypted_regex must be ${SECRET_ENCRYPTED_REGEX}`);
  const stringData = isMap(m.stringData) ? m.stringData : null;
  if (!stringData || !Object.keys(stringData).length) problems.push("stringData has no keys");
  const keys = stringData ? Object.keys(stringData) : [];
  for (const [k, v] of Object.entries(stringData ?? {})) {
    if (!SECRET_KEY.test(k)) problems.push(`${k}: not a valid Secret key`);
    if (!isEncryptedValue(v)) problems.push(`stringData.${k}: not encrypted`);
  }
  const name = typeof meta.name === "string" ? meta.name : null;
  const namespace = typeof meta.namespace === "string" ? meta.namespace : null;
  if (!name || !DNS_SUBDOMAIN.test(name)) problems.push("metadata.name missing or invalid");
  if (!namespace || !DNS_LABEL.test(namespace)) problems.push("metadata.namespace missing or invalid");
  return { ...base, ok: problems.length === 0, problems: [...new Set(problems)], name, namespace, keys: keys.sort() };
}
