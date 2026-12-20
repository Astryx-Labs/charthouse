import { describe, expect, test } from "bun:test";

import { splitFluxArtifact } from "./semver";

describe("splitFluxArtifact", () => {
  test("keeps the digest/revision Flux appends, apart from the version", () => {
    expect(splitFluxArtifact("7.21.1+25ff5a9a1907")).toEqual({ version: "7.21.1", artifact: "25ff5a9a1907" });
    expect(splitFluxArtifact("2.7.3-fips.202612041546+abcdef012345")).toEqual({ version: "2.7.3-fips.202612041546", artifact: "abcdef012345" });
    expect(splitFluxArtifact("1.0.0+build.5")).toEqual({ version: "1.0.0+build.5", artifact: null });
    expect(splitFluxArtifact("1.0.0")).toEqual({ version: "1.0.0", artifact: null });
  });
});
