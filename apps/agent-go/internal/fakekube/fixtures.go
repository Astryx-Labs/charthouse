package fakekube

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"strconv"
)

// Release is a Helm release record for HelmReleaseSecret.
type Release struct {
	Namespace, Name string
	Revision        int
	Chart, Version  string
	AppVersion      string
	Status          string
	Values          map[string]any
	Manifest        string
	LastDeployed    string
	Labels          map[string]string
}

// HelmReleaseSecret is a Helm v3/v4 release Secret (type helm.sh/release.v1): base64 (Helm) of gzip of the release
// JSON, inside the Secret's own base64, as the API returns it.
func HelmReleaseSecret(r Release) map[string]any {
	status := r.Status
	if status == "" {
		status = "deployed"
	}
	deployed := r.LastDeployed
	if deployed == "" {
		deployed = "2026-12-01T10:00:00Z"
	}
	meta := map[string]any{"name": r.Chart, "version": r.Version, "apiVersion": "v2"}
	if r.AppVersion != "" {
		meta["appVersion"] = r.AppVersion
	}
	values := r.Values
	if values == nil {
		values = map[string]any{}
	}
	rel := map[string]any{
		"name":      r.Name,
		"namespace": r.Namespace,
		"version":   r.Revision,
		"info":      map[string]any{"status": status, "last_deployed": deployed},
		"chart":     map[string]any{"metadata": meta},
		"config":    values,
	}
	if r.Manifest != "" {
		rel["manifest"] = r.Manifest
	}
	raw, _ := json.Marshal(rel)
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	_, _ = zw.Write(raw)
	_ = zw.Close()
	helmB64 := base64.StdEncoding.EncodeToString(gz.Bytes())
	labels := map[string]any{"owner": "helm", "name": r.Name, "version": strconv.Itoa(r.Revision), "status": status}
	for k, v := range r.Labels {
		labels[k] = v
	}
	return map[string]any{
		"metadata": map[string]any{"name": "sh.helm.release.v1." + r.Name + ".v" + strconv.Itoa(r.Revision), "namespace": r.Namespace, "labels": labels},
		"type":     "helm.sh/release.v1",
		"data":     map[string]any{"release": base64.StdEncoding.EncodeToString([]byte(helmB64))},
	}
}

// CRDVersion is one version of a fixture CRD.
type CRDVersion struct {
	Name            string
	Served, Storage bool
	Schema          map[string]any
}

// CRDObject is a live CustomResourceDefinition.
func CRDObject(plural, group, kind string, versions []CRDVersion, storedVersions []string, scope string) map[string]any {
	if scope == "" {
		scope = "Namespaced"
	}
	var vs []any
	var stored []any
	for _, v := range versions {
		m := map[string]any{"name": v.Name, "served": v.Served, "storage": v.Storage}
		if v.Schema != nil {
			m["schema"] = map[string]any{"openAPIV3Schema": v.Schema}
		}
		vs = append(vs, m)
		if v.Storage {
			stored = append(stored, v.Name)
		}
	}
	if storedVersions != nil {
		stored = nil
		for _, s := range storedVersions {
			stored = append(stored, s)
		}
	}
	if stored == nil {
		stored = []any{}
	}
	return map[string]any{
		"metadata": map[string]any{"name": plural + "." + group, "uid": "uid-" + plural, "resourceVersion": "12345", "managedFields": []any{map[string]any{"manager": "helm"}}},
		"spec":     map[string]any{"group": group, "names": map[string]any{"kind": kind, "plural": plural}, "scope": scope, "versions": vs},
		"status":   map[string]any{"storedVersions": stored},
	}
}

// Workload is a Deployment / StatefulSet / DaemonSet fixture.
type Workload struct {
	Kind                    string
	Namespace, Name         string
	Release                 *[2]string // name, namespace
	Labels                  map[string]string
	Replicas, Ready         *int
	Generation, ObservedGen *int
}

func intp(p *int, d int) int {
	if p != nil {
		return *p
	}
	return d
}

// I returns a pointer to n (fixture helper).
func I(n int) *int { return &n }

// WorkloadObject is a workload a Helm release installed (annotated like Helm does), with Ready of Replicas ready.
func WorkloadObject(o Workload) map[string]any {
	kind := o.Kind
	if kind == "" {
		kind = "Deployment"
	}
	replicas := intp(o.Replicas, 1)
	ready := intp(o.Ready, replicas)
	gen := intp(o.Generation, 1)
	observed := intp(o.ObservedGen, gen)
	selector := map[string]any{"app.kubernetes.io/name": o.Name}
	if o.Release != nil {
		selector["app.kubernetes.io/instance"] = o.Release[0]
	}
	labels := map[string]any{}
	for k, v := range selector {
		labels[k] = v
	}
	for k, v := range o.Labels {
		labels[k] = v
	}
	annotations := map[string]any{}
	if o.Release != nil {
		annotations["meta.helm.sh/release-name"] = o.Release[0]
		annotations["meta.helm.sh/release-namespace"] = o.Release[1]
	}
	var status map[string]any
	spec := map[string]any{
		"selector": map[string]any{"matchLabels": selector},
		"template": map[string]any{"spec": map[string]any{"containers": []any{map[string]any{"name": "app", "image": "example/app:1.0", "env": []any{map[string]any{"name": "SECRET", "value": "pod-env-secret"}}}}}},
	}
	if kind == "DaemonSet" {
		status = map[string]any{"observedGeneration": observed, "desiredNumberScheduled": replicas, "numberReady": ready, "updatedNumberScheduled": replicas}
	} else {
		spec["replicas"] = replicas
		status = map[string]any{"observedGeneration": observed, "replicas": replicas, "readyReplicas": ready, "updatedReplicas": replicas}
	}
	return map[string]any{
		"kind":     kind,
		"metadata": map[string]any{"name": o.Name, "namespace": o.Namespace, "generation": gen, "labels": labels, "annotations": annotations},
		"spec":     spec,
		"status":   status,
	}
}

// Pod is a pod fixture selected by WorkloadObject with the same name/release.
type Pod struct {
	Namespace, Name, Workload, Release string
	Restarts                           int
	Waiting                            string
}

// PodObject builds a pod.
func PodObject(o Pod) map[string]any {
	labels := map[string]any{"app.kubernetes.io/name": o.Workload}
	if o.Release != "" {
		labels["app.kubernetes.io/instance"] = o.Release
	}
	state := map[string]any{"running": map[string]any{}}
	if o.Waiting != "" {
		state = map[string]any{"waiting": map[string]any{"reason": o.Waiting}}
	}
	return map[string]any{
		"metadata": map[string]any{"name": o.Name, "namespace": o.Namespace, "labels": labels},
		"spec":     map[string]any{"containers": []any{map[string]any{"name": "app", "image": "example/app:1.0"}}},
		"status":   map[string]any{"containerStatuses": []any{map[string]any{"name": "app", "restartCount": o.Restarts, "state": state}}},
	}
}

// List converts fixture objects to the []any a list path holds.
func List(items ...map[string]any) []any {
	out := make([]any, len(items))
	for i, it := range items {
		out[i] = it
	}
	return out
}
