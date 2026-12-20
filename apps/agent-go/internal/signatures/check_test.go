package signatures

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"strings"
	"testing"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/fakekube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
)

// memRegistry is a Registry holding signatures by digest, recording the credentials it was built with.
type memRegistry struct {
	found map[string]Found
	err   error
	creds Credentials
	repos []string
}

func (m *memRegistry) Signatures(_ context.Context, repository, dgst string) (Found, error) {
	m.repos = append(m.repos, repository)
	return m.found[dgst], m.err
}

func kubeFor(t *testing.T, data map[string]any) (*fakekube.Cluster, kube.Client) {
	t.Helper()
	c := fakekube.New(data)
	t.Cleanup(c.Close)
	cfg, err := kube.ConfigFromEnv(func(k string) string {
		if k == "KUBE_API_URL" {
			return c.URL()
		}
		return ""
	})
	if err != nil {
		t.Fatal(err)
	}
	k, err := kube.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return c, k
}

func checker(t *testing.T, data map[string]any, reg *memRegistry) *Checker {
	_, k := kubeFor(t, data)
	return &Checker{Kube: k, Registry: func(c Credentials) Registry { reg.creds = c; return reg }}
}

func TestCheck(t *testing.T) {
	s := newSigstore(t)
	signed, unsigned, other := testDigest("signed"), testDigest("unsigned"), testDigest("other")
	reg := &memRegistry{found: map[string]Found{
		signed: {Bundles: [][]byte{s.bundleJSON(t, ghIdentity, ghIssuer, statement(signed, CosignSignPredicateType))}},
		// Signed, but by someone else.
		other: {Legacy: []LegacySignature{s.legacy(t, "https://github.com/evil/web/.github/workflows/x.yml@refs/heads/main", ghIssuer, simpleSigning(other))}},
	}}
	trust := &Trust{TrustedRoot: s.rootJSON, Signers: []Signer{gha}}
	ctx := context.Background()
	exp := func(d, mode, expected, signer string) Expectation {
		return Expectation{Digest: d, Ref: "ghcr.io/acme/web:1.2.0", Subject: "image", Expected: expected, Mode: mode, Signer: signer}
	}

	rep := checker(t, nil, reg).Check(ctx, "web", []Expectation{exp(signed, "require", "verified", "CI")}, trust)
	if rep.Refuse != "" || len(rep.Lines) != 1 || !strings.Contains(rep.Lines[0], "signature verified: image ghcr.io/acme/web:1.2.0@sha256:") || !strings.Contains(rep.Lines[0], "by CI ("+ghIdentity) {
		t.Fatalf("%+v", rep)
	}
	if reg.repos[0] != "ghcr.io/acme/web" {
		t.Errorf("repository %v", reg.repos)
	}

	// require: unsigned, signed by another identity, no trusted root, an unknown signer → refused.
	for name, c := range map[string]struct {
		e     Expectation
		trust *Trust
		want  string
	}{
		"unsigned":  {exp(unsigned, "require", "verified", "CI"), trust, "no signature found"},
		"identity":  {exp(other, "require", "verified", "CI"), trust, "doesn't verify against CI"},
		"no root":   {exp(signed, "require", "verified", "CI"), &Trust{Signers: trust.Signers}, "no Sigstore trusted root"},
		"no trust":  {exp(signed, "require", "verified", "CI"), nil, "no Sigstore trusted root"},
		"signer":    {exp(signed, "require", "verified", "Gone"), trust, `signer "Gone"`},
		"bad root":  {exp(signed, "require", "verified", "CI"), &Trust{TrustedRoot: "{}", Signers: trust.Signers}, "doesn't parse"},
		"other sig": {exp(signed, "require", "verified", "CI"), &Trust{TrustedRoot: newSigstore(t).rootJSON, Signers: trust.Signers}, "doesn't verify"},
	} {
		rep := checker(t, nil, reg).Check(ctx, "web", []Expectation{c.e}, c.trust)
		if !strings.Contains(rep.Refuse, c.want) || !strings.HasSuffix(rep.Refuse, "Nothing was applied.") {
			t.Errorf("%s: %+v", name, rep)
		}
	}

	// warn never blocks, whatever happens; a null signer tries every signer trusted for the subject.
	rep = checker(t, nil, reg).Check(ctx, "web", []Expectation{exp(unsigned, "warn", "unsigned", ""), exp(other, "warn", "untrusted", ""), exp(signed, "warn", "verified", "")}, trust)
	if rep.Refuse != "" || len(rep.Lines) != 3 || !strings.Contains(rep.Lines[0], "warn, not blocking") || !strings.Contains(rep.Lines[1], "warn, not blocking") || !strings.Contains(rep.Lines[2], "signature verified") {
		t.Fatalf("%+v", rep)
	}

	// off and not_checked are skipped; require let through by an exception is reported, not verified.
	reg.repos = nil
	rep = checker(t, nil, reg).Check(ctx, "web", []Expectation{exp(unsigned, "off", "unsigned", ""), exp(unsigned, "require", "not_checked", ""), exp(unsigned, "require", "unsigned", "")}, trust)
	if rep.Refuse != "" || len(rep.Lines) != 1 || !strings.Contains(rep.Lines[0], "signature exception") || len(reg.repos) != 0 {
		t.Fatalf("%+v %v", rep, reg.repos)
	}

	// A registry that refuses access: could not verify, refused under require, with what the agent had.
	denied := &memRegistry{err: ErrUnauthorized}
	rep = checker(t, nil, denied).Check(ctx, "web", []Expectation{exp(signed, "require", "verified", "CI")}, trust)
	if !strings.Contains(rep.Refuse, "could not verify: registry ghcr.io") || !strings.Contains(rep.Refuse, "no image pull secrets on the service accounts of web") {
		t.Fatalf("%+v", rep)
	}
}

func dockerSecret(host, user, pass string) map[string]any {
	cfg, _ := json.Marshal(map[string]any{"auths": map[string]any{host: map[string]any{"auth": base64.StdEncoding.EncodeToString([]byte(user + ":" + pass))}}})
	return map[string]any{"type": "kubernetes.io/dockerconfigjson", "data": map[string]any{".dockerconfigjson": base64.StdEncoding.EncodeToString(cfg)}}
}

func TestPullCredentials(t *testing.T) {
	s := newSigstore(t)
	d := testDigest("signed")
	reg := &memRegistry{found: map[string]Found{d: {Bundles: [][]byte{s.bundleJSON(t, ghIdentity, ghIssuer, statement(d, CosignSignPredicateType))}}}}
	user, pass := "robot", "pw-"+strings.Repeat("x", 4)
	data := map[string]any{
		"/api/v1/namespaces/web/serviceaccounts": []any{
			map[string]any{"metadata": map[string]any{"name": "default"}, "imagePullSecrets": []any{map[string]any{"name": "ghcr"}, map[string]any{"name": "missing"}}},
		},
		"/api/v1/namespaces/web/secrets/ghcr": dockerSecret("https://ghcr.io", user, pass),
	}
	rep := checker(t, data, reg).Check(context.Background(), "web", []Expectation{{Digest: d, Ref: "ghcr.io/acme/web", Subject: "image", Expected: "verified", Mode: "require", Signer: "CI"}}, &Trust{TrustedRoot: s.rootJSON, Signers: []Signer{gha}})
	if rep.Refuse != "" {
		t.Fatal(rep.Refuse)
	}
	if u, p := reg.creds("ghcr.io"); u != user || p != pass {
		t.Errorf("ghcr.io credentials %q %q", u, p)
	}
	if u, _ := reg.creds("docker.io"); u != "" {
		t.Errorf("docker.io credentials %q", u)
	}
	hub := dockerConfig(dockerSecret("https://index.docker.io/v1/", "u", "p"))
	if hub["docker.io"] != [2]string{"u", "p"} {
		t.Errorf("docker hub %v", hub)
	}
}

func TestKeySignerSecret(t *testing.T) {
	s := newSigstore(t)
	d := testDigest("signed")
	l, pub := s.keyLegacy(t, simpleSigning(d))
	reg := &memRegistry{found: map[string]Found{d: {Legacy: []LegacySignature{l}}}}
	key := Signer{Name: "Release key", Kind: "key", KeyRef: "security/cosign", TrustedFor: "images"}
	trust := &Trust{TrustedRoot: s.rootJSON, Signers: []Signer{key}}
	e := []Expectation{{Digest: d, Ref: "registry.example.com/web", Subject: "image", Expected: "verified", Mode: "require", Signer: "Release key"}}
	ctx := context.Background()

	secret := func(k string, v []byte) map[string]any {
		return map[string]any{"data": map[string]any{k: base64.StdEncoding.EncodeToString(v)}}
	}
	rep := checker(t, map[string]any{"/api/v1/namespaces/security/secrets/cosign": secret("cosign.pub", pub)}, reg).Check(ctx, "web", e, trust)
	if rep.Refuse != "" || !strings.Contains(rep.Lines[0], "by Release key, legacy .sig tag") {
		t.Fatalf("%+v", rep)
	}
	// keyRef with an explicit data key.
	trust2 := &Trust{TrustedRoot: s.rootJSON, Signers: []Signer{{Name: "Release key", Kind: "key", KeyRef: "security/keys:release.pub", TrustedFor: "both"}}}
	rep = checker(t, map[string]any{"/api/v1/namespaces/security/secrets/keys": secret("release.pub", pub)}, reg).Check(ctx, "web", e, trust2)
	if rep.Refuse != "" {
		t.Fatal(rep.Refuse)
	}

	// No Secret; a Secret without the key; a private key (refused, never used); another key.
	priv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	der, _ := x509.MarshalECPrivateKey(priv)
	privPEM := pem.EncodeToMemory(&pem.Block{Type: "EC " + "PRIVATE KEY", Bytes: der})
	_, otherPub := s.keyLegacy(t, simpleSigning(d))
	for name, c := range map[string]struct {
		data map[string]any
		want string
	}{
		"missing":   {nil, "Secret security/cosign isn't in this cluster"},
		"no key":    {map[string]any{"/api/v1/namespaces/security/secrets/cosign": secret("other", pub)}, `has no "cosign.pub"`},
		"private":   {map[string]any{"/api/v1/namespaces/security/secrets/cosign": secret("cosign.pub", privPEM)}, "PRIVATE key"},
		"other key": {map[string]any{"/api/v1/namespaces/security/secrets/cosign": secret("cosign.pub", otherPub)}, "doesn't verify against Release key"},
	} {
		rep := checker(t, c.data, reg).Check(ctx, "web", e, trust)
		if !strings.Contains(rep.Refuse, c.want) {
			t.Errorf("%s: %+v", name, rep)
		}
	}
	// RBAC: the agent may not read the Secret.
	c, k := kubeFor(t, map[string]any{"/api/v1/namespaces/security/secrets/cosign": secret("cosign.pub", pub)})
	c.Errors["/api/v1/namespaces/security/secrets"] = 403
	rep = (&Checker{Kube: k, Registry: func(Credentials) Registry { return reg }}).Check(ctx, "web", e, trust)
	if !strings.Contains(rep.Refuse, "may not read Secret security/cosign (RBAC)") {
		t.Errorf("%+v", rep)
	}
}

func TestRepository(t *testing.T) {
	for in, want := range map[string]string{
		"nginx":                          "docker.io/library/nginx",
		"nginx:1.27":                     "docker.io/library/nginx",
		"bitnami/nginx@sha256:abc":       "docker.io/bitnami/nginx",
		"docker.io/nginx":                "docker.io/library/nginx",
		"ghcr.io/acme/web:1.2.0":         "ghcr.io/acme/web",
		"oci://ghcr.io/acme/charts/web":  "ghcr.io/acme/charts/web",
		"localhost:5000/web:1@sha256:ab": "localhost:5000/web",
		"registry.example.com:443/a/b":   "registry.example.com:443/a/b",
	} {
		if got, err := Repository(in); err != nil || got != want {
			t.Errorf("%s: %s %v", in, got, err)
		}
	}
	if apiRepository("docker.io/library/nginx") != "registry-1.docker.io/library/nginx" {
		t.Error("docker hub api host")
	}
}
