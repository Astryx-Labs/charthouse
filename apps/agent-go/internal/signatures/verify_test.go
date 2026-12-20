package signatures

import (
	"strings"
	"testing"
)

var (
	gha   = Signer{Name: "CI", Kind: "keyless", Issuer: ghIssuer, Identity: ghIdentity, IdentityMatch: "exact", TrustedFor: "both"}
	ghaRe = Signer{Name: "CI any branch", Kind: "keyless", Issuer: ghIssuer, Identity: `https://github\.com/acme/web/\.github/workflows/release\.yml@refs/heads/.+`, IdentityMatch: "regexp", TrustedFor: "images"}
)

func TestVerifyBundle(t *testing.T) {
	s := newSigstore(t)
	root, err := ParseTrustedRoot(s.rootJSON)
	if err != nil {
		t.Fatal(err)
	}
	d := testDigest("web")
	b, err := ParseBundle(s.bundleJSON(t, ghIdentity, ghIssuer, statement(d, CosignSignPredicateType)))
	if err != nil {
		t.Fatal(err)
	}
	m := Material{Root: root}
	for _, sg := range []Signer{gha, ghaRe} {
		res, err := VerifyEntity(b, nil, d, sg, m)
		if err != nil {
			t.Fatalf("%s: %v", sg.Name, err)
		}
		if v := verifiedBy("referrers", res); v.Identity != ghIdentity || v.Issuer != ghIssuer {
			t.Errorf("verified by %+v", v)
		}
	}
	// Another identity, another issuer, a regexp that only matches unanchored, another digest: no.
	for name, c := range map[string]struct {
		s Signer
		d string
	}{
		"identity":   {Signer{Name: "x", Kind: "keyless", Issuer: ghIssuer, Identity: "https://github.com/evil/web/.github/workflows/release.yml@refs/heads/main", IdentityMatch: "exact"}, d},
		"issuer":     {Signer{Name: "x", Kind: "keyless", Issuer: "https://accounts.google.com", Identity: ghIdentity, IdentityMatch: "exact"}, d},
		"unanchored": {Signer{Name: "x", Kind: "keyless", Issuer: ghIssuer, Identity: `acme/web`, IdentityMatch: "regexp"}, d},
		"digest":     {gha, testDigest("other")},
	} {
		if _, err := VerifyEntity(b, nil, c.d, c.s, m); err == nil {
			t.Errorf("%s: verified", name)
		}
	}
	// An attestation about the digest (an SBOM), signed by the trusted signer, isn't a signature.
	att, _ := ParseBundle(s.bundleJSON(t, ghIdentity, ghIssuer, statement(d, "https://cyclonedx.org/bom")))
	if _, err := VerifyEntity(att, nil, d, gha, m); err == nil || !strings.Contains(err.Error(), "attestation") {
		t.Errorf("attestation: %v", err)
	}
	// Another Sigstore's trusted root: no.
	other, _ := ParseTrustedRoot(newSigstore(t).rootJSON)
	if _, err := VerifyEntity(b, nil, d, gha, Material{Root: other}); err == nil {
		t.Error("verified against another trusted root")
	}
}

func TestVerifyLegacyTag(t *testing.T) {
	s := newSigstore(t)
	root, _ := ParseTrustedRoot(s.rootJSON)
	d := testDigest("web")
	l := s.legacy(t, ghIdentity, ghIssuer, simpleSigning(d))
	b, err := LegacyBundle(l)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyEntity(b, l.Payload, d, gha, Material{Root: root}); err != nil {
		t.Fatal(err)
	}
	// The payload names another digest: a valid signature, for something else.
	other := testDigest("other")
	lo := s.legacy(t, ghIdentity, ghIssuer, simpleSigning(other))
	bo, _ := LegacyBundle(lo)
	if _, err := VerifyEntity(bo, lo.Payload, d, gha, Material{Root: root}); err == nil || !strings.Contains(err.Error(), "not "+d) {
		t.Errorf("other digest: %v", err)
	}
	// A swapped payload doesn't match the signature.
	if _, err := VerifyEntity(b, simpleSigning(d)[1:], d, gha, Material{Root: root}); err == nil {
		t.Error("tampered payload verified")
	}
	// No Rekor entry: can't verify.
	l.Bundle = ""
	if _, err := LegacyBundle(l); err == nil {
		t.Error("no tlog entry accepted")
	}
}

func TestVerifyKeySigner(t *testing.T) {
	s := newSigstore(t)
	root, _ := ParseTrustedRoot(s.rootJSON)
	d := testDigest("web")
	l, pub := s.keyLegacy(t, simpleSigning(d))
	b, err := LegacyBundle(l)
	if err != nil {
		t.Fatal(err)
	}
	key := Signer{Name: "Release key", Kind: "key", KeyRef: "security/cosign", TrustedFor: "images"}
	if _, err := VerifyEntity(b, l.Payload, d, key, Material{Root: root, Key: parseKey(t, pub)}); err != nil {
		t.Fatal(err)
	}
	_, otherPub := s.keyLegacy(t, simpleSigning(d))
	if _, err := VerifyEntity(b, l.Payload, d, key, Material{Root: root, Key: parseKey(t, otherPub)}); err == nil {
		t.Error("verified with another key")
	}
	if _, err := VerifyEntity(b, l.Payload, d, key, Material{Root: root}); err == nil {
		t.Error("verified without a key")
	}
}
