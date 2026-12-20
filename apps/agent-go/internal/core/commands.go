// Package core is the Go port of the parts of packages/core the agent uses. Every function here mirrors a
// TypeScript one byte for byte where bytes matter (signatures, digests, fingerprints), checked by cross-language
// vectors generated from the TypeScript code (testdata/vectors.json, frozen when the TypeScript agent was removed).
package core

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/jsonx"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/yamlx"
)

// CommandKinds are the six signed command kinds.
var CommandKinds = []string{"apply-crds", "helm-upgrade", "helm-rollback", "helm-uninstall", "migrate-storage", "apply-admission-policy"}

const (
	// MaxCommandTTL: commands live at most this long after they're issued.
	MaxCommandTTL = 15 * time.Minute
	// ClockSkew tolerated on issuedAt.
	ClockSkew = 2 * time.Minute

	MaxTimeoutSeconds         = 600
	MaxValuesBytes            = 512 * 1024
	MaxCRDsBytes              = 4 * 1024 * 1024
	MaxSecretsBytes           = 1024 * 1024
	MaxMigrationBudgetSeconds = 600
	MaxMigrationRate          = 100
	// MaxAdmissionPolicyBytes caps an apply-admission-policy manifest.
	MaxAdmissionPolicyBytes = 256 * 1024
	// MaxTrustedRootBytes caps the Sigstore trusted root a helm-upgrade carries (signatureTrust.trustedRoot).
	MaxTrustedRootBytes = 256 * 1024
	// OutputTailBytes: output kept from a command.
	OutputTailBytes = 4096
)

// CanonicalJSON is core/commands canonicalJson: keys sorted at every level (UTF-16 order), no whitespace.
func CanonicalJSON(v any) (string, error) { return jsonx.Stringify(v, jsonx.Sorted) }

// SHA256Hex is the hex sha256 of data.
func SHA256Hex(data []byte) string {
	s := sha256.Sum256(data)
	return hex.EncodeToString(s[:])
}

// PayloadDigest is sha256 of the payload's canonical JSON.
func PayloadDigest(payload any) (string, error) {
	c, err := CanonicalJSON(payload)
	if err != nil {
		return "", err
	}
	return SHA256Hex([]byte(c)), nil
}

// PublicKeyFromBase64 reads an Ed25519 public key as base64 SPKI DER (COMMAND_PUBLIC_KEY).
func PublicKeyFromBase64(b64 string) (ed25519.PublicKey, error) {
	der, err := DecodeBase64Lenient(strings.TrimSpace(b64))
	if err != nil {
		return nil, err
	}
	k, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, err
	}
	pk, ok := k.(ed25519.PublicKey)
	if !ok {
		return nil, errors.New("Not an Ed25519 public key")
	}
	return pk, nil
}

// KeyID is the first 16 hex of sha256(SPKI DER).
func KeyID(pk ed25519.PublicKey) string {
	der, _ := x509.MarshalPKIXPublicKey(pk)
	return SHA256Hex(der)[:16]
}

// DecodeBase64Lenient decodes base64 the way Node's Buffer.from(s, "base64") does: standard or URL alphabet,
// padding optional, whitespace and other characters skipped, decoding stops at the first "=".
func DecodeBase64Lenient(s string) ([]byte, error) {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '+', c == '/':
			b.WriteByte(c)
		case c == '-':
			b.WriteByte('+')
		case c == '_':
			b.WriteByte('/')
		case c == '=':
			i = len(s)
		}
	}
	clean := b.String()
	if len(clean)%4 == 1 {
		clean = clean[:len(clean)-1] // a lone trailing sextet carries no whole byte
	}
	return base64.RawStdEncoding.DecodeString(clean)
}

// ParseJSDate parses the ISO 8601 forms Date.parse accepts for our timestamps (date-time with Z or an offset,
// fractional seconds optional; date only, as UTC).
func ParseJSDate(s string) (time.Time, bool) {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04Z07:00", "2006-01-02"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

// ISO formats a time like Date#toISOString (UTC, milliseconds).
func ISO(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// VerifyOptions are VerifyCommand's inputs.
type VerifyOptions struct {
	PublicKey      ed25519.PublicKey
	ClusterID      string
	OrganizationID string
	Now            time.Time
	// Seen reports whether the command id or nonce was already executed or seen.
	Seen func(id, nonce string) bool
}

// Envelope is a verified command envelope (the payload stays a decoded JSON tree).
type Envelope struct {
	ID, ClusterID, OrganizationID, IssuedAt, ExpiresAt, Nonce, Kind, PayloadSHA256 string
	Payload                                                                        map[string]any
}

// VerifyCommand is core/commands verifyCommand: shape, signature over the canonical bytes, payload digest, cluster
// and organization, lifetime, single use, the payload's own rules. It returns the envelope or the reason.
func VerifyCommand(signed any, o VerifyOptions) (*Envelope, string) {
	e := obj.Map(signed, "envelope")
	sig, sigOK := obj.Get(signed, "signature").(string)
	if signed == nil || !sigOK || e == nil {
		return nil, "malformed command"
	}
	for _, k := range []string{"id", "clusterId", "organizationId", "issuedAt", "expiresAt", "nonce", "kind", "payloadSha256"} {
		if s, ok := e[k].(string); !ok || s == "" {
			return nil, "malformed command: " + k
		}
	}
	good := false
	if canon, err := CanonicalJSON(e); err == nil && len(o.PublicKey) == ed25519.PublicKeySize {
		if raw, err := DecodeBase64Lenient(sig); err == nil && len(raw) == ed25519.SignatureSize {
			good = ed25519.Verify(o.PublicKey, []byte(canon), raw)
		}
	}
	if !good {
		return nil, "bad signature"
	}
	env := &Envelope{ID: e["id"].(string), ClusterID: e["clusterId"].(string), OrganizationID: e["organizationId"].(string), IssuedAt: e["issuedAt"].(string), ExpiresAt: e["expiresAt"].(string), Nonce: e["nonce"].(string), Kind: e["kind"].(string), PayloadSHA256: e["payloadSha256"].(string)}
	digest, err := PayloadDigest(payloadOrNull(e))
	if err != nil || digest != env.PayloadSHA256 {
		return nil, "payload digest mismatch"
	}
	if env.ClusterID != o.ClusterID {
		return nil, "command is for another cluster"
	}
	if env.OrganizationID != o.OrganizationID {
		return nil, "command is for another organization"
	}
	now := o.Now
	if now.IsZero() {
		now = time.Now()
	}
	issued, ok1 := ParseJSDate(env.IssuedAt)
	expires, ok2 := ParseJSDate(env.ExpiresAt)
	if !ok1 || !ok2 {
		return nil, "malformed command: timestamps"
	}
	issuedMs, expiresMs, nowMs := issued.UnixMilli(), expires.UnixMilli(), now.UnixMilli()
	if expiresMs-issuedMs > MaxCommandTTL.Milliseconds() || expiresMs <= issuedMs {
		return nil, "command lifetime over 15 minutes"
	}
	if issuedMs-nowMs > ClockSkew.Milliseconds() {
		return nil, "command issued in the future"
	}
	if nowMs >= expiresMs {
		return nil, "command expired"
	}
	if o.Seen != nil && o.Seen(env.ID, env.Nonce) {
		return nil, "command replayed (id or nonce already seen)"
	}
	if !slices.Contains(CommandKinds, env.Kind) {
		return nil, "unknown command kind " + env.Kind
	}
	if p := PayloadProblem(env.Kind, e["payload"]); p != "" {
		return nil, p
	}
	env.Payload = e["payload"].(map[string]any)
	return env, ""
}

// payloadOrNull: canonicalJson(undefined) throws in TS (the digest can't match); null hashes as "null".
func payloadOrNull(e map[string]any) any {
	if p, ok := e["payload"]; ok {
		return p
	}
	return struct{}{} // unsupported: CanonicalJSON fails, like canonicalJson(undefined)
}

var (
	reDNSLabel     = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)
	reRelease      = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,51}[a-z0-9])?$`)
	reVersion      = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$`)
	reOCIRef       = regexp.MustCompile(`^oci://([a-z0-9.-]+|\[::1\])(:\d{1,5})?(/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$`)
	reCRDName      = regexp.MustCompile(`^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$`)
	reSHA256       = regexp.MustCompile(`^[0-9a-f]{64}$`)
	reDNSSubdomain = regexp.MustCompile(`^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$`)
	reCRDVersion   = regexp.MustCompile(`^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$`)
	reObjectKey    = regexp.MustCompile(`^([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?/)?[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$`)
	reArchivePath  = regexp.MustCompile(`^/api/agent/commands/[0-9a-f-]{36}/archive$`)
	reESAPIVersion = regexp.MustCompile(`^external-secrets\.io/v1(beta1)?$`)
	// SecretKeyRe: Secret data keys (core/sops SECRET_KEY).
	SecretKeyRe = regexp.MustCompile(`^[-._a-zA-Z0-9]{1,253}$`)
	// SecretPathRe: dotted value paths (core/secrets SECRET_PATH).
	SecretPathRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]{0,62}(\.[A-Za-z_][A-Za-z0-9_-]{0,62}){0,15}$`)
)

// ArchivePathFor is the hub's archive download path for a command.
func ArchivePathFor(id string) string { return "/api/agent/commands/" + id + "/archive" }

// jsLen is a string's length in UTF-16 code units (String#length).
func jsLen(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// isInt is Number.isInteger.
func isInt(v any) (float64, bool) {
	f, ok := obj.AsNum(v)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) || f != math.Trunc(f) {
		return 0, false
	}
	return f, true
}

func isStr(v any) (string, bool) {
	s, ok := v.(string)
	return s, ok
}

// firstExtra is the first key (in JS property order) not in allowed.
func firstExtra(p map[string]any, allowed ...string) string {
	keys := make([]string, 0, len(p))
	for k := range p {
		keys = append(keys, k)
	}
	jsonx.SortKeys(keys, jsonx.JSOrder) // JSON.parse keeps document order; we can't, so report deterministically
	for _, k := range keys {
		if !slices.Contains(allowed, k) {
			return k
		}
	}
	return ""
}

// PayloadProblem is core/commands payloadProblem: why a payload can't run, or "".
func PayloadProblem(kind string, payload any) string {
	p, ok := payload.(map[string]any)
	if !ok || p == nil {
		return "payload must be an object"
	}
	switch kind {
	case "apply-crds":
		if x := firstExtra(p, "crds"); x != "" {
			return "unexpected field " + x
		}
		crds, ok := p["crds"].([]any)
		if !ok || len(crds) == 0 || len(crds) > 200 {
			return "crds: 1 to 200 manifests"
		}
		bytes := 0
		for _, c := range crds {
			name, ok := isStr(obj.Get(c, "name"))
			if !ok || !reCRDName.MatchString(name) {
				return "crds: invalid name"
			}
			m, ok := isStr(obj.Get(c, "manifest"))
			if !ok || strings.TrimSpace(m) == "" {
				return "crds: " + name + " has no manifest"
			}
			bytes += jsLen(m)
		}
		if bytes > MaxCRDsBytes {
			return "crds: over 4 MiB"
		}
		return ""
	case "migrate-storage":
		return migrateStorageProblem(p)
	case "apply-admission-policy":
		return admissionPolicyProblem(p)
	}
	common := func(allowed ...string) string {
		if x := firstExtra(p, allowed...); x != "" {
			return "unexpected field " + x
		}
		if s, ok := isStr(p["release"]); !ok || !reRelease.MatchString(s) {
			return "release: invalid name"
		}
		if s, ok := isStr(p["namespace"]); !ok || !reDNSLabel.MatchString(s) {
			return "namespace: invalid name"
		}
		if t, ok := isInt(p["timeoutSeconds"]); !ok || t < 30 || t > MaxTimeoutSeconds {
			return "timeoutSeconds: 30 to 600"
		}
		return ""
	}
	switch kind {
	case "helm-uninstall":
		return common("release", "namespace", "timeoutSeconds")
	case "helm-rollback":
		if bad := common("release", "namespace", "revision", "timeoutSeconds"); bad != "" {
			return bad
		}
		if r, ok := isInt(p["revision"]); !ok || r < 0 {
			return "revision: a non-negative integer"
		}
		return ""
	case "helm-upgrade":
		if bad := common("release", "namespace", "chart", "version", "valuesYaml", "atomic", "timeoutSeconds", "secrets", "signatures", "signatureTrust"); bad != "" {
			return bad
		}
		if sig, present := p["signatures"]; present {
			if bad := signaturesProblem(sig); bad != "" {
				return "signatures: " + bad
			}
		}
		if t, present := p["signatureTrust"]; present {
			if _, has := p["signatures"]; !has {
				return "signatureTrust: only with signatures"
			}
			if bad := signatureTrustProblem(t); bad != "" {
				return "signatureTrust: " + bad
			}
		}
		version, ok := isStr(p["version"])
		if !ok || !reVersion.MatchString(version) {
			return "version: invalid"
		}
		if s, present := p["secrets"]; present {
			if bad := SecretsProblem(s, p["namespace"].(string)); bad != "" {
				return "secrets: " + bad
			}
		}
		if v, ok := isStr(p["valuesYaml"]); !ok || jsLen(v) > MaxValuesBytes {
			return "valuesYaml: a string up to 512 KiB"
		}
		if _, ok := p["atomic"].(bool); !ok {
			return "atomic: boolean"
		}
		chart, ok := p["chart"].(map[string]any)
		if !ok || chart == nil {
			return "chart: missing"
		}
		if _, has := chart["ociRef"]; has {
			for k := range chart {
				if k != "ociRef" && k != "version" {
					return "chart: unexpected field"
				}
			}
			if r, ok := isStr(chart["ociRef"]); !ok || !reOCIRef.MatchString(r) {
				return "chart.ociRef: oci://host/path/chart"
			}
			if cv, ok := isStr(chart["version"]); !ok || cv != version {
				return "chart.version must equal version"
			}
			return ""
		}
		if _, has := chart["archivePath"]; has {
			for k := range chart {
				if k != "archivePath" && k != "sha256" {
					return "chart: unexpected field"
				}
			}
			if a, ok := isStr(chart["archivePath"]); !ok || !reArchivePath.MatchString(a) {
				return "chart.archivePath: not the hub's archive endpoint"
			}
			if sum, present := chart["sha256"]; !present || sum != nil {
				if s, ok := isStr(sum); !ok || !reSHA256.MatchString(s) {
					return "chart.sha256: hex sha256 or null"
				}
			}
			return ""
		}
		return "chart: ociRef or archivePath"
	}
	return "unknown command kind " + kind
}

var (
	reHTTPS  = regexp.MustCompile(`^https://\S+$`)
	reKeyRef = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?/[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?(:[-._a-zA-Z0-9]{1,253})?$`)
)

// signaturesProblem is core/commands signaturesProblem (helm-upgrade `signatures`).
func signaturesProblem(v any) string {
	list, ok := v.([]any)
	if !ok || len(list) > 200 {
		return "up to 200 entries"
	}
	for _, x := range list {
		e, ok := x.(map[string]any)
		if !ok || e == nil {
			return "entries are objects"
		}
		if k := firstExtra(e, "digest", "ref", "subject", "expected", "signer", "mode"); k != "" {
			return "unexpected field " + k
		}
		if d, ok := isStr(e["digest"]); !ok || !reDigest.MatchString(d) {
			return "digest: sha256:<hex>"
		}
		if r, ok := isStr(e["ref"]); !ok || jsLen(r) > 512 {
			return "ref: up to 512 characters"
		}
		if e["subject"] != "image" && e["subject"] != "chart" {
			return "subject: image or chart"
		}
		if x, _ := isStr(e["expected"]); !slices.Contains([]string{"verified", "untrusted", "unsigned", "not_checked"}, x) {
			return "expected: a signature status"
		}
		if sg, present := e["signer"]; !present || sg != nil {
			if s, ok := isStr(sg); !ok || jsLen(s) > 63 {
				return "signer: a name or null"
			}
		}
		if m, _ := isStr(e["mode"]); !slices.Contains([]string{"off", "warn", "require"}, m) {
			return "mode: off, warn or require"
		}
	}
	return ""
}

// signatureTrustProblem is core/commands signatureTrustProblem (helm-upgrade `signatureTrust`).
func signatureTrustProblem(v any) string {
	t, ok := v.(map[string]any)
	if !ok || t == nil {
		return "an object"
	}
	if k := firstExtra(t, "trustedRoot", "signers"); k != "" {
		return "unexpected field " + k
	}
	if r, present := t["trustedRoot"]; !present || r != nil {
		if s, ok := isStr(r); !ok || strings.TrimSpace(s) == "" || jsLen(s) > MaxTrustedRootBytes {
			return "trustedRoot: trusted_root.json up to 256 KiB, or null"
		}
	}
	signers, ok := t["signers"].([]any)
	if !ok || len(signers) > 50 {
		return "signers: up to 50"
	}
	for _, x := range signers {
		s, ok := x.(map[string]any)
		if !ok || s == nil {
			return "signers: objects"
		}
		if k := firstExtra(s, "name", "kind", "issuer", "identity", "identityMatch", "keyRef", "trustedFor"); k != "" {
			return "signers: unexpected field " + k
		}
		name, ok := isStr(s["name"])
		if !ok || name == "" || jsLen(name) > 63 {
			return "signers: name up to 63 characters"
		}
		if s["identityMatch"] != "exact" && s["identityMatch"] != "regexp" {
			return "signers: identityMatch exact or regexp"
		}
		if tf, _ := isStr(s["trustedFor"]); tf != "images" && tf != "charts" && tf != "both" {
			return "signers: trustedFor images, charts or both"
		}
		switch s["kind"] {
		case "keyless":
			if iss, ok := isStr(s["issuer"]); !ok || !reHTTPS.MatchString(iss) || jsLen(iss) > 512 {
				return "signers: " + name + " needs an https issuer"
			}
			if id, ok := isStr(s["identity"]); !ok || id == "" || jsLen(id) > 1024 {
				return "signers: " + name + " needs an identity"
			}
			if kr, present := s["keyRef"]; !present || kr != nil {
				return "signers: " + name + " is keyless and has no keyRef"
			}
		case "key":
			if kr, ok := isStr(s["keyRef"]); !ok || !reKeyRef.MatchString(kr) {
				return "signers: " + name + " needs keyRef <namespace>/<secret>[:<key>]"
			}
			iss, hasIss := s["issuer"]
			id, hasID := s["identity"]
			if !hasIss || iss != nil || !hasID || id != nil {
				return "signers: " + name + " is a key signer and has no issuer or identity"
			}
		default:
			return "signers: kind keyless or key"
		}
	}
	return ""
}

// AdmissionKinds are the only objects apply-admission-policy may touch, per engine.
var AdmissionKinds = map[string]struct{ APIVersion, Kind, Resource string }{
	"policy-controller": {"policy.sigstore.dev/v1beta1", "ClusterImagePolicy", "clusterimagepolicies"},
	"kyverno":           {"kyverno.io/v1", "ClusterPolicy", "clusterpolicies"},
}

// AdmissionPolicyObject parses an apply-admission-policy manifest: exactly one document, the engine's kind and
// apiVersion, metadata.name equal to name. It returns the object or why not.
func AdmissionPolicyObject(engine, name, manifest string) (map[string]any, string) {
	want, ok := AdmissionKinds[engine]
	if !ok {
		return nil, "engine: policy-controller or kyverno"
	}
	all, err := yamlx.Documents(manifest)
	if err != nil {
		return nil, "manifest: exactly one YAML document"
	}
	var docs []any
	for _, d := range all {
		if d != nil {
			docs = append(docs, d)
		}
	}
	if len(docs) != 1 {
		return nil, "manifest: exactly one YAML document"
	}
	o, _ := docs[0].(map[string]any)
	if o == nil || o["apiVersion"] != want.APIVersion || o["kind"] != want.Kind {
		return nil, fmt.Sprintf("manifest: must be a %s (%s)", want.Kind, want.APIVersion)
	}
	if obj.Get(o, "metadata", "name") != name {
		return nil, "manifest: metadata.name must equal name"
	}
	return o, ""
}

// admissionPolicyProblem is core/commands admissionPolicyProblem.
func admissionPolicyProblem(p map[string]any) string {
	if k := firstExtra(p, "engine", "name", "manifest"); k != "" {
		return "unexpected field " + k
	}
	engine, _ := isStr(p["engine"])
	if _, ok := AdmissionKinds[engine]; !ok {
		return "engine: policy-controller or kyverno"
	}
	name, ok := isStr(p["name"])
	if !ok || !reCRDName.MatchString(name) || !strings.HasPrefix(name, "charthouse-") {
		return "name: a charthouse-… object name"
	}
	m, present := p["manifest"]
	if present && m == nil {
		return ""
	}
	text, ok := isStr(m)
	if !ok || strings.TrimSpace(text) == "" || jsLen(text) > MaxAdmissionPolicyBytes {
		return "manifest: a YAML document up to 256 KiB, or null to delete"
	}
	_, problem := AdmissionPolicyObject(engine, name, text)
	return problem
}

func migrateStorageProblem(p map[string]any) string {
	if x := firstExtra(p, "crd", "group", "resource", "scope", "storageVersion", "dropVersions", "resumeAfter", "budgetSeconds", "ratePerSecond", "dryRun"); x != "" {
		return "unexpected field " + x
	}
	group, ok := isStr(p["group"])
	if !ok || !strings.Contains(group, ".") || !reDNSSubdomain.MatchString(group) {
		return "group: a DNS subdomain with a dot (CRDs never use the core group)"
	}
	resource, ok := isStr(p["resource"])
	if !ok || !reDNSLabel.MatchString(resource) {
		return "resource: a plural resource name"
	}
	if crd, ok := isStr(p["crd"]); !ok || !reCRDName.MatchString(crd) || crd != resource+"."+group {
		return "crd: must be <resource>.<group>"
	}
	scope, _ := isStr(p["scope"])
	if scope != "Namespaced" && scope != "Cluster" {
		return "scope: Namespaced or Cluster"
	}
	sv, ok := isStr(p["storageVersion"])
	if !ok || !reCRDVersion.MatchString(sv) {
		return "storageVersion: a CRD version name"
	}
	drop, ok := p["dropVersions"].([]any)
	if !ok || len(drop) == 0 || len(drop) > 20 {
		return "dropVersions: 1 to 20 versions"
	}
	seen := map[string]bool{}
	for _, v := range drop {
		s, ok := isStr(v)
		if !ok || !reCRDVersion.MatchString(s) {
			return "dropVersions: CRD version names"
		}
	}
	for _, v := range drop {
		seen[v.(string)] = true
	}
	if len(seen) != len(drop) {
		return "dropVersions: listed twice"
	}
	if seen[sv] {
		return "dropVersions can't include the storage version"
	}
	ra, present := p["resumeAfter"]
	if !present || ra != nil {
		s, ok := isStr(ra)
		if !ok || !reObjectKey.MatchString(s) {
			return "resumeAfter: an object key (namespace/name) or null"
		}
		if (scope == "Cluster") == strings.Contains(s, "/") {
			return "resumeAfter: namespace/name for namespaced CRDs, name for cluster-scoped ones"
		}
	}
	if b, ok := isInt(p["budgetSeconds"]); !ok || b < 30 || b > MaxMigrationBudgetSeconds {
		return "budgetSeconds: 30 to 600"
	}
	if r, ok := isInt(p["ratePerSecond"]); !ok || r < 1 || r > MaxMigrationRate {
		return "ratePerSecond: 1 to 100"
	}
	if _, ok := p["dryRun"].(bool); !ok {
		return "dryRun: boolean"
	}
	return ""
}

// ObjectKey is "namespace/name", or "name" for cluster-scoped objects.
func ObjectKey(namespace, name string) string {
	if namespace != "" {
		return namespace + "/" + name
	}
	return name
}

// SingleDocument is exactly one YAML document holding a map, or nil.
func SingleDocument(text string) map[string]any {
	docs, err := yamlx.Documents(text)
	if err != nil {
		return nil
	}
	var objs []any
	for _, d := range docs {
		if d != nil {
			objs = append(objs, d)
		}
	}
	if len(objs) != 1 {
		return nil
	}
	m, _ := objs[0].(map[string]any)
	return m
}

// SecretsProblem is core/commands secretsProblem.
func SecretsProblem(secrets any, namespace string) string {
	s, ok := secrets.(map[string]any)
	if !ok || s == nil {
		return "must be an object"
	}
	if x := firstExtra(s, "externalSecrets", "sopsSecrets", "values"); x != "" {
		return "unexpected field " + x
	}
	ext, ok := s["externalSecrets"].([]any)
	if !ok || len(ext) > 10 {
		return "externalSecrets: a list of up to 10"
	}
	sops, ok := s["sopsSecrets"].([]any)
	if !ok || len(sops) > 20 {
		return "sopsSecrets: a list of up to 20"
	}
	values, ok := s["values"].([]any)
	if !ok || len(values) > 100 {
		return "values: a list of up to 100"
	}
	if len(ext) == 0 && len(sops) == 0 {
		return "nothing to apply"
	}
	bytes := 0
	created := map[string]bool{}
	names := map[string]bool{}
	for _, raw := range ext {
		e, ok := raw.(map[string]any)
		if !ok {
			return "externalSecrets: { name, manifest } only"
		}
		for k := range e {
			if k != "name" && k != "manifest" {
				return "externalSecrets: { name, manifest } only"
			}
		}
		name, ok := isStr(e["name"])
		if !ok || !reDNSSubdomain.MatchString(name) {
			return "externalSecrets: invalid name"
		}
		manifest, ok := isStr(e["manifest"])
		if !ok || strings.TrimSpace(manifest) == "" {
			return "externalSecrets: " + name + " has no manifest"
		}
		bytes += jsLen(manifest)
		if bytes > MaxSecretsBytes {
			return "over 1 MiB"
		}
		o := SingleDocument(manifest)
		if o == nil {
			return "externalSecrets: " + name + " must be exactly one YAML document"
		}
		meta := obj.Map(o, "metadata")
		if av, ok := isStr(o["apiVersion"]); !ok || !reESAPIVersion.MatchString(av) || o["kind"] != "ExternalSecret" {
			return "externalSecrets: " + name + " isn't an ExternalSecret"
		}
		if meta["name"] != name {
			return "externalSecrets: " + name + ": metadata.name is " + JSString(meta["name"])
		}
		if meta["namespace"] != namespace {
			return "externalSecrets: " + name + " isn't in the release namespace " + namespace
		}
		if names["es/"+name] {
			return "externalSecrets: " + name + " listed twice"
		}
		names["es/"+name] = true
		if t, ok := isStr(obj.Get(o, "spec", "target", "name")); ok {
			created[t] = true
		} else {
			created[name] = true
		}
	}
	for _, raw := range sops {
		d, ok := raw.(map[string]any)
		if !ok {
			return "sopsSecrets: { name, scope, document } only"
		}
		for k := range d {
			if k != "name" && k != "scope" && k != "document" {
				return "sopsSecrets: { name, scope, document } only"
			}
		}
		name, ok := isStr(d["name"])
		if !ok || !reDNSSubdomain.MatchString(name) {
			return "sopsSecrets: invalid name"
		}
		if sc, ok := isStr(d["scope"]); !ok || jsLen(sc) > 200 {
			return "sopsSecrets: " + name + ": invalid scope label"
		}
		doc, ok := isStr(d["document"])
		if !ok {
			return "sopsSecrets: " + name + " has no document"
		}
		bytes += jsLen(doc)
		if bytes > MaxSecretsBytes {
			return "over 1 MiB"
		}
		check := CheckSecretDocument(doc)
		if !check.OK {
			n := min(2, len(check.Problems))
			return "sopsSecrets: " + name + " isn't an accepted SOPS Secret (" + strings.Join(check.Problems[:n], "; ") + ")"
		}
		if check.Name != name {
			return "sopsSecrets: " + name + ": metadata.name is " + check.Name
		}
		if check.Namespace != namespace {
			return "sopsSecrets: " + name + " isn't in the release namespace " + namespace
		}
		if names["s/"+name] {
			return "sopsSecrets: " + name + " listed twice"
		}
		names["s/"+name] = true
		created[name] = true
	}
	for _, raw := range values {
		v, ok := raw.(map[string]any)
		if !ok {
			return "values: { secret, key, targetPath } only"
		}
		for k := range v {
			if k != "secret" && k != "key" && k != "targetPath" {
				return "values: { secret, key, targetPath } only"
			}
		}
		if sec, ok := isStr(v["secret"]); !ok || !created[sec] {
			return "values: " + JSString(v["secret"]) + " isn't a Secret this command creates"
		}
		if k, ok := isStr(v["key"]); !ok || !SecretKeyRe.MatchString(k) {
			return "values: invalid key"
		}
		if tp, ok := isStr(v["targetPath"]); !ok || !SecretPathRe.MatchString(tp) {
			return "values: invalid target path"
		}
	}
	return ""
}

// JSString is String(v) for JSON values.
func JSString(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case string:
		return x
	case bool:
		if x {
			return "true"
		}
		return "false"
	case float64:
		return jsonx.Number(x)
	case map[string]any:
		return "[object Object]"
	case []any:
		parts := make([]string, len(x))
		for i, e := range x {
			if e != nil {
				parts[i] = JSString(e)
			}
		}
		return strings.Join(parts, ",")
	}
	if f, ok := obj.AsNum(v); ok {
		return jsonx.Number(f)
	}
	return fmt.Sprint(v)
}

// JS's \s and \S (Unicode white space and line terminators), which RE2's \s (ASCII) isn't.
const jsWS = `\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`

var (
	rePrivateKey = regexp.MustCompile(`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----`)
	reBearer     = regexp.MustCompile(`\bBearer[` + jsWS + `]+[A-Za-z0-9._~+/=-]+`)
	reSecretLine = regexp.MustCompile(`(?i)((?:password|passwd|secret|token|apikey|api_key|api-key|authorization|bearer|private[_-]?key|client[_-]?secret)["']?[` + jsWS + `]*[:=][` + jsWS + `]*)("[^"]*"|'[^']*'|[^` + jsWS + `]+)`)
)

// OutputTail is core/commands outputTail: likely secrets masked, then the last max UTF-16 units (prefixed "…").
func OutputTail(text string, literals []string, max int) string {
	if max <= 0 {
		max = OutputTailBytes
	}
	out := text
	for _, l := range literals {
		if jsLen(l) >= 8 {
			out = strings.ReplaceAll(out, l, "[redacted]")
		}
	}
	out = rePrivateKey.ReplaceAllLiteralString(out, "[redacted private key]")
	out = reBearer.ReplaceAllLiteralString(out, "Bearer [redacted]")
	out = reSecretLine.ReplaceAllString(out, "${1}[redacted]")
	if jsLen(out) <= max {
		return out
	}
	u := utf16.Encode([]rune(out))
	return "…" + string(utf16.Decode(u[len(u)-max+1:]))
}

var reConflict = regexp.MustCompile(`conflict with "([^"]+)"`)

// ConflictManagers are the managers a server-side apply 409 names (unique, in order).
func ConflictManagers(message string) []string {
	var out []string
	for _, m := range reConflict.FindAllStringSubmatch(message, -1) {
		if !slices.Contains(out, m[1]) {
			out = append(out, m[1])
		}
	}
	return out
}

// AdoptableConflict: retry with force only when every conflicting manager is adoptable (helm) and one was named.
func AdoptableConflict(message string) (bool, []string) {
	managers := ConflictManagers(message)
	adopt := len(managers) > 0
	for _, m := range managers {
		if m != "helm" {
			adopt = false
		}
	}
	return adopt, managers
}

// SortedKeys returns a map's keys in UTF-16 order.
func SortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return jsonx.Less16(keys[i], keys[j]) })
	return keys
}
