package collect

import (
	"context"
	"strings"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

// admissionEngines are the signature admission engines Charthouse generates policies for: the CRD that says the
// engine runs (it must be served), and how to find its controller Deployment for a version (label selectors, tried in
// order; the image name an image tag must belong to).
var admissionEngines = []struct {
	name, crd, image string
	selectors        []string
}{
	{"policy-controller", "clusterimagepolicies.policy.sigstore.dev", "policy-controller", []string{"app.kubernetes.io/name=policy-controller", "control-plane=policy-controller-webhook"}},
	{"kyverno", "clusterpolicies.kyverno.io", "kyverno", []string{"app.kubernetes.io/part-of=kyverno,app.kubernetes.io/component=admission-controller", "app.kubernetes.io/name=kyverno"}},
}

const versionLabel = "app.kubernetes.io/version"

// DetectAdmission reports which admission engines the cluster runs, read-only: an engine counts when its policy CRD
// is installed and serves a version; its version comes from the controller Deployment (the version label, else its
// image tag) or the CRD's version label, and is null when none is readable with the agent's RBAC. Always a list
// (empty: none detected), so the hub can tell "none" from an older agent's "unknown". Nil only when CRDs can't be
// read at all.
func DetectAdmission(ctx context.Context, k kube.Client) *report.AdmissionEngines {
	out := &report.AdmissionEngines{Engines: []report.AdmissionEngine{}}
	for _, e := range admissionEngines {
		crd, err := k.Get(ctx, "/apis/apiextensions.k8s.io/v1/customresourcedefinitions/"+e.crd)
		if err != nil {
			return nil
		}
		if crd == nil || !servesAny(crd) {
			continue
		}
		version := deploymentVersion(ctx, k, e.selectors, e.image)
		if version == "" {
			version = obj.Str(crd, "metadata", "labels", versionLabel)
		}
		out.Engines = append(out.Engines, report.AdmissionEngine{Name: e.name, Version: cleanVersion(version)})
	}
	return out
}

func servesAny(crd kube.Object) bool {
	for _, v := range obj.Slice(crd, "spec", "versions") {
		if obj.Get(v, "served") == true {
			return true
		}
	}
	return false
}

// deploymentVersion is the first matching Deployment's version label, else the tag of its container running the
// engine's image ("" when there's none, or Deployments can't be listed).
func deploymentVersion(ctx context.Context, k kube.Client, selectors []string, image string) string {
	for _, sel := range selectors {
		items, err := k.List(ctx, "/apis/apps/v1/deployments", kube.ListOptions{LabelSelector: sel})
		if err != nil || len(items) == 0 {
			continue
		}
		for _, d := range items {
			if v := obj.Str(d, "metadata", "labels", versionLabel); v != "" {
				return v
			}
			for _, c := range obj.Slice(d, "spec", "template", "spec", "containers") {
				if tag := imageTag(obj.Str(c, "image"), image); tag != "" {
					return tag
				}
			}
		}
	}
	return ""
}

// imageTag is ref's tag when its repository's last segment is name (e.g. ghcr.io/sigstore/policy-controller/
// policy-controller:v0.12.0@sha256:… → v0.12.0), else "".
func imageTag(ref, name string) string {
	ref, _, _ = strings.Cut(ref, "@")
	slash := strings.LastIndex(ref, "/")
	repo, tag, ok := strings.Cut(ref[slash+1:], ":")
	if !ok || repo != name {
		return ""
	}
	return tag
}

func cleanVersion(v string) *string {
	v = strings.TrimSpace(v)
	if v == "" {
		return nil
	}
	if len(v) > 64 {
		v = v[:64]
	}
	return &v
}
