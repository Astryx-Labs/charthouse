// Package version is the agent's version: the release tag injected at build time (-ldflags
// "-X .../internal/version.Injected=v0.3.30"), else "<package version>-dev" (packages/core/src/version.ts buildVersion).
package version

import (
	"regexp"
	"strings"
)

// Injected is set with -ldflags at release builds (the git tag, with or without "v").
var Injected = ""

// PackageVersion is apps/agent-go/package.json's version (kept equal to the TypeScript agent's).
const PackageVersion = "0.1.0"

var semver = regexp.MustCompile(`^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$`)

// Normalize returns the SemVer without a leading "v", or "" when s isn't one.
func Normalize(s string) string {
	m := semver.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil {
		return ""
	}
	out := m[1] + "." + m[2] + "." + m[3]
	if m[4] != "" {
		out += "-" + m[4]
	}
	if m[5] != "" {
		out += "+" + m[5]
	}
	return out
}

// Build is buildVersion: the injected release version, else "<package version>-dev".
func Build(injected, pkg string) string {
	if v := Normalize(injected); v != "" {
		return v
	}
	p := Normalize(pkg)
	if p == "" {
		p = "0.0.0"
	}
	return p + "-dev"
}

// Agent is the version the agent reports.
func Agent() string { return Build(Injected, PackageVersion) }
