package signatures

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/opencontainers/go-digest"
	ocispec "github.com/opencontainers/image-spec/specs-go/v1"
	"oras.land/oras-go/v2/content"
	"oras.land/oras-go/v2/errdef"
	"oras.land/oras-go/v2/registry/remote"
	"oras.land/oras-go/v2/registry/remote/auth"
	"oras.land/oras-go/v2/registry/remote/errcode"
)

// Limits on everything read from a registry (the registry is untrusted input).
const (
	// MaxManifestBytes caps a manifest, the referrers list and a referrers index.
	MaxManifestBytes = 256 * 1024
	// MaxBundleBytes caps one Sigstore bundle or simple-signing payload.
	MaxBundleBytes = 1024 * 1024
	// MaxSignatures caps how many referrers bundles or `.sig` layers are tried per digest.
	MaxSignatures = 20
	// FetchTimeout caps one HTTP request to a registry.
	FetchTimeout = 30 * time.Second
)

const (
	bundleMediaTypePrefix = "application/vnd.dev.sigstore.bundle"
	simpleSigningType     = "application/vnd.dev.cosign.simplesigning.v1+json"
)

// Annotations cosign puts on legacy `.sig` layers.
const (
	annSignature   = "dev.cosignproject.cosign/signature"
	annCertificate = "dev.sigstore.cosign/certificate"
	annChain       = "dev.sigstore.cosign/chain"
	annBundle      = "dev.sigstore.cosign/bundle"
)

// LegacySignature is one layer of a legacy `sha256-<hex>.sig` manifest.
type LegacySignature struct {
	// Payload is the simple-signing JSON that was signed.
	Payload []byte
	// Signature is base64; Certificate and Chain are PEM (keyless); Bundle is cosign's Rekor bundle JSON.
	Signature, Certificate, Chain, Bundle string
}

// Found is what a registry holds for one digest.
type Found struct {
	// Bundles are Sigstore bundles attached as OCI 1.1 referrers (or the referrers tag schema).
	Bundles [][]byte
	// Legacy are the layers of the `sha256-<hex>.sig` tag.
	Legacy []LegacySignature
}

// Registry fetches signatures for one digest of one repository.
type Registry interface {
	Signatures(ctx context.Context, repository, digest string) (Found, error)
}

// Credentials gives a registry login for a host ("" when there's none: anonymous).
type Credentials func(host string) (username, password string)

// OCIRegistry is Registry over the OCI distribution API (oras-go): referrers (with the tag-schema fallback) and the
// legacy `.sig` tag, every response capped. Plain HTTP only for a localhost registry.
type OCIRegistry struct {
	Credentials Credentials
	// HTTP is the client to use (tests); default one with FetchTimeout.
	HTTP *http.Client
}

// ErrUnauthorized is a registry refusing access (credentials missing or wrong).
var ErrUnauthorized = errors.New("the registry refused access")

func (r *OCIRegistry) repo(repository string) (*remote.Repository, error) {
	repo, err := remote.NewRepository(apiRepository(repository))
	if err != nil {
		return nil, err
	}
	host := repo.Reference.Registry
	repo.PlainHTTP = isLocalhost(host)
	repo.MaxMetadataBytes = MaxManifestBytes
	hc := r.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: FetchTimeout}
	}
	client := &auth.Client{Client: hc, Cache: auth.NewCache(), Header: http.Header{"User-Agent": {"charthouse-agent"}}}
	if r.Credentials != nil {
		creds := r.Credentials
		client.Credential = func(_ context.Context, hostport string) (auth.Credential, error) {
			u, p := creds(credentialHost(hostport))
			if u == "" && p == "" {
				return auth.EmptyCredential, nil
			}
			return auth.Credential{Username: u, Password: p}, nil
		}
	}
	repo.Client = client
	return repo, nil
}

// Signatures fetches the Sigstore bundles referring to digest and the legacy `.sig` tag's layers.
func (r *OCIRegistry) Signatures(ctx context.Context, repository, dgst string) (Found, error) {
	var out Found
	repo, err := r.repo(repository)
	if err != nil {
		return out, err
	}
	subject, err := repo.Resolve(ctx, dgst)
	if err != nil {
		return out, registryError(err)
	}
	var refs []ocispec.Descriptor
	err = repo.Referrers(ctx, subject, "", func(page []ocispec.Descriptor) error {
		for _, d := range page {
			if strings.HasPrefix(d.ArtifactType, bundleMediaTypePrefix) && len(refs) < MaxSignatures {
				refs = append(refs, d)
			}
		}
		return nil
	})
	// No referrers support and no referrers tag is "nothing attached", not an error.
	if err != nil && !errors.Is(err, errdef.ErrNotFound) {
		return out, registryError(err)
	}
	for _, d := range refs {
		m, err := fetchManifest(ctx, repo, d.Digest.String(), d.Digest)
		if err != nil {
			continue
		}
		for _, l := range m.Layers {
			if !strings.HasPrefix(l.MediaType, bundleMediaTypePrefix) {
				continue
			}
			b, err := fetchBlob(ctx, repo, l)
			if err == nil {
				out.Bundles = append(out.Bundles, b)
			}
			break // cosign writes one bundle layer per referrer
		}
	}
	// Legacy: sha256-<hex>.sig.
	tag := strings.Replace(dgst, ":", "-", 1) + ".sig"
	m, err := fetchManifest(ctx, repo, tag, "")
	if err != nil && !errors.Is(err, errdef.ErrNotFound) {
		if len(out.Bundles) == 0 {
			return out, registryError(err)
		}
		return out, nil
	}
	if m != nil {
		for _, l := range m.Layers {
			if len(out.Legacy) >= MaxSignatures {
				break
			}
			if l.MediaType != simpleSigningType || l.Annotations[annSignature] == "" {
				continue
			}
			payload, err := fetchBlob(ctx, repo, l)
			if err != nil {
				continue
			}
			out.Legacy = append(out.Legacy, LegacySignature{Payload: payload, Signature: l.Annotations[annSignature], Certificate: l.Annotations[annCertificate], Chain: l.Annotations[annChain], Bundle: l.Annotations[annBundle]})
		}
	}
	return out, nil
}

func fetchManifest(ctx context.Context, repo *remote.Repository, ref string, want digest.Digest) (*ocispec.Manifest, error) {
	ctx, cancel := context.WithTimeout(ctx, FetchTimeout)
	defer cancel()
	desc, rc, err := repo.Manifests().FetchReference(ctx, ref)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	if desc.Size > MaxManifestBytes {
		return nil, fmt.Errorf("manifest %s over %d bytes", ref, MaxManifestBytes)
	}
	b, err := content.ReadAll(rc, desc)
	if err != nil {
		return nil, err
	}
	if want != "" && desc.Digest != want {
		return nil, fmt.Errorf("manifest digest %s isn't %s", desc.Digest, want)
	}
	var m ocispec.Manifest
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, err
	}
	return &m, nil
}

func fetchBlob(ctx context.Context, repo *remote.Repository, d ocispec.Descriptor) ([]byte, error) {
	if d.Size <= 0 || d.Size > MaxBundleBytes {
		return nil, fmt.Errorf("blob %s: size %d outside 1..%d", d.Digest, d.Size, MaxBundleBytes)
	}
	ctx, cancel := context.WithTimeout(ctx, FetchTimeout)
	defer cancel()
	rc, err := repo.Blobs().Fetch(ctx, d)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	// Verifies size and digest against the descriptor.
	return content.ReadAll(io.LimitReader(rc, MaxBundleBytes+1), d)
}

func registryError(err error) error {
	if errors.Is(err, auth.ErrBasicCredentialNotFound) {
		return fmt.Errorf("%w (401, no credentials for it)", ErrUnauthorized)
	}
	var resp *errcode.ErrorResponse
	if errors.As(err, &resp) && (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) {
		return fmt.Errorf("%w (%d)", ErrUnauthorized, resp.StatusCode)
	}
	return errors.New(trimErr(err))
}

func trimErr(err error) string {
	s := err.Error()
	if len(s) > 300 {
		s = s[:300]
	}
	return s
}

func isLocalhost(host string) bool {
	h := host
	if i := strings.LastIndex(h, ":"); i > 0 && !strings.HasSuffix(h, "]") {
		h = h[:i]
	}
	return h == "localhost" || h == "127.0.0.1" || h == "[::1]"
}

// apiRepository is where the API lives for a repository: Docker Hub's is registry-1.docker.io.
func apiRepository(repository string) string {
	host, rest, _ := strings.Cut(repository, "/")
	if host == "docker.io" || host == "index.docker.io" {
		return "registry-1.docker.io/" + rest
	}
	return repository
}

// credentialHost is the host pull secrets name: Docker Hub as docker.io.
func credentialHost(host string) string {
	switch host {
	case "registry-1.docker.io", "index.docker.io":
		return "docker.io"
	}
	return host
}
