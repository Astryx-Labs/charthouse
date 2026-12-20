package core

import (
	"strings"
	"testing"
)

// The same cases as packages/core/src/commands.test.ts ("helm-upgrade signatures and their trust",
// "apply-admission-policy"): written after the vectors were frozen, so kept in step by hand.

func upgradePayload() map[string]any {
	return map[string]any{"release": "web", "namespace": "apps", "chart": map[string]any{"ociRef": "oci://ghcr.io/acme/charts/web", "version": "1.2.3"}, "version": "1.2.3", "valuesYaml": "a: 1\n", "atomic": true, "timeoutSeconds": 300.0}
}

func with(base map[string]any, kv ...any) map[string]any {
	out := map[string]any{}
	for k, v := range base {
		out[k] = v
	}
	for i := 0; i < len(kv); i += 2 {
		out[kv[i].(string)] = kv[i+1]
	}
	return out
}

func TestSignaturePayloads(t *testing.T) {
	signatures := []any{map[string]any{"digest": "sha256:" + strings.Repeat("a", 64), "ref": "ghcr.io/acme/web", "subject": "image", "expected": "verified", "signer": "CI", "mode": "require"}}
	keyless := map[string]any{"name": "CI", "kind": "keyless", "issuer": "https://token.actions.githubusercontent.com", "identity": "https://github.com/acme/web/.github/workflows/release.yml@refs/heads/main", "identityMatch": "exact", "keyRef": nil, "trustedFor": "both"}
	key := map[string]any{"name": "Release key", "kind": "key", "issuer": nil, "identity": nil, "identityMatch": "exact", "keyRef": "security/cosign:cosign.pub", "trustedFor": "images"}
	trust := map[string]any{"trustedRoot": `{"mediaType":"application/vnd.dev.sigstore.trustedroot+json;version=0.1"}`, "signers": []any{keyless, key}}
	up := upgradePayload()
	cases := []struct {
		payload map[string]any
		want    string
	}{
		{with(up, "signatures", signatures, "signatureTrust", trust), ""},
		{with(up, "signatures", signatures, "signatureTrust", with(trust, "trustedRoot", nil)), ""},
		{with(up, "signatures", signatures), ""},
		{with(up, "signatureTrust", trust), "signatureTrust: only with signatures"},
		{with(up, "signatures", signatures, "signatureTrust", with(trust, "extra", 1.0)), "signatureTrust: unexpected field extra"},
		{with(up, "signatures", signatures, "signatureTrust", with(trust, "signers", []any{with(key, "publicKey", "x")})), "signatureTrust: signers: unexpected field publicKey"},
		{with(up, "signatures", signatures, "signatureTrust", with(trust, "signers", []any{with(key, "keyRef", "/etc/passwd")})), "signatureTrust: signers: Release key needs keyRef <namespace>/<secret>[:<key>]"},
		{with(up, "signatures", signatures, "signatureTrust", with(trust, "signers", []any{with(keyless, "issuer", "http://x")})), "signatureTrust: signers: CI needs an https issuer"},
		{with(up, "signatures", signatures, "signatureTrust", with(trust, "trustedRoot", strings.Repeat("x", MaxTrustedRootBytes+1))), "signatureTrust: trustedRoot: trusted_root.json up to 256 KiB, or null"},
		{with(up, "signatures", []any{with(signatures[0].(map[string]any), "digest", "sha256:x")}), "signatures: digest: sha256:<hex>"},
		{with(up, "signatures", []any{with(signatures[0].(map[string]any), "mode", "enforce")}), "signatures: mode: off, warn or require"},
	}
	for i, c := range cases {
		if got := PayloadProblem("helm-upgrade", c.payload); got != c.want {
			t.Errorf("case %d: got %q, want %q", i, got, c.want)
		}
	}
}

func TestAdmissionPolicyPayloads(t *testing.T) {
	cip := "apiVersion: policy.sigstore.dev/v1beta1\nkind: ClusterImagePolicy\nmetadata:\n  name: charthouse-signatures\nspec: {}\n"
	kyv := "apiVersion: kyverno.io/v1\nkind: ClusterPolicy\nmetadata:\n  name: charthouse-signatures\nspec: {}\n"
	cases := []struct {
		payload map[string]any
		want    string
	}{
		{map[string]any{"engine": "policy-controller", "name": "charthouse-signatures", "manifest": cip}, ""},
		{map[string]any{"engine": "kyverno", "name": "charthouse-signatures", "manifest": kyv}, ""},
		{map[string]any{"engine": "kyverno", "name": "charthouse-signatures", "manifest": nil}, ""},
		{map[string]any{"engine": "kyverno", "name": "charthouse-signatures", "manifest": cip}, "manifest: must be a ClusterPolicy (kyverno.io/v1)"},
		{map[string]any{"engine": "policy-controller", "name": "other", "manifest": nil}, "name: a charthouse-… object name"},
		{map[string]any{"engine": "policy-controller", "name": "charthouse-signatures", "manifest": cip + "---\n" + cip}, "manifest: exactly one YAML document"},
		{map[string]any{"engine": "policy-controller", "name": "charthouse-other", "manifest": cip}, "manifest: metadata.name must equal name"},
		{map[string]any{"engine": "gatekeeper", "name": "charthouse-signatures", "manifest": nil}, "engine: policy-controller or kyverno"},
		{map[string]any{"engine": "kyverno", "name": "charthouse-signatures"}, "manifest: a YAML document up to 256 KiB, or null to delete"},
		{map[string]any{"engine": "kyverno", "name": "charthouse-signatures", "manifest": nil, "force": true}, "unexpected field force"},
	}
	for i, c := range cases {
		if got := PayloadProblem("apply-admission-policy", c.payload); got != c.want {
			t.Errorf("case %d: got %q, want %q", i, got, c.want)
		}
	}
}
