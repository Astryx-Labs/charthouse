// Package report holds the wire shapes the agent exchanges with the hub (packages/contracts, zod). Field names,
// optionality and nullability follow the zod schemas exactly: `.optional()` is omitempty (absent), `.nullable()` is a
// pointer without omitempty (sent as null). schema/agent-contract.schema.json is generated from the zod contract and
// the tests validate what the agent produces against it.
package report

import "encoding/json"

// Report is AgentReport (POST /api/agent/report). Metadata only: never release values or secrets.
type Report struct {
	AgentVersion         string                `json:"agentVersion"`
	KubeVersion          string                `json:"kubeVersion"`
	Releases             []Release             `json:"releases"`
	CRDs                 []CRD                 `json:"crds"`
	APIResources         []string              `json:"apiResources,omitempty"`
	VulnerabilityReports *VulnerabilityReports `json:"vulnerabilityReports,omitempty"`
	ImageAutomation      *ImageAutomation      `json:"imageAutomation,omitempty"`
	FluxSources          []FluxSource          `json:"fluxSources,omitempty"`
	Admission            *AdmissionEngines     `json:"admission,omitempty"`
}

// AdmissionEngines is AgentAdmissionEngines: the signature admission engines the cluster runs (empty: none).
type AdmissionEngines struct {
	Engines []AdmissionEngine `json:"engines"`
}

// AdmissionEngine is one detected engine ("policy-controller" or "kyverno") and its version when readable.
type AdmissionEngine struct {
	Name    string  `json:"name"`
	Version *string `json:"version"`
}

// HelmReleaseID names a Helm release.
type HelmReleaseID struct {
	Name      string `json:"name"`
	Namespace string `json:"namespace"`
}

// Release is one release (Helm, Flux HelmRelease or Argo CD Application).
type Release struct {
	Namespace          string            `json:"namespace"`
	Name               string            `json:"name"`
	Chart              string            `json:"chart"`
	Version            string            `json:"version"`
	AppVersion         *string           `json:"appVersion"`
	Status             string            `json:"status"`
	Revision           *int              `json:"revision"`
	ManagedBy          string            `json:"managedBy"`
	UpdatedAt          *string           `json:"updatedAt"`
	Health             *WorkloadHealth   `json:"health,omitempty"`
	Resources          []ReleaseResource `json:"resources,omitempty"`
	ResourcesTruncated bool              `json:"resourcesTruncated,omitempty"`
	Images             []ReleaseImage    `json:"images,omitempty"`
	Origin             *Origin           `json:"origin,omitempty"`
	Release            *HelmReleaseID    `json:"release,omitempty"`
	Argo               *ArgoApp          `json:"argo,omitempty"`
	ValuesFingerprint  string            `json:"valuesFingerprint,omitempty"`
	Flux               *FluxStatus       `json:"flux,omitempty"`
	ObjectDrift        *ObjectDrift      `json:"objectDrift,omitempty"`
	ArgoOutOfSync      []ArgoResource    `json:"argoOutOfSync,omitempty"`

	// HasResources sends `resources` even when empty (the TypeScript agent sends [] when the tree was collected).
	HasResources bool `json:"-"`
	// HasImages sends `images` even when empty.
	HasImages bool `json:"-"`
}

// WorkloadHealth is core/health WorkloadHealth.
type WorkloadHealth struct {
	Workloads        int `json:"workloads"`
	Ready            int `json:"ready"`
	Restarts         int `json:"restarts"`
	CrashLooping     int `json:"crashLooping"`
	ImagePullBackOff int `json:"imagePullBackOff"`
}

// ReleaseResource is one object of a release's resource tree (core/resource-tree).
type ReleaseResource struct {
	Kind      string          `json:"kind"`
	Name      string          `json:"name"`
	Namespace *string         `json:"namespace"`
	UID       string          `json:"uid"`
	Owners    []string        `json:"owners"`
	Status    ResourceStatus  `json:"status"`
	Events    []ResourceEvent `json:"events"`
}

// ResourceStatus is the per-kind status summary.
type ResourceStatus struct {
	Desired    *int                `json:"desired,omitempty"`
	Ready      *int                `json:"ready,omitempty"`
	Phase      string              `json:"phase,omitempty"`
	Containers []ResourceContainer `json:"containers,omitempty"`
	Revision   string              `json:"revision,omitempty"`
	Failed     *int                `json:"failed,omitempty"`
	Detail     *string             `json:"detail,omitempty"`

	HasContainers bool `json:"-"`
}

// ResourceContainer is one container of a pod.
type ResourceContainer struct {
	Name           string  `json:"name"`
	Ready          bool    `json:"ready"`
	Restarts       int     `json:"restarts"`
	Waiting        *string `json:"waiting"`
	LastExitCode   *int    `json:"lastExitCode"`
	LastReason     *string `json:"lastReason"`
	LastMessage    *string `json:"lastMessage"`
	LastFinishedAt *string `json:"lastFinishedAt"`
}

// ResourceEvent is a Warning event.
type ResourceEvent struct {
	Reason   string  `json:"reason"`
	Message  string  `json:"message"`
	Count    int     `json:"count"`
	LastSeen *string `json:"lastSeen"`
}

// ReleaseImage is one image a release runs.
type ReleaseImage struct {
	Image      string   `json:"image"`
	Digest     *string  `json:"digest"`
	Containers []string `json:"containers"`
	Init       bool     `json:"init"`
}

// OriginOwner is the object that applies a release.
type OriginOwner struct {
	Kind      string  `json:"kind"`
	Name      string  `json:"name"`
	Namespace string  `json:"namespace"`
	Path      *string `json:"path"`
	Prune     *bool   `json:"prune"`
	SourceURL *string `json:"sourceUrl"`
}

// Origin is ReleaseOrigin.
type Origin struct {
	ChartURL         *string           `json:"chartUrl"`
	Owner            *OriginOwner      `json:"owner"`
	PruneDisabled    *bool             `json:"pruneDisabled,omitempty"`
	DeletesResources *bool             `json:"deletesResources,omitempty"`
	HelmRelease      *HelmReleaseID    `json:"helmRelease,omitempty"`
	ImageUpdater     map[string]string `json:"imageUpdater,omitempty"`
}

// ArgoDestination is an Application's destination.
type ArgoDestination struct {
	Server    *string `json:"server"`
	Name      *string `json:"name"`
	Namespace *string `json:"namespace"`
}

// ArgoApp is AgentArgoApp.
type ArgoApp struct {
	Project        *string         `json:"project"`
	Destination    ArgoDestination `json:"destination"`
	SyncStatus     *string         `json:"syncStatus"`
	HealthStatus   *string         `json:"healthStatus"`
	TargetRevision *string         `json:"targetRevision"`
	LiveRevision   *string         `json:"liveRevision"`
	Automated      bool            `json:"automated"`
	ApplicationSet *string         `json:"applicationSet"`
}

// FluxStatus is AgentFluxStatus.
type FluxStatus struct {
	Suspended      bool    `json:"suspended"`
	Ready          *bool   `json:"ready"`
	Reason         *string `json:"reason"`
	DriftDetection *string `json:"driftDetection"`
}

// DriftObject is one live object that differs from the release manifest: field paths only.
type DriftObject struct {
	Kind           string   `json:"kind"`
	Namespace      *string  `json:"namespace"`
	Name           string   `json:"name"`
	FieldPaths     []string `json:"fieldPaths"`
	PathsTruncated bool     `json:"pathsTruncated,omitempty"`
}

// ObjectDrift is AgentObjectDrift.
type ObjectDrift struct {
	Revision  *int          `json:"revision"`
	Objects   []DriftObject `json:"objects"`
	Truncated bool          `json:"truncated,omitempty"`
	Compared  int           `json:"compared"`
	Skipped   *int          `json:"skipped,omitempty"`
}

// ArgoResource is AgentArgoResource.
type ArgoResource struct {
	Kind      string  `json:"kind"`
	Namespace *string `json:"namespace"`
	Name      string  `json:"name"`
}

// CRD is one live CustomResourceDefinition.
type CRD struct {
	Name           string   `json:"name"`
	Group          string   `json:"group"`
	Kind           string   `json:"kind"`
	Scope          string   `json:"scope"`
	ServedVersions []string `json:"servedVersions"`
	StorageVersion *string  `json:"storageVersion"`
	StoredVersions []string `json:"storedVersions"`
	SpecDigest     string   `json:"specDigest"`
	Objects        *int     `json:"objects,omitempty"`
}

// VulnerabilityReports is AgentVulnerabilityReports.
type VulnerabilityReports struct {
	Reports   int                 `json:"reports"`
	Truncated bool                `json:"truncated"`
	Items     []VulnerabilityItem `json:"items"`
}

// VulnerabilityItem is one Trivy Operator report.
type VulnerabilityItem struct {
	Namespace       string          `json:"namespace"`
	WorkloadKind    *string         `json:"workloadKind"`
	WorkloadName    *string         `json:"workloadName"`
	Container       *string         `json:"container"`
	Image           *string         `json:"image"`
	Digest          *string         `json:"digest"`
	Vulnerabilities []Vulnerability `json:"vulnerabilities"`
}

// Vulnerability is one CVE in a report.
type Vulnerability struct {
	CVE       string  `json:"cve"`
	Severity  string  `json:"severity"`
	Pkg       *string `json:"pkg"`
	Installed *string `json:"installed"`
	FixedIn   *string `json:"fixedIn"`
}

// ImageAutomation is AgentImageAutomation.
type ImageAutomation struct {
	Policies    []ImagePolicy      `json:"policies"`
	Automations []ImageAutomation1 `json:"automations"`
}

// ImagePolicy is a Flux ImagePolicy.
type ImagePolicy struct {
	Namespace string  `json:"namespace"`
	Name      string  `json:"name"`
	Image     *string `json:"image"`
}

// ImageSource is an automation's GitRepository.
type ImageSource struct {
	Kind      string  `json:"kind"`
	Namespace string  `json:"namespace"`
	Name      string  `json:"name"`
	URL       *string `json:"url"`
}

// ImageAutomation1 is a Flux ImageUpdateAutomation.
type ImageAutomation1 struct {
	Namespace      string       `json:"namespace"`
	Name           string       `json:"name"`
	Path           *string      `json:"path"`
	Source         *ImageSource `json:"source"`
	CheckoutBranch *string      `json:"checkoutBranch"`
	PushBranch     *string      `json:"pushBranch"`
}

// FluxSource is a Flux GitRepository.
type FluxSource struct {
	Namespace string  `json:"namespace"`
	Name      string  `json:"name"`
	URL       *string `json:"url"`
}

// IgnoreRule is DriftIgnoreRule (custom rules from the hub; built-ins live in the agent).
type IgnoreRule struct {
	ID        string  `json:"id"`
	Kind      *string `json:"kind"`
	Path      string  `json:"path"`
	Namespace *string `json:"namespace"`
	Label     *string `json:"label"`
	Note      *string `json:"note"`
}

// DriftSettings is the `drift` part of the report response.
type DriftSettings struct {
	Enabled        bool         `json:"enabled"`
	CompareObjects bool         `json:"compareObjects"`
	IgnoreRules    []IgnoreRule `json:"ignoreRules"`
}

// Response is AgentReportResponse (the fields the agent reads).
type Response struct {
	OK        bool           `json:"ok"`
	ClusterID string         `json:"clusterId"`
	Drift     *DriftSettings `json:"drift,omitempty"`
}

// MigrationProgress is where a storage-version migration got to.
type MigrationProgress struct {
	CRD      string  `json:"crd"`
	DryRun   bool    `json:"dryRun"`
	Total    int     `json:"total"`
	Migrated int     `json:"migrated"`
	Gone     int     `json:"gone"`
	Failed   int     `json:"failed"`
	Cursor   *string `json:"cursor"`
	Complete bool    `json:"complete"`
	Trimmed  bool    `json:"trimmed"`
}

// CommandResult is AgentCommandResult.
type CommandResult struct {
	Outcome    string             `json:"outcome"`
	ExitCode   *int               `json:"exitCode"`
	Message    *string            `json:"message"`
	StdoutTail string             `json:"stdoutTail"`
	StderrTail string             `json:"stderrTail"`
	StartedAt  *string            `json:"startedAt"`
	FinishedAt *string            `json:"finishedAt"`
	DurationMs *int64             `json:"durationMs"`
	Migration  *MigrationProgress `json:"migration,omitempty"`
}

// Capabilities is AgentCapabilities.
type Capabilities struct {
	CommandsEnabled bool               `json:"commandsEnabled"`
	Helm            HelmCapability     `json:"helm"`
	ApplyCRDs       *bool              `json:"applyCrds"`
	Releases        NamespaceRights    `json:"releases"`
	Secrets         *SecretsCapability `json:"secrets,omitempty"`
	MigrateStorage  *MigrateCapability `json:"migrateStorage,omitempty"`
	// Signatures: it re-verifies image and chart signatures before a helm-upgrade (the hub then sends `signatures`).
	Signatures *VerifyCapability `json:"signatures,omitempty"`
	// AdmissionPolicies: it runs apply-admission-policy (RBAC for the policy kinds is checked per command).
	AdmissionPolicies *AdmissionCapability `json:"admissionPolicies,omitempty"`
}

// VerifyCapability is AgentCapabilities.signatures.
type VerifyCapability struct {
	Verify bool `json:"verify"`
}

// AdmissionCapability is AgentCapabilities.admissionPolicies.
type AdmissionCapability struct {
	Apply bool `json:"apply"`
}

// HelmCapability says whether helm can run (the Go agent embeds the Helm SDK: always available).
type HelmCapability struct {
	Available bool    `json:"available"`
	Version   *string `json:"version"`
}

// NamespaceRights is rights in all namespaces and per checked namespace.
type NamespaceRights struct {
	AllNamespaces *bool           `json:"allNamespaces"`
	Namespaces    map[string]bool `json:"namespaces"`
}

// SecretsCapability covers chart secrets on direct drivers.
type SecretsCapability struct {
	SopsKey         bool            `json:"sopsKey"`
	ExternalSecrets NamespaceRights `json:"externalSecrets"`
}

// MigrateCapability covers storage-version migrations.
type MigrateCapability struct {
	CRDStatus *bool `json:"crdStatus"`
}

// SignedCommand is one leased command: the envelope is kept as decoded JSON (it's verified over its canonical form).
type SignedCommand struct {
	Envelope  map[string]any `json:"envelope"`
	Signature string         `json:"signature"`
	KeyID     string         `json:"keyId"`
}

// CommandLease is AgentCommandLease.
type CommandLease struct {
	ClusterID      string          `json:"clusterId"`
	OrganizationID string          `json:"organizationId"`
	Pending        int             `json:"pending"`
	Commands       []SignedCommand `json:"commands"`
}

// PreflightVersion is one version of a preflight target revision.
type PreflightVersion struct {
	Name    string `json:"name"`
	Served  bool   `json:"served"`
	Storage bool   `json:"storage"`
	Schema  *struct {
		OpenAPIV3Schema map[string]any `json:"openAPIV3Schema,omitempty"`
	} `json:"schema,omitempty"`
}

// PreflightTarget is one CRD to check live objects against.
type PreflightTarget struct {
	CRD              string             `json:"crd"`
	Group            string             `json:"group"`
	Plural           string             `json:"plural"`
	TargetRevisionID string             `json:"targetRevisionId"`
	Versions         []PreflightVersion `json:"versions"`
}

// PreflightTargets is AgentPreflightTargets.
type PreflightTargets struct {
	Targets []PreflightTarget `json:"targets"`
}

// PreflightPath is a failing path and how many objects fail there.
type PreflightPath struct {
	Path  string `json:"path"`
	Count int    `json:"count"`
}

// PreflightResult is one target's result.
type PreflightResult struct {
	CRD              string          `json:"crd"`
	TargetRevisionID string          `json:"targetRevisionId"`
	LiveVersion      *string         `json:"liveVersion"`
	Total            int             `json:"total"`
	Invalid          int             `json:"invalid"`
	Paths            []PreflightPath `json:"paths"`
	Error            *string         `json:"error"`
}

// PreflightResults is AgentPreflightResults.
type PreflightResults struct {
	Results []PreflightResult `json:"results"`
}

// Ptr returns a pointer to v.
func Ptr[T any](v T) *T { return &v }

// MarshalJSON sends `resources` and `images` as [] when they were collected but empty (like the TypeScript agent).
func (r Release) MarshalJSON() ([]byte, error) {
	type alias Release
	a := struct {
		alias
		Resources *[]ReleaseResource `json:"resources,omitempty"`
		Images    *[]ReleaseImage    `json:"images,omitempty"`
	}{alias: alias(r)}
	if r.HasResources || len(r.Resources) > 0 {
		res := r.Resources
		if res == nil {
			res = []ReleaseResource{}
		}
		a.Resources = &res
	}
	if r.HasImages || len(r.Images) > 0 {
		img := r.Images
		if img == nil {
			img = []ReleaseImage{}
		}
		a.Images = &img
	}
	return json.Marshal(a)
}

// MarshalJSON sends `containers` for pods even when empty.
func (s ResourceStatus) MarshalJSON() ([]byte, error) {
	type alias ResourceStatus
	a := struct {
		alias
		Containers *[]ResourceContainer `json:"containers,omitempty"`
	}{alias: alias(s)}
	if s.HasContainers || len(s.Containers) > 0 {
		c := s.Containers
		if c == nil {
			c = []ResourceContainer{}
		}
		a.Containers = &c
	}
	return json.Marshal(a)
}
