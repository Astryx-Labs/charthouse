package commands

import (
	"context"
	"strings"
	"testing"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/signatures"
)

// fakeChecker answers with a fixed report and records what it was asked.
type fakeChecker struct {
	rep   signatures.Report
	ns    string
	exps  []signatures.Expectation
	trust *signatures.Trust
}

func (f *fakeChecker) Check(_ context.Context, ns string, exps []signatures.Expectation, trust *signatures.Trust) signatures.Report {
	f.ns, f.exps, f.trust = ns, exps, trust
	return f.rep
}

const sigDigest = "sha256:1111111111111111111111111111111111111111111111111111111111111111"

func signedUpgrade() map[string]any {
	return with(upgradePayload(),
		"signatures", []any{map[string]any{"digest": sigDigest, "ref": "ghcr.io/acme/web:1.2.0", "subject": "image", "expected": "verified", "signer": "CI", "mode": "require"}},
		"signatureTrust", map[string]any{"trustedRoot": "{}", "signers": []any{map[string]any{"name": "CI", "kind": "keyless", "issuer": "https://token.actions.githubusercontent.com", "identity": "https://github.com/acme/web/.github/workflows/release.yml@refs/heads/main", "identityMatch": "exact", "keyRef": nil, "trustedFor": "both"}}},
	)
}

func TestHelmUpgradeSignatures(t *testing.T) {
	ctx := context.Background()
	// Verified: helm runs, the verification is in the output.
	h := &fakeHelm{}
	ok := &fakeChecker{rep: signatures.Report{Lines: []string{"signature verified: image ghcr.io/acme/web@sha256:1111… by CI"}}}
	out := executor(t, exOpts{helm: h, signatures: ok}).Execute(ctx, sign(t, "helm-upgrade", signedUpgrade(), envelopeOpts{}))
	if out.Result.Outcome != "succeeded" || !h.ran() || !strings.Contains(out.Result.StdoutTail, "signature verified") {
		t.Fatalf("%+v %s", out.Result, msg(out))
	}
	if ok.ns != "apps" || len(ok.exps) != 1 || ok.exps[0].Signer != "CI" || ok.exps[0].Mode != "require" || ok.trust == nil || ok.trust.TrustedRoot != "{}" || ok.trust.Signers[0].Issuer != "https://token.actions.githubusercontent.com" {
		t.Errorf("asked %s %+v %+v", ok.ns, ok.exps, ok.trust)
	}

	// Refused: nothing applied, helm not run, the reason goes back.
	h2 := &fakeHelm{}
	no := &fakeChecker{rep: signatures.Report{Lines: []string{"signature NOT verified (require): …"}, Refuse: "Signature re-verification failed where the environment requires signatures: image x: no signature found. Nothing was applied."}}
	c, k := newFake(t, map[string]any{})
	out = executor(t, exOpts{helm: h2, kube: k, signatures: no}).Execute(ctx, sign(t, "helm-upgrade", signedUpgrade(), envelopeOpts{}))
	if out.Result.Outcome != "rejected" || h2.ran() || !strings.Contains(msg(out), "Signature re-verification failed") || !strings.Contains(msg(out), "helm wasn't run") || len(c.Writes()) != 0 {
		t.Fatalf("%+v %s", out.Result, msg(out))
	}

	// No signatures in the payload: the checker isn't asked.
	h3 := &fakeHelm{}
	idle := &fakeChecker{rep: signatures.Report{Refuse: "should not be asked"}}
	out = executor(t, exOpts{helm: h3, signatures: idle}).Execute(ctx, sign(t, "helm-upgrade", upgradePayload(), envelopeOpts{}))
	if out.Result.Outcome != "succeeded" || idle.exps != nil {
		t.Fatalf("%+v %s", out.Result, msg(out))
	}
}
