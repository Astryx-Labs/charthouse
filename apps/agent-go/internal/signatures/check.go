// Package signatures re-verifies image and chart signatures in the cluster before a helm-upgrade applies (defense in
// depth: the hub's gate is authoritative). Everything it verifies against comes inside the signed command
// (signatureTrust): the Sigstore trusted root the hub's scanner mirrored, and the trusted signers by reference. The
// agent never talks to Sigstore: verification is offline (sigstore-go), the transparency-log entry and its signed
// timestamp checked against that trusted root. A key signer's PUBLIC key is read from the Kubernetes Secret it names,
// in this cluster; key material never travels through the hub.
//
// Signatures are fetched from the registry like cosign does: Sigstore bundles attached as OCI 1.1 referrers (cosign 3,
// a DSSE statement with predicate https://sigstore.dev/cosign/sign/v1 about the digest) and the legacy
// `sha256-<hex>.sig` tag (simple-signing payloads with the certificate and Rekor bundle as annotations). Private
// registries use the image pull secrets of the release namespace's service accounts, when the agent may read them.
// Every fetch has a timeout and a size cap; the whole check has a time budget.
//
// Per expectation: mode require with expected verified must verify against the named signer or the command is
// refused before anything is applied; warn is verified and reported, never blocking; off, and not_checked, are
// skipped; require with another expected status was let through by a signature exception on the hub (reported, not
// re-verified).
package signatures

import (
	"context"
	"crypto"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/sigstore/sigstore-go/pkg/root"
	"github.com/sigstore/sigstore-go/pkg/verify"
	"github.com/sigstore/sigstore/pkg/cryptoutils"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
)

// Expectation is one entry of a helm-upgrade's `signatures`.
type Expectation struct {
	Digest, Ref, Subject, Expected, Mode string
	// Signer is the trusted signer's name the hub verified it with ("" when none).
	Signer string
}

// Trust is a helm-upgrade's `signatureTrust` (nil when the command has none).
type Trust struct {
	// TrustedRoot is trusted_root.json ("" when the hub had none).
	TrustedRoot string
	Signers     []Signer
}

// FromPayload reads a verified helm-upgrade payload's `signatures` and `signatureTrust` (core.PayloadProblem
// already checked their shape).
func FromPayload(p map[string]any) ([]Expectation, *Trust) {
	var out []Expectation
	for _, e := range obj.Slice(p, "signatures") {
		out = append(out, Expectation{Digest: obj.Str(e, "digest"), Ref: obj.Str(e, "ref"), Subject: obj.Str(e, "subject"), Expected: obj.Str(e, "expected"), Mode: obj.Str(e, "mode"), Signer: obj.Str(e, "signer")})
	}
	t := obj.Map(p, "signatureTrust")
	if t == nil {
		return out, nil
	}
	trust := &Trust{TrustedRoot: obj.Str(t, "trustedRoot")}
	for _, s := range obj.Slice(t, "signers") {
		trust.Signers = append(trust.Signers, Signer{Name: obj.Str(s, "name"), Kind: obj.Str(s, "kind"), Issuer: obj.Str(s, "issuer"), Identity: obj.Str(s, "identity"), IdentityMatch: obj.Str(s, "identityMatch"), KeyRef: obj.Str(s, "keyRef"), TrustedFor: obj.Str(s, "trustedFor")})
	}
	return out, trust
}

// Report is a check's outcome: lines for the command's output, and why the command must be refused ("" when not).
type Report struct {
	Lines  []string
	Refuse string
}

// Checker re-verifies a helm-upgrade's expectations.
type Checker struct {
	Kube kube.Client
	// Registry builds the registry client with the namespace's pull credentials (default OCIRegistry).
	Registry func(Credentials) Registry
	// Budget caps the whole check (default 3 minutes); what's left unchecked then counts as not verifiable.
	Budget time.Duration
	Now    func() time.Time
}

// result is one expectation's verification.
type result struct {
	verified *Verified
	signer   string
	// unsigned: no signature attached at all; otherwise problem says why it doesn't verify or couldn't be checked.
	unsigned bool
	problem  string
}

// Check verifies what the expectations ask for, in namespace (the release's: its pull secrets are used).
func (c *Checker) Check(ctx context.Context, namespace string, exps []Expectation, trust *Trust) Report {
	var rep Report
	budget := c.Budget
	if budget == 0 {
		budget = 3 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()

	var todo []Expectation
	skipped := 0
	for _, e := range exps {
		switch {
		case e.Mode == "off" || e.Expected == "not_checked":
			skipped++
		case e.Mode == "require" && e.Expected != "verified":
			rep.Lines = append(rep.Lines, fmt.Sprintf("signature not re-verified: %s %s (the hub found it %s and let it through with a signature exception)", e.Subject, display(e), statusLabel(e.Expected)))
		default:
			todo = append(todo, e)
		}
	}
	if len(todo) == 0 {
		if skipped > 0 && len(rep.Lines) == 0 {
			rep.Lines = append(rep.Lines, fmt.Sprintf("signatures: nothing to re-verify (%d off or not checked by the hub)", skipped))
		}
		return rep
	}

	s := &session{c: c, ns: namespace, keys: map[string]keyResult{}}
	if trust == nil || trust.TrustedRoot == "" {
		s.rootErr = "the command carries no Sigstore trusted root (the hub hasn't mirrored one yet: the scanner's trust root refresh runs with the security feeds job)"
	} else if r, err := ParseTrustedRoot(trust.TrustedRoot); err != nil {
		s.rootErr = "the command's Sigstore trusted root doesn't parse: " + err.Error()
	} else {
		s.root = r
	}
	var signers []Signer
	if trust != nil {
		signers = trust.Signers
	}
	var refuse []string
	for _, e := range todo {
		r := s.verify(ctx, e, signers)
		switch {
		case r.verified != nil:
			how := "legacy .sig tag"
			if r.verified.Method == "referrers" {
				how = "Sigstore bundle"
			}
			who := r.signer
			if r.verified.Identity != "" {
				who += " (" + r.verified.Identity + ", " + r.verified.Issuer + ")"
			}
			rep.Lines = append(rep.Lines, fmt.Sprintf("signature verified: %s %s by %s, %s", e.Subject, display(e), who, how))
		case e.Mode == "require":
			why := r.problem
			if r.unsigned {
				why = "no signature found (OCI referrers or .sig tag)"
			}
			rep.Lines = append(rep.Lines, fmt.Sprintf("signature NOT verified (require): %s %s: %s", e.Subject, display(e), why))
			refuse = append(refuse, fmt.Sprintf("%s %s: %s", e.Subject, display(e), why))
		default:
			why := r.problem
			if r.unsigned {
				why = "no signature found"
			}
			rep.Lines = append(rep.Lines, fmt.Sprintf("signature not verified (warn, not blocking): %s %s: %s", e.Subject, display(e), why))
		}
	}
	if len(refuse) > 0 {
		more := ""
		if len(refuse) > 3 {
			more = fmt.Sprintf(" (and %d more)", len(refuse)-3)
			refuse = refuse[:3]
		}
		rep.Refuse = "Signature re-verification failed where the environment requires signatures: " + strings.Join(refuse, "; ") + more + ". Nothing was applied."
	}
	return rep
}

type keyResult struct {
	key     crypto.PublicKey
	problem string
}

// session is one Check: the trusted root, pull credentials and public keys, each read once.
type session struct {
	c       *Checker
	ns      string
	root    root.TrustedMaterial
	rootErr string

	credsOnce    sync.Once
	creds        map[string][2]string
	credsProblem string
	registry     Registry

	keys map[string]keyResult
}

func (s *session) verify(ctx context.Context, e Expectation, signers []Signer) result {
	if ctx.Err() != nil {
		return result{problem: "could not verify: the agent's time budget for signature checks ran out"}
	}
	if s.root == nil {
		return result{problem: "could not verify: " + s.rootErr}
	}
	var candidates []Signer
	if e.Signer != "" {
		for _, sg := range signers {
			if sg.Name == e.Signer {
				candidates = append(candidates, sg)
			}
		}
		if len(candidates) == 0 {
			return result{problem: fmt.Sprintf("could not verify: the hub verified it with signer %q, which isn't in the command's trusted signers", e.Signer)}
		}
	} else {
		for _, sg := range signers {
			if sg.AppliesTo(e.Subject) {
				candidates = append(candidates, sg)
			}
		}
		if len(candidates) == 0 {
			return result{problem: "no trusted signer for " + e.Subject + "s"}
		}
	}
	repository, err := Repository(e.Ref)
	if err != nil {
		return result{problem: "could not verify: " + err.Error()}
	}
	found, err := s.reg(ctx).Signatures(ctx, repository, e.Digest)
	if err != nil {
		why := "could not verify: registry " + strings.SplitN(repository, "/", 2)[0] + ": " + err.Error()
		if errors.Is(err, ErrUnauthorized) {
			why += "; " + s.credentialsNote()
		}
		return result{problem: why}
	}
	if len(found.Bundles) == 0 && len(found.Legacy) == 0 {
		return result{unsigned: true}
	}
	var first string
	for _, sg := range candidates {
		m := Material{Root: s.root}
		if sg.Kind == "key" {
			k := s.key(ctx, sg.KeyRef)
			if k.problem != "" {
				if first == "" {
					first = "could not verify: " + k.problem
				}
				continue
			}
			m.Key = k.key
		}
		for _, b := range found.Bundles {
			bd, err := ParseBundle(b)
			if err == nil {
				var res *verify.VerificationResult
				if res, err = VerifyEntity(bd, nil, e.Digest, sg, m); err == nil {
					return result{verified: verifiedBy("referrers", res), signer: sg.Name}
				}
			}
			if first == "" {
				first = fmt.Sprintf("doesn't verify against %s: %s", sg.Name, short(err))
			}
		}
		for _, l := range found.Legacy {
			bd, err := LegacyBundle(l)
			if err == nil {
				var res *verify.VerificationResult
				if res, err = VerifyEntity(bd, l.Payload, e.Digest, sg, m); err == nil {
					return result{verified: verifiedBy("tag", res), signer: sg.Name}
				}
			}
			if first == "" {
				first = fmt.Sprintf("doesn't verify against %s: %s", sg.Name, short(err))
			}
		}
	}
	return result{problem: first}
}

// verifiedBy says how it verified: the certificate's identity and issuer for a keyless signature.
func verifiedBy(method string, res *verify.VerificationResult) *Verified {
	v := &Verified{Method: method}
	if res != nil && res.Signature != nil && res.Signature.Certificate != nil {
		v.Identity, v.Issuer = res.Signature.Certificate.SubjectAlternativeName, res.Signature.Certificate.Issuer
	}
	return v
}

func short(err error) string {
	if err == nil {
		return "unknown error"
	}
	s := err.Error()
	if len(s) > 240 {
		s = s[:240] + "…"
	}
	return s
}

func (s *session) reg(ctx context.Context) Registry {
	s.credsOnce.Do(func() {
		s.creds, s.credsProblem = pullCredentials(ctx, s.c.Kube, s.ns)
		creds := func(host string) (string, string) {
			c := s.creds[host]
			return c[0], c[1]
		}
		if s.c.Registry != nil {
			s.registry = s.c.Registry(creds)
		} else {
			s.registry = &OCIRegistry{Credentials: creds}
		}
	})
	return s.registry
}

func (s *session) credentialsNote() string {
	if s.credsProblem != "" {
		return s.credsProblem
	}
	if len(s.creds) == 0 {
		return fmt.Sprintf("no image pull secrets on the service accounts of %s", s.ns)
	}
	return fmt.Sprintf("the image pull secrets of %s don't grant access", s.ns)
}

// key reads a key signer's PUBLIC key from the Secret its reference names, in this cluster.
func (s *session) key(ctx context.Context, ref string) keyResult {
	if k, ok := s.keys[ref]; ok {
		return k
	}
	k := readKey(ctx, s.c.Kube, ref)
	s.keys[ref] = k
	return k
}

func readKey(ctx context.Context, k kube.Client, ref string) keyResult {
	ns, rest, ok := strings.Cut(ref, "/")
	if !ok {
		return keyResult{problem: "key reference " + ref + " isn't <namespace>/<secret>[:<key>]"}
	}
	name, key, has := strings.Cut(rest, ":")
	if !has {
		key = "cosign.pub"
	}
	if k == nil {
		return keyResult{problem: "no Kubernetes access to read " + ref}
	}
	sec, err := k.Get(ctx, "/api/v1/namespaces/"+url.PathEscape(ns)+"/secrets/"+url.PathEscape(name))
	if err != nil {
		if kube.StatusOf(err) == 403 {
			return keyResult{problem: fmt.Sprintf("the agent may not read Secret %s/%s (RBAC): grant it get on that Secret", ns, name)}
		}
		return keyResult{problem: "reading Secret " + ns + "/" + name + ": " + short(err)}
	}
	if sec == nil {
		return keyResult{problem: fmt.Sprintf("Secret %s/%s isn't in this cluster: create it with the signer's PUBLIC key under %q for the agent to verify", ns, name, key)}
	}
	b64 := obj.Str(sec, "data", key)
	raw, err := base64.StdEncoding.DecodeString(b64)
	if b64 == "" || err != nil {
		return keyResult{problem: fmt.Sprintf("Secret %s/%s has no %q", ns, name, key)}
	}
	if blk, _ := pem.Decode(raw); blk != nil && strings.Contains(blk.Type, "PRIVATE") {
		return keyResult{problem: fmt.Sprintf("Secret %s/%s holds a PRIVATE key under %q: refusing to use it (store the public key only)", ns, name, key)}
	}
	pub, err := cryptoutils.UnmarshalPEMToPublicKey(raw)
	if err != nil {
		return keyResult{problem: fmt.Sprintf("Secret %s/%s %q isn't a PEM public key", ns, name, key)}
	}
	return keyResult{key: pub}
}

// pullCredentials are the registry logins of the image pull secrets on the namespace's service accounts, by host.
// A problem reading them is returned as a note (verification then goes anonymous).
func pullCredentials(ctx context.Context, k kube.Client, ns string) (map[string][2]string, string) {
	out := map[string][2]string{}
	if k == nil || ns == "" {
		return out, ""
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	sas, err := k.List(ctx, "/api/v1/namespaces/"+url.PathEscape(ns)+"/serviceaccounts", kube.ListOptions{})
	if err != nil {
		return out, fmt.Sprintf("the agent couldn't list service accounts in %s (%s), so no pull secrets were used", ns, short(err))
	}
	seen := map[string]bool{}
	var problems []string
	for _, sa := range sas {
		for _, ps := range obj.Slice(sa, "imagePullSecrets") {
			name := obj.Str(ps, "name")
			if name == "" || seen[name] || len(seen) >= 20 {
				continue
			}
			seen[name] = true
			sec, err := k.Get(ctx, "/api/v1/namespaces/"+url.PathEscape(ns)+"/secrets/"+url.PathEscape(name))
			if err != nil || sec == nil {
				problems = append(problems, name)
				continue
			}
			for host, c := range dockerConfig(sec) {
				if _, dup := out[host]; !dup {
					out[host] = c
				}
			}
		}
	}
	if len(problems) > 0 && len(out) == 0 {
		return out, fmt.Sprintf("the agent couldn't read the pull secrets %s in %s", strings.Join(problems, ", "), ns)
	}
	return out, ""
}

// dockerConfig reads a kubernetes.io/dockerconfigjson (or legacy dockercfg) Secret: host → (username, password).
func dockerConfig(sec map[string]any) map[string][2]string {
	out := map[string][2]string{}
	var auths map[string]struct {
		Auth, Username, Password string
	}
	if raw, err := base64.StdEncoding.DecodeString(obj.Str(sec, "data", ".dockerconfigjson")); err == nil && len(raw) > 0 && len(raw) < 1<<20 {
		var cfg struct {
			Auths map[string]struct{ Auth, Username, Password string } `json:"auths"`
		}
		if json.Unmarshal(raw, &cfg) == nil {
			auths = cfg.Auths
		}
	} else if raw, err := base64.StdEncoding.DecodeString(obj.Str(sec, "data", ".dockercfg")); err == nil && len(raw) > 0 && len(raw) < 1<<20 {
		_ = json.Unmarshal(raw, &auths)
	}
	for key, a := range auths {
		u, p := a.Username, a.Password
		if a.Auth != "" {
			if dec, err := base64.StdEncoding.DecodeString(a.Auth); err == nil {
				u, p, _ = strings.Cut(string(dec), ":")
			}
		}
		if u == "" && p == "" {
			continue
		}
		out[configHost(key)] = [2]string{u, p}
	}
	return out
}

// configHost normalizes a docker config key ("https://index.docker.io/v1/", "ghcr.io", "https://ghcr.io") to a host.
func configHost(key string) string {
	h := strings.TrimPrefix(strings.TrimPrefix(key, "https://"), "http://")
	h, _, _ = strings.Cut(h, "/")
	return credentialHost(strings.ToLower(h))
}

// Repository is the registry repository of an image or OCI chart reference: no scheme, tag or digest; Docker Hub
// names completed (nginx → docker.io/library/nginx).
func Repository(ref string) (string, error) {
	r := strings.TrimPrefix(ref, "oci://")
	r, _, _ = strings.Cut(r, "@")
	if i := strings.LastIndex(r, ":"); i > strings.LastIndex(r, "/") {
		r = r[:i]
	}
	if r == "" || strings.ContainsAny(r, " \t\n") {
		return "", fmt.Errorf("not an image reference: %q", ref)
	}
	first, rest, hasSlash := strings.Cut(r, "/")
	if !hasSlash {
		return "docker.io/library/" + r, nil
	}
	if !strings.ContainsAny(first, ".:") && first != "localhost" {
		return "docker.io/" + r, nil
	}
	if first == "docker.io" && !strings.Contains(rest, "/") {
		return "docker.io/library/" + rest, nil
	}
	return r, nil
}

func display(e Expectation) string {
	d := e.Digest
	if len(d) > 19 {
		d = d[:19] + "…"
	}
	ref := e.Ref
	if i := strings.Index(ref, "@"); i >= 0 {
		ref = ref[:i]
	}
	return ref + "@" + d
}

func statusLabel(s string) string {
	switch s {
	case "untrusted":
		return "signed by an untrusted signer"
	case "unsigned":
		return "unsigned"
	}
	return s
}
