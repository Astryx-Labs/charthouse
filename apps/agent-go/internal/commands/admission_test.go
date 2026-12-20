package commands

import (
	"context"
	"net/http"
	"strings"
	"testing"
)

const cipPath = "/apis/policy.sigstore.dev/v1beta1/clusterimagepolicies/charthouse-signatures"
const kyvernoPath = "/apis/kyverno.io/v1/clusterpolicies/charthouse-signatures"

func cipManifest(name string) string {
	return "apiVersion: policy.sigstore.dev/v1beta1\nkind: ClusterImagePolicy\nmetadata:\n  name: " + name + "\nspec:\n  images: [{ glob: \"**\" }]\n"
}

func TestApplyAdmissionPolicy(t *testing.T) {
	ctx := context.Background()
	c, k := newFake(t, map[string]any{})
	ex := executor(t, exOpts{kube: k})
	out := ex.Execute(ctx, sign(t, "apply-admission-policy", map[string]any{"engine": "policy-controller", "name": "charthouse-signatures", "manifest": cipManifest("charthouse-signatures")}, envelopeOpts{}))
	if out.Result.Outcome != "succeeded" || !strings.Contains(out.Result.StdoutTail, "clusterimagepolicy.policy.sigstore.dev/charthouse-signatures serverside-applied") {
		t.Fatalf("%+v %s", out.Result, msg(out))
	}
	applied := c.Applied()
	if len(applied) != 1 || applied[0].Path != cipPath || applied[0].FieldManager != "charthouse" || applied[0].Force || applied[0].Body["kind"] != "ClusterImagePolicy" {
		t.Fatalf("applied %+v", applied)
	}

	kyv := "apiVersion: kyverno.io/v1\nkind: ClusterPolicy\nmetadata:\n  name: charthouse-signatures\nspec:\n  validationFailureAction: Audit\n"
	out = ex.Execute(ctx, sign(t, "apply-admission-policy", map[string]any{"engine": "kyverno", "name": "charthouse-signatures", "manifest": kyv}, envelopeOpts{}))
	if out.Result.Outcome != "succeeded" || c.Applied()[1].Path != kyvernoPath {
		t.Fatalf("%+v %s", out.Result, msg(out))
	}
}

func TestAdmissionPolicyRefusals(t *testing.T) {
	ctx := context.Background()
	c, k := newFake(t, map[string]any{})
	ex := executor(t, exOpts{kube: k})
	for _, p := range []map[string]any{
		// The other engine's kind.
		{"engine": "kyverno", "name": "charthouse-signatures", "manifest": cipManifest("charthouse-signatures")},
		// A name mismatch.
		{"engine": "policy-controller", "name": "charthouse-signatures", "manifest": cipManifest("charthouse-other")},
		// Multi-document YAML smuggling a second object.
		{"engine": "policy-controller", "name": "charthouse-signatures", "manifest": cipManifest("charthouse-signatures") + "---\napiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRoleBinding\nmetadata: { name: sneaky }\n"},
		// Anything but the two policy kinds.
		{"engine": "policy-controller", "name": "charthouse-signatures", "manifest": "apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata: { name: charthouse-signatures }\n"},
		// A name Charthouse doesn't generate.
		{"engine": "policy-controller", "name": "kube-system-policy", "manifest": nil},
	} {
		out := ex.Execute(ctx, sign(t, "apply-admission-policy", p, envelopeOpts{}))
		if out.Result.Outcome != "rejected" {
			t.Errorf("%v: %+v %s", p, out.Result, msg(out))
		}
	}
	if len(c.Writes()) != 0 {
		t.Errorf("wrote %+v", c.Writes())
	}
}

func TestAdmissionPolicyDelete(t *testing.T) {
	ctx := context.Background()
	c, k := newFake(t, map[string]any{cipPath: map[string]any{"apiVersion": "policy.sigstore.dev/v1beta1", "kind": "ClusterImagePolicy", "metadata": map[string]any{"name": "charthouse-signatures"}}})
	ex := executor(t, exOpts{kube: k})
	del := func() Outcome {
		return ex.Execute(ctx, sign(t, "apply-admission-policy", map[string]any{"engine": "policy-controller", "name": "charthouse-signatures", "manifest": nil}, envelopeOpts{}))
	}
	out := del()
	if out.Result.Outcome != "succeeded" || !strings.Contains(out.Result.StdoutTail, "charthouse-signatures deleted") {
		t.Fatalf("%+v", out.Result)
	}
	if w := c.Writes(); len(w) != 1 || w[0].Method != http.MethodDelete || w[0].Path != cipPath {
		t.Fatalf("writes %+v", w)
	}
	// Not found is success.
	out = del()
	if out.Result.Outcome != "succeeded" || !strings.Contains(out.Result.StdoutTail, "not found") {
		t.Fatalf("%+v", out.Result)
	}
}

func TestAdmissionPolicyRBAC(t *testing.T) {
	ctx := context.Background()
	c, k := newFake(t, map[string]any{})
	c.Deny = map[string]bool{"clusterimagepolicies/patch": true, "clusterimagepolicies/delete": true}
	ex := executor(t, exOpts{kube: k})
	out := ex.Execute(ctx, sign(t, "apply-admission-policy", map[string]any{"engine": "policy-controller", "name": "charthouse-signatures", "manifest": cipManifest("charthouse-signatures")}, envelopeOpts{}))
	if out.Result.Outcome != "failed" || !strings.Contains(msg(out), "lacks RBAC for clusterimagepolicies.policy.sigstore.dev") {
		t.Errorf("%+v %s", out.Result, msg(out))
	}
	out = ex.Execute(ctx, sign(t, "apply-admission-policy", map[string]any{"engine": "policy-controller", "name": "charthouse-signatures", "manifest": nil}, envelopeOpts{}))
	if out.Result.Outcome != "failed" || !strings.Contains(msg(out), "lacks RBAC") {
		t.Errorf("%+v %s", out.Result, msg(out))
	}
}
