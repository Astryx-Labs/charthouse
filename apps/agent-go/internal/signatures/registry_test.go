package signatures

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// ociRegistry is a minimal OCI distribution registry for one repository: manifests by tag or digest, blobs, and the
// referrers API (or not), behind basic auth when user is set.
type ociRegistry struct {
	manifests map[string][]byte // digest → bytes
	tags      map[string]string // tag → digest
	blobs     map[string][]byte
	// referrers: subject digest → descriptors (nil map: the registry has no referrers API).
	referrers  map[string][]map[string]any
	user, pass string
}

func newOCIRegistry() *ociRegistry {
	return &ociRegistry{manifests: map[string][]byte{}, tags: map[string]string{}, blobs: map[string][]byte{}, referrers: map[string][]map[string]any{}}
}

func sha(b []byte) string {
	s := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(s[:])
}

func (r *ociRegistry) blob(b []byte) map[string]any {
	d := sha(b)
	r.blobs[d] = b
	return map[string]any{"digest": d, "size": len(b)}
}

func (r *ociRegistry) manifest(m map[string]any) (string, int) {
	m["schemaVersion"] = 2
	m["mediaType"] = "application/vnd.oci.image.manifest.v1+json"
	b, _ := json.Marshal(m)
	d := sha(b)
	r.manifests[d] = b
	return d, len(b)
}

// image pushes an image manifest and returns its digest.
func (r *ociRegistry) image(tag string) string {
	cfg := r.blob([]byte(`{"tag":"` + tag + `"}`))
	cfg["mediaType"] = "application/vnd.oci.image.config.v1+json"
	d, _ := r.manifest(map[string]any{"config": cfg, "layers": []any{}})
	r.tags[tag] = d
	return d
}

// attachBundle attaches a Sigstore bundle as cosign 3 does: a referrer whose one layer is the bundle.
func (r *ociRegistry) attachBundle(subject string, bundle []byte) {
	cfg := r.blob([]byte("{}"))
	cfg["mediaType"] = "application/vnd.oci.empty.v1+json"
	layer := r.blob(bundle)
	layer["mediaType"] = "application/vnd.dev.sigstore.bundle.v0.3+json"
	at := "application/vnd.dev.sigstore.bundle.v0.3+json"
	d, n := r.manifest(map[string]any{"artifactType": at, "config": cfg, "layers": []any{layer}, "subject": map[string]any{"mediaType": "application/vnd.oci.image.manifest.v1+json", "digest": subject, "size": len(r.manifests[subject])}})
	r.referrers[subject] = append(r.referrers[subject], map[string]any{"mediaType": "application/vnd.oci.image.manifest.v1+json", "digest": d, "size": n, "artifactType": at})
}

// attachLegacy writes the `sha256-<hex>.sig` tag.
func (r *ociRegistry) attachLegacy(subject string, sigs ...LegacySignature) {
	cfg := r.blob([]byte("{}"))
	cfg["mediaType"] = "application/vnd.oci.image.config.v1+json"
	var layers []any
	for _, s := range sigs {
		l := r.blob(s.Payload)
		l["mediaType"] = simpleSigningType
		l["annotations"] = map[string]any{annSignature: s.Signature, annCertificate: s.Certificate, annBundle: s.Bundle}
		layers = append(layers, l)
	}
	d, _ := r.manifest(map[string]any{"config": cfg, "layers": layers})
	r.tags[strings.Replace(subject, ":", "-", 1)+".sig"] = d
}

func (r *ociRegistry) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if r.user != "" {
		if u, p, ok := req.BasicAuth(); !ok || u != r.user || p != r.pass {
			w.Header().Set("WWW-Authenticate", `Basic realm="test"`)
			w.WriteHeader(401)
			_, _ = w.Write([]byte(`{"errors":[{"code":"UNAUTHORIZED","message":"authentication required"}]}`))
			return
		}
	}
	p := strings.TrimPrefix(req.URL.Path, "/v2/acme/web/")
	switch {
	case req.URL.Path == "/v2/":
		w.WriteHeader(200)
	case strings.HasPrefix(p, "manifests/"):
		ref := strings.TrimPrefix(p, "manifests/")
		if d, ok := r.tags[ref]; ok {
			ref = d
		}
		b, ok := r.manifests[ref]
		if !ok {
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`{"errors":[{"code":"MANIFEST_UNKNOWN","message":"not found"}]}`))
			return
		}
		w.Header().Set("Content-Type", "application/vnd.oci.image.manifest.v1+json")
		w.Header().Set("Docker-Content-Digest", ref)
		if req.Method == http.MethodHead {
			w.Header().Set("Content-Length", itoa(len(b)))
			return
		}
		_, _ = w.Write(b)
	case strings.HasPrefix(p, "blobs/"):
		b, ok := r.blobs[strings.TrimPrefix(p, "blobs/")]
		if !ok {
			w.WriteHeader(404)
			return
		}
		_, _ = w.Write(b)
	case strings.HasPrefix(p, "referrers/") && r.referrers != nil:
		m := r.referrers[strings.TrimPrefix(p, "referrers/")]
		if m == nil {
			m = []map[string]any{}
		}
		w.Header().Set("Content-Type", "application/vnd.oci.image.index.v1+json")
		_ = json.NewEncoder(w).Encode(map[string]any{"schemaVersion": 2, "mediaType": "application/vnd.oci.image.index.v1+json", "manifests": m})
	default:
		w.WriteHeader(404)
	}
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func serve(t *testing.T, r *ociRegistry) string {
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)
	return strings.Replace(strings.TrimPrefix(srv.URL, "http://"), "127.0.0.1", "localhost", 1) + "/acme/web"
}

func TestOCIRegistry(t *testing.T) {
	s := newSigstore(t)
	reg := newOCIRegistry()
	d := reg.image("1.0")
	reg.attachBundle(d, s.bundleJSON(t, ghIdentity, ghIssuer, statement(d, CosignSignPredicateType)))
	reg.attachLegacy(d, s.legacy(t, ghIdentity, ghIssuer, simpleSigning(d)))
	repo := serve(t, reg)
	ctx := context.Background()

	found, err := (&OCIRegistry{}).Signatures(ctx, repo, d)
	if err != nil || len(found.Bundles) != 1 || len(found.Legacy) != 1 {
		t.Fatalf("%d %d %v", len(found.Bundles), len(found.Legacy), err)
	}
	// End to end through Check.
	c := &Checker{}
	rep := c.Check(ctx, "", []Expectation{{Digest: d, Ref: repo + ":1.0", Subject: "image", Expected: "verified", Mode: "require", Signer: "CI"}}, &Trust{TrustedRoot: s.rootJSON, Signers: []Signer{gha}})
	if rep.Refuse != "" || !strings.Contains(rep.Lines[0], "Sigstore bundle") {
		t.Fatalf("%+v", rep)
	}

	// No referrers API: the tag schema fallback finds nothing, the legacy tag still verifies.
	old := newOCIRegistry()
	old.referrers = nil
	d2 := old.image("1.0")
	old.attachLegacy(d2, s.legacy(t, ghIdentity, ghIssuer, simpleSigning(d2)))
	repo2 := serve(t, old)
	rep = c.Check(ctx, "", []Expectation{{Digest: d2, Ref: repo2, Subject: "image", Expected: "verified", Mode: "require", Signer: "CI"}}, &Trust{TrustedRoot: s.rootJSON, Signers: []Signer{gha}})
	if rep.Refuse != "" || !strings.Contains(rep.Lines[0], "legacy .sig tag") {
		t.Fatalf("%+v", rep)
	}

	// Unsigned image.
	d3 := reg.image("2.0")
	found, err = (&OCIRegistry{}).Signatures(ctx, repo, d3)
	if err != nil || len(found.Bundles)+len(found.Legacy) != 0 {
		t.Fatalf("unsigned: %d %d %v", len(found.Bundles), len(found.Legacy), err)
	}
	// An image that isn't there.
	if _, err := (&OCIRegistry{}).Signatures(ctx, repo, testDigest("nope")); err == nil {
		t.Error("missing image found")
	}
}

func TestOCIRegistryAuth(t *testing.T) {
	reg := newOCIRegistry()
	reg.user, reg.pass = "robot", "pw-"+strings.Repeat("y", 4)
	d := reg.image("1.0")
	repo := serve(t, reg)
	host := strings.SplitN(repo, "/", 2)[0]
	ctx := context.Background()
	if _, err := (&OCIRegistry{}).Signatures(ctx, repo, d); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("anonymous: %v", err)
	}
	creds := func(h string) (string, string) {
		if h == host {
			return reg.user, reg.pass
		}
		return "", ""
	}
	if _, err := (&OCIRegistry{Credentials: creds}).Signatures(ctx, repo, d); err != nil {
		t.Fatal(err)
	}
}

func TestBlobCaps(t *testing.T) {
	reg := newOCIRegistry()
	d := reg.image("1.0")
	big := []byte(`{"x":"` + strings.Repeat("a", MaxBundleBytes) + `"}`)
	reg.attachBundle(d, big)
	found, err := (&OCIRegistry{}).Signatures(context.Background(), serve(t, reg), d)
	if err != nil || len(found.Bundles) != 0 {
		t.Fatalf("oversized bundle fetched: %d %v", len(found.Bundles), err)
	}
	if !isLocalhost("localhost:5000") || !isLocalhost("127.0.0.1:1") || isLocalhost("ghcr.io") || isLocalhost("localhost.evil.com") {
		t.Error("isLocalhost")
	}
}
