package collect

import (
	"context"
	"regexp"
	"sort"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

const (
	maxPolicies    = 500
	maxAutomations = 200
)

func listAnyImage(ctx context.Context, k kube.Client, resource string) ([]kube.Object, error) {
	for _, v := range []string{"v1", "v1beta2", "v1beta1"} {
		items, err := k.List(ctx, "/apis/image.toolkit.fluxcd.io/"+v+"/"+resource, kube.ListOptions{})
		if err != nil {
			return nil, err
		}
		if len(items) > 0 {
			return items, nil
		}
	}
	return nil, nil
}

func cut(s string, n int) *string {
	if s == "" {
		return nil
	}
	v := core.SliceJS(s, n)
	return &v
}

// CollectImageAutomation reads Flux ImagePolicies and ImageUpdateAutomations; nil when they can't be read.
func CollectImageAutomation(ctx context.Context, k kube.Client) *report.ImageAutomation {
	var policies, automations []kube.Object
	var perr, aerr error
	parallel(2, func(i int) {
		if i == 0 {
			policies, perr = listAnyImage(ctx, k, "imagepolicies")
		} else {
			automations, aerr = listAnyImage(ctx, k, "imageupdateautomations")
		}
	})
	if perr != nil || aerr != nil {
		return nil
	}
	repos := map[string]map[string]any{}
	if len(automations) > 0 {
		for _, v := range []string{"v1", "v1beta2"} {
			items, err := k.List(ctx, "/apis/source.toolkit.fluxcd.io/"+v+"/gitrepositories", kube.ListOptions{})
			if err != nil || len(items) == 0 {
				continue
			}
			for _, g := range items {
				spec := obj.Map(g, "spec")
				if spec == nil {
					spec = map[string]any{}
				}
				repos[nsOr(g, "default")+"/"+obj.Str(g, "metadata", "name")] = spec
			}
			break
		}
	}
	out := &report.ImageAutomation{Policies: []report.ImagePolicy{}, Automations: []report.ImageAutomation1{}}
	if len(policies) > maxPolicies {
		policies = policies[:maxPolicies]
	}
	for _, p := range policies {
		var image *string
		if n := obj.Str(p, "status", "latestRef", "name"); n != "" {
			s := n
			if t := obj.Str(p, "status", "latestRef", "tag"); t != "" {
				s += ":" + t
			}
			image = report.Ptr(core.SliceJS(s, 512))
		} else if li := obj.Str(p, "status", "latestImage"); li != "" {
			image = report.Ptr(core.SliceJS(li, 512))
		}
		out.Policies = append(out.Policies, report.ImagePolicy{Namespace: nsOr(p, "flux-system"), Name: obj.Str(p, "metadata", "name"), Image: image})
	}
	if len(automations) > maxAutomations {
		automations = automations[:maxAutomations]
	}
	for _, a := range automations {
		ns := nsOr(a, "flux-system")
		ref := obj.Map(a, "spec", "sourceRef")
		kind := "GitRepository"
		if s, ok := obj.StrOK(ref, "kind"); ok {
			kind = s
		}
		refNs := ns
		if s, ok := obj.StrOK(ref, "namespace"); ok {
			refNs = s
		}
		var git map[string]any
		if obj.Str(ref, "name") != "" && kind == "GitRepository" {
			git = repos[refNs+"/"+obj.Str(ref, "name")]
		}
		item := report.ImageAutomation1{Namespace: ns, Name: obj.Str(a, "metadata", "name")}
		if p, ok := obj.StrOK(a, "spec", "update", "path"); ok {
			item.Path = report.Ptr(core.SliceJS(p, 1024))
		}
		if obj.Str(ref, "name") != "" {
			item.Source = &report.ImageSource{Kind: core.SliceJS(kind, 64), Namespace: refNs, Name: obj.Str(ref, "name"), URL: CleanURL(obj.Str(git, "url"))}
		}
		branch := obj.Str(a, "spec", "git", "checkout", "ref", "branch")
		if !obj.Has(a, "spec", "git", "checkout", "ref", "branch") {
			branch = obj.Str(git, "ref", "branch")
		}
		item.CheckoutBranch = cut(branch, 253)
		item.PushBranch = cut(obj.Str(a, "spec", "git", "push", "branch"), 253)
		out.Automations = append(out.Automations, item)
	}
	return out
}

// Vulnerability reports (Trivy Operator), only when that CRD exists: CVE IDs, severities, package names and image
// digests. Bounded per report and in total.
const (
	VulnerabilityReportsCRD = "vulnerabilityreports.aquasecurity.github.io"
	MaxReports              = 2000
	MaxVulnsPerReport       = 500
	MaxVulnsTotal           = 20_000
)

var reCVE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9:._-]{2,79}$`)

func cutAny(v any, n int) *string {
	s, _ := v.(string)
	return cut(s, n)
}

// VulnItem is vulnerability-reports.ts toItem (nil without a namespace).
func VulnItem(r kube.Object, budget int) *report.VulnerabilityItem {
	ns := obj.Str(r, "metadata", "namespace")
	if ns == "" {
		return nil
	}
	labels := obj.Map(r, "metadata", "labels")
	a := obj.Map(r, "report", "artifact")
	server := obj.Str(r, "report", "registry", "server")
	var image *string
	if repo := obj.Str(a, "repository"); repo != "" {
		s := ""
		if server != "" && server != "index.docker.io" {
			s = server + "/"
		}
		s += repo
		if t := obj.Str(a, "tag"); t != "" {
			s += ":" + t
		}
		image = report.Ptr(core.SliceJS(s, 512))
	}
	var vulns []report.Vulnerability
	for _, v := range obj.Slice(r, "report", "vulnerabilities") {
		id, ok := obj.Get(v, "vulnerabilityID").(string)
		if !ok || !reCVE.MatchString(id) {
			continue
		}
		vulns = append(vulns, report.Vulnerability{CVE: id, Severity: core.NormalizeSeverity(obj.Get(v, "severity")), Pkg: cutAny(obj.Get(v, "resource"), 256), Installed: cutAny(obj.Get(v, "installedVersion"), 128), FixedIn: cutAny(obj.Get(v, "fixedVersion"), 256)})
	}
	sort.SliceStable(vulns, func(i, j int) bool {
		return core.SeverityRank[vulns[i].Severity] > core.SeverityRank[vulns[j].Severity]
	})
	if n := min(MaxVulnsPerReport, max(0, budget)); len(vulns) > n {
		vulns = vulns[:n]
	}
	if vulns == nil {
		vulns = []report.Vulnerability{}
	}
	return &report.VulnerabilityItem{
		Namespace:       core.SliceJS(ns, 253),
		WorkloadKind:    cutAny(labels["trivy-operator.resource.kind"], 63),
		WorkloadName:    cutAny(labels["trivy-operator.resource.name"], 253),
		Container:       cutAny(labels["trivy-operator.container.name"], 253),
		Image:           image,
		Digest:          cutAny(obj.Get(a, "digest"), 128),
		Vulnerabilities: vulns,
	}
}

// CollectVulnerabilityReports reads Trivy Operator VulnerabilityReports; nil when the CRD is missing or they
// can't be read (never "no vulnerabilities" by mistake).
func CollectVulnerabilityReports(ctx context.Context, k kube.Client) *report.VulnerabilityReports {
	crd, err := k.Get(ctx, "/apis/apiextensions.k8s.io/v1/customresourcedefinitions/"+VulnerabilityReportsCRD)
	if err != nil || crd == nil {
		return nil
	}
	version := ""
	for _, v := range obj.Slice(crd, "spec", "versions") {
		if obj.Get(v, "served") == true && obj.Get(v, "storage") == true {
			version = obj.Str(v, "name")
			break
		}
	}
	if version == "" {
		for _, v := range obj.Slice(crd, "spec", "versions") {
			if obj.Get(v, "served") == true {
				version = obj.Str(v, "name")
				break
			}
		}
	}
	if version == "" {
		return nil
	}
	reports, err := k.List(ctx, "/apis/aquasecurity.github.io/"+version+"/vulnerabilityreports", kube.ListOptions{})
	if err != nil {
		return nil
	}
	out := &report.VulnerabilityReports{Reports: len(reports), Truncated: len(reports) > MaxReports, Items: []report.VulnerabilityItem{}}
	if len(reports) > MaxReports {
		reports = reports[:MaxReports]
	}
	total := 0
	for _, r := range reports {
		item := VulnItem(r, MaxVulnsTotal-total)
		if item == nil {
			continue
		}
		if len(obj.Slice(r, "report", "vulnerabilities")) > len(item.Vulnerabilities) {
			out.Truncated = true
		}
		total += len(item.Vulnerabilities)
		out.Items = append(out.Items, *item)
	}
	return out
}
