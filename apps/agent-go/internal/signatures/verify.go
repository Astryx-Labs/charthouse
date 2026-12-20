package signatures

import (
	"bytes"
	"crypto"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"strings"
	"time"

	protobundle "github.com/sigstore/protobuf-specs/gen/pb-go/bundle/v1"
	protocommon "github.com/sigstore/protobuf-specs/gen/pb-go/common/v1"
	protorekor "github.com/sigstore/protobuf-specs/gen/pb-go/rekor/v1"
	"github.com/sigstore/sigstore-go/pkg/bundle"
	"github.com/sigstore/sigstore-go/pkg/root"
	"github.com/sigstore/sigstore-go/pkg/verify"
	"github.com/sigstore/sigstore/pkg/signature"
)

// CosignSignPredicateType is the in-toto predicate cosign 3 signs images with (DSSE in a Sigstore bundle, attached
// as an OCI 1.1 referrer). Attestations (SBOM, SLSA) are bundles too, with other predicates: never a signature.
const CosignSignPredicateType = "https://sigstore.dev/cosign/sign/v1"

// Signer is a trusted signer as the hub sends it (signatureTrust.signers).
type Signer struct {
	Name          string
	Kind          string // keyless | key
	Issuer        string
	Identity      string
	IdentityMatch string // exact | regexp
	KeyRef        string
	TrustedFor    string // images | charts | both
}

// AppliesTo is core/signatures appliesTo.
func (s Signer) AppliesTo(subject string) bool {
	return s.TrustedFor == "both" || (subject == "image" && s.TrustedFor == "images") || (subject == "chart" && s.TrustedFor == "charts")
}

// Material is what verification needs: the Sigstore trusted root, and for a key signer its public key.
type Material struct {
	Root root.TrustedMaterial
	Key  crypto.PublicKey
}

// Verified is a signature that verified, and how.
type Verified struct {
	// Method is "referrers" (a Sigstore bundle) or "tag" (the legacy `.sig` tag).
	Method string
	// Identity and Issuer of a keyless signature (the certificate's SAN and OIDC issuer).
	Identity, Issuer string
}

// ParseTrustedRoot reads trusted_root.json.
func ParseTrustedRoot(text string) (*root.TrustedRoot, error) {
	if len(text) > 256*1024 {
		return nil, errors.New("trusted root over 256 KiB")
	}
	return root.NewTrustedRootFromJSON([]byte(text))
}

// identityPolicy is cosign's --certificate-identity[-regexp] / --certificate-oidc-issuer for a keyless signer, or
// the key for a key signer. A regular expression is anchored at both ends, as core/signatures identityMatches does.
func identityPolicy(s Signer) (verify.PolicyOption, error) {
	if s.Kind == "key" {
		return verify.WithKey(), nil
	}
	if s.Issuer == "" || s.Identity == "" {
		return nil, fmt.Errorf("signer %s has no issuer or identity", s.Name)
	}
	san, sanRe := s.Identity, ""
	if s.IdentityMatch == "regexp" {
		san, sanRe = "", "^(?:"+strings.TrimSuffix(strings.TrimPrefix(s.Identity, "^"), "$")+")$"
	}
	id, err := verify.NewShortCertificateIdentity(s.Issuer, "", san, sanRe)
	if err != nil {
		return nil, fmt.Errorf("signer %s: %w", s.Name, err)
	}
	return verify.WithCertificateIdentity(id), nil
}

func trusted(s Signer, m Material) (root.TrustedMaterial, error) {
	if m.Root == nil {
		return nil, errors.New("no Sigstore trusted root")
	}
	if s.Kind != "key" {
		return m.Root, nil
	}
	if m.Key == nil {
		return nil, fmt.Errorf("no public key for %s", s.Name)
	}
	v, err := signature.LoadDefaultVerifier(m.Key)
	if err != nil {
		return nil, fmt.Errorf("public key of %s: %w", s.Name, err)
	}
	key := root.NewExpiringKey(v, time.Time{}, time.Time{}) // a trusted signer's key doesn't expire on its own
	return root.TrustedMaterialCollection{m.Root, root.NewTrustedPublicKeyMaterial(func(string) (root.TimeConstrainedVerifier, error) { return key, nil })}, nil
}

// requireSCT: keyless certificates must carry Fulcio's embedded SCT, as cosign verify checks by default. Tests turn
// it off (sigstore-go's virtual Sigstore issues certificates without one).
var requireSCT = true

// verifier is cosign verify's defaults: a transparency-log entry, and a time it's checked at (the log's integrated
// time or a signed timestamp); keyless certificates also need their embedded SCT.
func verifier(s Signer, tm root.TrustedMaterial) (*verify.Verifier, error) {
	opts := []verify.VerifierOption{verify.WithTransparencyLog(1), verify.WithObserverTimestamps(1)}
	if s.Kind != "key" && requireSCT {
		opts = append(opts, verify.WithSignedCertificateTimestamps(1))
	}
	return verify.NewVerifier(tm, opts...)
}

// VerifyEntity verifies one signed entity for digest (sha256:<hex>) against one signer: a DSSE bundle must be cosign's
// signature statement about that digest; a message signature (the legacy `.sig` form) must be over a simple-signing
// payload naming that digest.
func VerifyEntity(e verify.SignedEntity, payload []byte, dgst string, s Signer, m Material) (*verify.VerificationResult, error) {
	hexDigest, ok := strings.CutPrefix(dgst, "sha256:")
	raw, err := hex.DecodeString(hexDigest)
	if !ok || err != nil || len(raw) != 32 {
		return nil, fmt.Errorf("not a sha256 digest: %s", dgst)
	}
	tm, err := trusted(s, m)
	if err != nil {
		return nil, err
	}
	v, err := verifier(s, tm)
	if err != nil {
		return nil, err
	}
	who, err := identityPolicy(s)
	if err != nil {
		return nil, err
	}
	sc, err := e.SignatureContent()
	if err != nil {
		return nil, err
	}
	if sc.EnvelopeContent() != nil {
		res, err := v.Verify(e, verify.NewPolicy(verify.WithArtifactDigest("sha256", raw), who))
		if err != nil {
			return nil, err
		}
		if res.Statement == nil || res.Statement.GetPredicateType() != CosignSignPredicateType {
			return nil, errors.New("the bundle is an attestation, not a cosign signature")
		}
		return res, nil
	}
	if payload == nil {
		return nil, errors.New("a message signature without its payload")
	}
	if err := payloadNames(payload, dgst); err != nil {
		return nil, err
	}
	return v.Verify(e, verify.NewPolicy(verify.WithArtifact(bytes.NewReader(payload)), who))
}

// payloadNames checks a cosign simple-signing payload signs this very digest.
func payloadNames(payload []byte, dgst string) error {
	var p struct {
		Critical struct {
			Image struct {
				Digest string `json:"docker-manifest-digest"`
			} `json:"image"`
			Type string `json:"type"`
		} `json:"critical"`
	}
	if err := json.Unmarshal(payload, &p); err != nil {
		return errors.New("the signed payload isn't cosign's simple-signing JSON")
	}
	if p.Critical.Image.Digest != dgst {
		return fmt.Errorf("the signature is for %s, not %s", p.Critical.Image.Digest, dgst)
	}
	return nil
}

// ParseBundle reads a Sigstore bundle (JSON), v0.3 or later as cosign 3 writes them.
func ParseBundle(b []byte) (*bundle.Bundle, error) {
	var out bundle.Bundle
	if err := out.UnmarshalJSON(b); err != nil {
		return nil, err
	}
	if !out.MinVersion("v0.3") {
		return nil, errors.New("bundle version too old")
	}
	return &out, nil
}

// rekorBundle is cosign's `dev.sigstore.cosign/bundle` annotation.
type rekorBundle struct {
	SignedEntryTimestamp string `json:"SignedEntryTimestamp"`
	Payload              struct {
		Body           string `json:"body"`
		IntegratedTime int64  `json:"integratedTime"`
		LogIndex       int64  `json:"logIndex"`
		LogID          string `json:"logID"`
	} `json:"Payload"`
}

// LegacyBundle turns a legacy `.sig` layer into a v0.1 Sigstore bundle (message signature over the payload, the
// certificate or a key hint, the Rekor entry with its signed entry timestamp), so it verifies like any bundle. A
// signature without a Rekor entry can't verify (cosign's default too).
func LegacyBundle(l LegacySignature) (*bundle.Bundle, error) {
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(l.Signature))
	if err != nil {
		return nil, errors.New("signature annotation isn't base64")
	}
	if l.Bundle == "" {
		return nil, errors.New("no transparency-log entry (signed without Rekor)")
	}
	var rb rekorBundle
	if err := json.Unmarshal([]byte(l.Bundle), &rb); err != nil {
		return nil, errors.New("the Rekor bundle annotation isn't JSON")
	}
	body, err := base64.StdEncoding.DecodeString(rb.Payload.Body)
	if err != nil {
		return nil, errors.New("the Rekor entry body isn't base64")
	}
	set, err := base64.StdEncoding.DecodeString(rb.SignedEntryTimestamp)
	if err != nil {
		return nil, errors.New("the signed entry timestamp isn't base64")
	}
	logID, err := hex.DecodeString(rb.Payload.LogID)
	if err != nil {
		return nil, errors.New("the Rekor log id isn't hex")
	}
	var kind struct {
		Kind       string `json:"kind"`
		APIVersion string `json:"apiVersion"`
	}
	if err := json.Unmarshal(body, &kind); err != nil || kind.Kind == "" {
		return nil, errors.New("the Rekor entry body isn't an entry")
	}
	vm := &protobundle.VerificationMaterial{TlogEntries: []*protorekor.TransparencyLogEntry{{
		LogIndex:          rb.Payload.LogIndex,
		LogId:             &protocommon.LogId{KeyId: logID},
		KindVersion:       &protorekor.KindVersion{Kind: kind.Kind, Version: kind.APIVersion},
		IntegratedTime:    rb.Payload.IntegratedTime,
		InclusionPromise:  &protorekor.InclusionPromise{SignedEntryTimestamp: set},
		CanonicalizedBody: body,
	}}}
	if l.Certificate != "" {
		// The leaf only: the chain up to Fulcio's root comes from the trusted root, never from the registry.
		blk, _ := pem.Decode([]byte(l.Certificate))
		if blk == nil || blk.Type != "CERTIFICATE" {
			return nil, errors.New("the certificate annotation isn't a PEM certificate")
		}
		vm.Content = &protobundle.VerificationMaterial_X509CertificateChain{X509CertificateChain: &protocommon.X509CertificateChain{Certificates: []*protocommon.X509Certificate{{RawBytes: blk.Bytes}}}}
	} else {
		vm.Content = &protobundle.VerificationMaterial_PublicKey{PublicKey: &protocommon.PublicKeyIdentifier{Hint: "key"}}
	}
	sum := sha256.Sum256(l.Payload)
	digest := sum[:]
	pb := &protobundle.Bundle{
		MediaType:            "application/vnd.dev.sigstore.bundle+json;version=0.1",
		VerificationMaterial: vm,
		Content: &protobundle.Bundle_MessageSignature{MessageSignature: &protocommon.MessageSignature{
			MessageDigest: &protocommon.HashOutput{Algorithm: protocommon.HashAlgorithm_SHA2_256, Digest: digest},
			Signature:     sig,
		}},
	}
	return bundle.NewBundle(pb)
}
