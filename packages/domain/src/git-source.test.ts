/**
 * Git chart sources without a database: input rules, the forge allow-list,
 * the streaming tar reader (only the chart directory kept; traversal, links
 * and oversize refused) and deterministic packaging.
 */
import { describe, expect, test } from "bun:test";

import { createTarGzip } from "nanotar";

import { LIMITS } from "./archive";
import { DomainError } from "./errors";
import { chartDirDigest, extractChartDir, packageChartDir, resolveForge, validateGitInput } from "./git-source";

const streamOf = (bytes: Uint8Array) => new Blob([bytes as BlobPart]).stream();
const enc = new TextEncoder();

async function domainError(p: Promise<unknown> | (() => unknown)): Promise<DomainError> {
  const err = typeof p === "function" ? (() => { try { p(); return null; } catch (e) { return e; } })() : await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(DomainError);
  return err as DomainError;
}

/** A raw ustar header block (checksum filled in) for entries nanotar can't write (links). */
function header(name: string, type: string, size = 0, linkname = ""): Uint8Array {
  const h = new Uint8Array(512);
  const put = (s: string, at: number) => h.set(enc.encode(s), at);
  put(name, 0);
  put("0000644\0", 100);
  put("0000000\0", 108);
  put("0000000\0", 116);
  put(`${size.toString(8).padStart(11, "0")}\0`, 124);
  put("00000000000\0", 136);
  put("        ", 148);
  put(type, 156);
  put(linkname, 157);
  put("ustar\0", 257);
  put("00", 263);
  const sum = h.reduce((a, b) => a + b, 0);
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return h;
}

const tarOf = (...blocks: Uint8Array[]) => {
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.byteLength, 0) + 1024);
  let at = 0;
  for (const b of blocks) {
    out.set(b, at);
    at += b.byteLength;
  }
  return Bun.gzipSync(out);
};

describe("Git source input", () => {
  test("https repo URLs only, refs git would accept, chart paths that stay in the repo", async () => {
    expect(validateGitInput({ repoUrl: "https://github.com/acme/charts.git", ref: "main", path: "./charts/demo/" })).toEqual({
      repo: { host: "github.com", segments: ["acme", "charts"], url: "https://github.com/acme/charts" },
      ref: "main",
      path: "charts/demo",
      auth: "none",
      credentialsRef: null,
    });
    expect((await domainError(() => validateGitInput({ repoUrl: "git@github.com:acme/charts.git", ref: "main", path: "" }))).data).toEqual({ problems: [expect.objectContaining({ field: "repoUrl" })] });
    expect((await domainError(() => validateGitInput({ repoUrl: "https://user:pw@github.com/acme/charts", ref: "main", path: "" }))).data).toEqual({ problems: [expect.objectContaining({ field: "repoUrl" })] });
    expect((await domainError(() => validateGitInput({ repoUrl: "https://github.com/acme/charts", ref: "a..b", path: "" }))).data).toEqual({ problems: [expect.objectContaining({ field: "ref" })] });
    expect((await domainError(() => validateGitInput({ repoUrl: "https://github.com/acme/charts", ref: "main", path: "charts/../../etc" }))).data).toEqual({ problems: [expect.objectContaining({ field: "path" })] });
    expect((await domainError(() => validateGitInput({ repoUrl: "https://github.com/acme/charts", ref: "main", path: "", auth: "token" }))).data).toEqual({ problems: [expect.objectContaining({ field: "credentialsRef" })] });
  });

  test("forges: github.com, gitlab.com and the operator's allow-lists, nothing else", async () => {
    const v = (url: string) => validateGitInput({ repoUrl: url, ref: "main", path: "" }).repo;
    expect(resolveForge(v("https://github.com/acme/charts"), {})).toMatchObject({ kind: "github", api: "https://api.github.com", apiHost: "api.github.com" });
    expect(resolveForge(v("https://gitlab.com/acme/platform/charts"), {})).toMatchObject({ kind: "gitlab", api: "https://gitlab.com/api/v4" });
    expect(resolveForge(v("https://ghe.acme.example/acme/charts"), { githubApiHosts: ["ghe.acme.example"] })).toMatchObject({ kind: "github", api: "https://ghe.acme.example/api/v3" });
    expect(resolveForge(v("https://git.acme.example/acme/charts"), { giteaApiHosts: ["git.acme.example"] })).toMatchObject({ kind: "gitea", api: "https://git.acme.example/api/v1" });
    expect((await domainError(() => resolveForge(v("https://git.evil.example/acme/charts"), {}))).message).toContain("isn't a Git host Charthouse fetches from");
    expect((await domainError(() => resolveForge(v("https://github.com/acme/charts/extra"), {}))).message).toContain("expected https://github.com/<owner>/<repo>");
  });
});

describe("extractChartDir", () => {
  test("keeps only the chart directory's regular files, relative to it", async () => {
    const tgz = await createTarGzip([
      { name: "acme-charts-abc1234/" },
      { name: "acme-charts-abc1234/README.md", data: "# hi" },
      { name: "acme-charts-abc1234/charts/demo/Chart.yaml", data: "apiVersion: v2\nname: demo\nversion: 1.0.0\n" },
      { name: "acme-charts-abc1234/charts/demo/templates/a.yaml", data: "kind: A" },
      { name: "acme-charts-abc1234/charts/demo-other/Chart.yaml", data: "nope" },
      { name: "acme-charts-abc1234/charts/demo/charts/redis/Chart.yaml", data: "apiVersion: v2\nname: redis\nversion: 1.0.0\n" },
    ]);
    const files = await extractChartDir(streamOf(tgz), "charts/demo");
    expect(files.map((f) => f.path).sort()).toEqual(["Chart.yaml", "charts/redis/Chart.yaml", "templates/a.yaml"]);
  });

  test("an entry that climbs out of the archive fails the whole import", async () => {
    for (const name of ["acme-charts-abc1234/charts/demo/../../../etc/passwd", "/etc/passwd", "acme-charts-abc1234/elsewhere/../../x"]) {
      const tgz = await createTarGzip([{ name: "acme-charts-abc1234/charts/demo/Chart.yaml", data: "x" }, { name, data: "root:x:0:0" }]);
      const err = await domainError(extractChartDir(streamOf(tgz), "charts/demo"));
      expect(err.code).toBe("INVALID_CHART");
      expect(err.message).toContain("outside its directory");
    }
  });

  test("a pax path that climbs is refused too", async () => {
    const record = (k: string, v: string) => {
      const body = ` ${k}=${v}\n`;
      let len = body.length + 2;
      if (`${len}${body}`.length !== len) len++;
      return `${len}${body}`;
    };
    const pax = enc.encode(record("path", "top/../../../escape"));
    const paxBlock = new Uint8Array(Math.ceil(pax.byteLength / 512) * 512);
    paxBlock.set(pax);
    const tgz = tarOf(header("top/PaxHeader", "x", pax.byteLength), paxBlock, header("top/innocent", "0"));
    expect((await domainError(extractChartDir(streamOf(tgz), ""))).message).toContain("outside its directory");
  });

  test("links inside the chart directory are refused; outside it they're ignored", async () => {
    const inside = tarOf(header("top/charts/demo/Chart.yaml", "0"), header("top/charts/demo/templates/x.yaml", "2", 0, "/etc/passwd"));
    expect((await domainError(extractChartDir(streamOf(inside), "charts/demo"))).message).toContain("symbolic link");
    const outside = tarOf(header("top/docs/link", "2", 0, "../README.md"), header("top/charts/demo/Chart.yaml", "0"));
    expect((await extractChartDir(streamOf(outside), "charts/demo")).map((f) => f.path)).toEqual(["Chart.yaml"]);
  });

  test("oversize: a file past the per-file limit, and an archive expanding past the cap", async () => {
    const big = new Uint8Array(LIMITS.maxFileBytes + 1);
    const tgz = await createTarGzip([{ name: "top/charts/demo/Chart.yaml", data: "x" }, { name: "top/charts/demo/templates/huge.yaml", data: big }]);
    expect((await domainError(extractChartDir(streamOf(tgz), "charts/demo"))).message).toContain("larger than");
    // Outside the chart directory nothing is kept, but every byte counts against the expansion cap.
    const bomb = await createTarGzip([{ name: "top/assets/zeros.bin", data: new Uint8Array(2 * 1024 * 1024) }]);
    expect((await domainError(extractChartDir(streamOf(bomb), "charts/demo", { maxExpandedBytes: 1024 * 1024 }))).message).toContain("expands past");
  });

  test("not a gzip at all", async () => {
    expect((await domainError(extractChartDir(streamOf(enc.encode("<html>rate limited</html>")), ""))).code).toBe("INVALID_CHART");
  });
});

describe("packageChartDir", () => {
  const files = [
    { path: "values.yaml", data: enc.encode("a: 1\n") },
    { path: "Chart.yaml", data: enc.encode("apiVersion: v2\nname: demo\nversion: 1.0.0\n") },
    { path: "templates/x.yaml", data: enc.encode("kind: X\n") },
  ];

  test("deterministic: the same files give the same bytes and digest, whatever their order", async () => {
    const a = await packageChartDir(files, "here");
    const b = await packageChartDir([...files].reverse(), "here");
    expect(a.name).toBe("demo");
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true);
    expect(a.contentDigest).toBe(b.contentDigest);
    expect(chartDirDigest([...files, { path: "templates/y.yaml", data: enc.encode("") }])).not.toBe(a.contentDigest);
  });

  test("no Chart.yaml at the path is a clear error", async () => {
    const err = await domainError(packageChartDir(files.filter((f) => f.path !== "Chart.yaml"), "https://github.com/acme/charts/charts @ abc"));
    expect(err.message).toContain("No Chart.yaml in https://github.com/acme/charts/charts");
  });
});
