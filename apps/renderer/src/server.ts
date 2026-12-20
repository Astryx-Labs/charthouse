/**
 * HTTP surface of the renderer (called only by the API, over the cluster network):
 *
 *   GET  /health   liveness
 *   POST /render   Authorization: Bearer <RENDERER_TOKEN>
 *                  { archive (base64 .tgz), release: { name, namespace }, values (YAML),
 *                    capabilities: { kubeVersion?, apiVersions[] } }
 *               →  { manifests: [{ apiVersion, kind, name, namespace }], yaml, yamlTruncated,
 *                    errors: string[], failure?: "helm" | "timeout" | "output_limit" | "spawn" | "invalid_output", durationMs }
 *
 *   POST /lint     same auth, body and limits as /render (capabilities.apiVersions is ignored: helm lint
 *                  has no such flag); runs `helm lint` on the packaged chart with those values
 *               →  { messages: [{ severity: "error" | "warning" | "info", path, message }], errors: string[],
 *                    failure?: "helm" | "timeout" | "output_limit" | "spawn", durationMs }
 *
 * A chart that fails to render is a 200 with `errors` and `failure`; lint findings are a 200 with
 * `messages` (an [ERROR] among them is a chart problem, not a failed run). Protocol problems are 4xx, a
 * full queue is 503. Both endpoints share one concurrency limiter.
 */
import { createHash, timingSafeEqual } from "node:crypto";

import { parseHelmLint, type HelmLintMessage } from "@charthouse/core/helm-lint";
import { objectIdentity, type RenderedObject } from "@charthouse/core/rendered";
import { parseAllDocuments } from "yaml";
import { z } from "zod";

import type { RendererConfig } from "./config";
import { runHelm, type HelmOutcome } from "./helm";

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
/** Helm release names: DNS-1123 subdomain-ish, at most 53 characters. */
const RELEASE = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const KUBE_VERSION = /^v?\d+\.\d+(\.\d+)?([-+][0-9A-Za-z.-]+)?$/;
/** `v1`, `apps/v1`, `cert-manager.io/v1`, optionally `/Kind`. Never starts with "-" (no flag injection). */
const API_VERSION = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(\/[a-z0-9]+)?(\/[A-Za-z][A-Za-z0-9]*)?$/;
const MAX_MANIFESTS = 5000;

export const RenderRequest = z.object({
  archive: z.string().min(1),
  release: z.object({ name: z.string().max(53).regex(RELEASE), namespace: z.string().max(63).regex(DNS_LABEL) }),
  values: z.string().default(""),
  capabilities: z.object({
    kubeVersion: z.string().max(64).regex(KUBE_VERSION).optional(),
    apiVersions: z.array(z.string().max(253).regex(API_VERSION)).max(2000).default([]),
  }),
});

export type RenderResponse = {
  manifests: RenderedObject[];
  yaml: string;
  yamlTruncated: boolean;
  /** CustomResourceDefinition documents were left out of yaml to fit the cap (manifests still lists them). */
  crdsOmitted: boolean;
  notes: string | null;
  errors: string[];
  failure?: "helm" | "timeout" | "output_limit" | "spawn" | "invalid_output";
  durationMs: number;
};

export type LintResponse = {
  messages: HelmLintMessage[];
  errors: string[];
  failure?: "helm" | "timeout" | "output_limit" | "spawn";
  durationMs: number;
};

/** A small FIFO limiter: `concurrency` at once, `queue` waiting, the rest refused. */
export class Limiter {
  private running = 0;
  private waiting: (() => void)[] = [];
  constructor(
    private readonly concurrency: number,
    private readonly queue: number,
  ) {}
  get stats() {
    return { running: this.running, waiting: this.waiting.length };
  }
  /** null: refused (queue full). */
  async run<T>(fn: () => Promise<T>): Promise<T | null> {
    if (this.running >= this.concurrency) {
      if (this.waiting.length >= this.queue) return null;
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.running++;
    try {
      return await fn();
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }
}

const digest = (s: string) => createHash("sha256").update(s).digest();
function tokenMatches(header: string | null, token: string): boolean {
  const given = header?.match(/^Bearer (.+)$/)?.[1];
  if (!given) return false;
  return timingSafeEqual(digest(given), digest(token));
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** Rendered YAML → object identities (List kinds expanded). */
export function listManifests(yaml: string, releaseNamespace: string): { manifests: RenderedObject[]; errors: string[] } {
  const manifests: RenderedObject[] = [];
  const errors: string[] = [];
  for (const doc of parseAllDocuments(yaml)) {
    if (doc.errors.length) {
      errors.push(`rendered output isn't valid YAML: ${doc.errors[0]!.message.split("\n")[0]}`);
      continue;
    }
    const value = doc.toJS({ maxAliasCount: 100 }) as unknown;
    if (value === null || value === undefined) continue;
    const items = (value as { kind?: unknown; items?: unknown }).kind === "List" && Array.isArray((value as { items?: unknown }).items) ? ((value as { items: unknown[] }).items) : [value];
    for (const item of items) {
      const id = objectIdentity(item, releaseNamespace);
      if (id) manifests.push(id);
      if (manifests.length > MAX_MANIFESTS) {
        errors.push(`more than ${MAX_MANIFESTS} objects rendered`);
        return { manifests: manifests.slice(0, MAX_MANIFESTS), errors };
      }
    }
  }
  return { manifests, errors };
}

/** Bytes of a base64 string without decoding it. */
const base64Bytes = (s: string) => Math.floor((s.length * 3) / 4) - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0);

export function createRenderer(config: RendererConfig, deps: { run?: typeof runHelm } = {}) {
  const limiter = new Limiter(config.concurrency, config.queue);
  const run = deps.run ?? runHelm;
  /** The request body: the base64 archive plus values and capabilities. */
  const maxBody = Math.ceil((config.maxArchiveBytes * 4) / 3) + config.maxValuesBytes + 256 * 1024;

  /** Auth, size limits and validation shared by /render and /lint: the parsed request, or the error response. */
  async function accept(req: Request): Promise<{ body: z.infer<typeof RenderRequest>; archive: Uint8Array } | Response> {
    if (!tokenMatches(req.headers.get("authorization"), config.token)) return json({ error: "Missing or wrong renderer token" }, 401);
    const length = Number(req.headers.get("content-length") ?? "0");
    if (length > maxBody) return json({ error: "Request too large" }, 413);
    let raw: string;
    try {
      raw = await req.text();
    } catch {
      return json({ error: "Unreadable body" }, 400);
    }
    if (raw.length > maxBody) return json({ error: "Request too large" }, 413);
    let body: z.infer<typeof RenderRequest>;
    try {
      const parsed = RenderRequest.safeParse(JSON.parse(raw));
      if (!parsed.success) return json({ error: "Invalid request", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).slice(0, 20) }, 400);
      body = parsed.data;
    } catch {
      return json({ error: "Body must be JSON" }, 400);
    }
    if (base64Bytes(body.archive) > config.maxArchiveBytes) return json({ error: `Chart archive is larger than ${config.maxArchiveBytes} bytes` }, 413);
    if (Buffer.byteLength(body.values) > config.maxValuesBytes) return json({ error: `Values are larger than ${config.maxValuesBytes} bytes` }, 413);
    const archive = Uint8Array.from(Buffer.from(body.archive, "base64"));
    if (archive.byteLength < 2 || archive[0] !== 0x1f || archive[1] !== 0x8b) return json({ error: "The archive must be a gzipped chart (.tgz)" }, 400);
    return { body, archive };
  }

  const limits = { helmBin: config.helmBin, tmpDir: config.tmpDir, timeoutMs: config.timeoutMs, maxOutputBytes: config.maxOutputBytes };

  async function lint(req: Request): Promise<Response> {
    const accepted = await accept(req);
    if (accepted instanceof Response) return accepted;
    const { body, archive } = accepted;
    const outcome: HelmOutcome | null = await limiter.run(() => run({ command: "lint", archive, release: body.release, valuesYaml: body.values, capabilities: { kubeVersion: body.capabilities.kubeVersion, apiVersions: [] } }, limits));
    if (!outcome) return json({ error: "Renderer busy, try again" }, 503);
    if (!outcome.ok) return json({ messages: [], errors: [outcome.message], failure: outcome.failure, durationMs: outcome.durationMs } satisfies LintResponse);
    return json({ messages: parseHelmLint(outcome.stdout, outcome.stderr), errors: [], durationMs: outcome.durationMs } satisfies LintResponse);
  }

  async function render(req: Request): Promise<Response> {
    const accepted = await accept(req);
    if (accepted instanceof Response) return accepted;
    const { body, archive } = accepted;
    const outcome: HelmOutcome | null = await limiter.run(() => run({ archive, release: body.release, valuesYaml: body.values, capabilities: body.capabilities }, limits));
    if (!outcome) return json({ error: "Renderer busy, try again" }, 503);
    if (!outcome.ok) return json({ manifests: [], yaml: "", yamlTruncated: false, crdsOmitted: false, notes: null, errors: [outcome.message], failure: outcome.failure, durationMs: outcome.durationMs } satisfies RenderResponse);

    const { manifests, errors } = listManifests(outcome.stdout, body.release.namespace);
    const { yaml, truncated, crdsOmitted } = fitYaml(outcome.stdout, config.maxYamlBytes);
    return json({ manifests, yaml, yamlTruncated: truncated, crdsOmitted, notes: null, errors, ...(errors.length ? { failure: "invalid_output" as const } : {}), durationMs: outcome.durationMs } satisfies RenderResponse);
  }

  return {
    limiter,
    async fetch(req: Request): Promise<Response> {
      const { pathname } = new URL(req.url);
      if (pathname === "/health" && req.method === "GET") return json({ status: "ok", ...limiter.stats });
      if (pathname === "/render") return req.method === "POST" ? render(req) : json({ error: "Method not allowed" }, 405);
      if (pathname === "/lint") return req.method === "POST" ? lint(req) : json({ error: "Method not allowed" }, 405);
      return json({ error: "Not found" }, 404);
    },
    maxBody,
  };
}

/**
 * The rendered YAML within the cap. Charts like argo-cd ship CRDs that alone exceed it, and Charthouse
 * tracks CRDs from the chart archive anyway, so CRD documents go first; only then is the rest cut.
 */
export function fitYaml(stdout: string, max: number): { yaml: string; truncated: boolean; crdsOmitted: boolean } {
  if (Buffer.byteLength(stdout) <= max) return { yaml: stdout, truncated: false, crdsOmitted: false };
  const docs = stdout.split(/^---[ \t]*$/m);
  const kept = docs.filter((d) => !/^kind:[ \t]*["']?CustomResourceDefinition["']?[ \t]*$/m.test(d));
  const crdsOmitted = kept.length < docs.length;
  const slim = crdsOmitted ? kept.join("---") : stdout;
  if (Buffer.byteLength(slim) <= max) return { yaml: slim, truncated: false, crdsOmitted };
  return { yaml: Buffer.from(slim).subarray(0, max).toString("utf8"), truncated: true, crdsOmitted };
}
