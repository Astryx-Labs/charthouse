package signatures

// Test material is made at test time by sigstore-go's virtual Sigstore (a throwaway Fulcio CA, Rekor log and TSA):
// no key or certificate is committed.

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"strings"
	"testing"
	"time"

	protobundle "github.com/sigstore/protobuf-specs/gen/pb-go/bundle/v1"
	protocommon "github.com/sigstore/protobuf-specs/gen/pb-go/common/v1"
	protodsse "github.com/sigstore/protobuf-specs/gen/pb-go/dsse"
	protorekor "github.com/sigstore/protobuf-specs/gen/pb-go/rekor/v1"
	"github.com/sigstore/sigstore-go/pkg/root"
	"github.com/sigstore/sigstore-go/pkg/testing/ca"
	"github.com/sigstore/sigstore-go/pkg/tlog"
	"github.com/sigstore/sigstore/pkg/cryptoutils"
	"google.golang.org/protobuf/encoding/protojson"
)

const (
	ghIssuer   = "https://token.actions.githubusercontent.com"
	ghIdentity = "https://github.com/acme/web/.github/workflows/release.yml@refs/heads/main"
)

func init() { requireSCT = false }

type sigstore struct {
	vs *ca.VirtualSigstore
	// rootJSON is the virtual Sigstore's trusted_root.json, as the hub sends it.
	rootJSON string
}

func newSigstore(t *testing.T) *sigstore {
	t.Helper()
	vs, err := ca.NewVirtualSigstore()
	if err != nil {
		t.Fatal(err)
	}
	tr, err := root.NewTrustedRoot(root.TrustedRootMediaType01, vs.FulcioCertificateAuthorities(), rawIDs(t, vs.CTLogs()), vs.TimestampingAuthorities(), rawIDs(t, vs.RekorLogs()))
	if err != nil {
		t.Fatal(err)
	}
	b, err := tr.MarshalJSON()
	if err != nil {
		t.Fatal(err)
	}
	return &sigstore{vs: vs, rootJSON: string(b)}
}

// rawIDs makes the virtual logs' IDs raw bytes, as a real trusted_root.json has them (the helper uses the hex text).
func rawIDs(t *testing.T, logs map[string]*root.TransparencyLog) map[string]*root.TransparencyLog {
	t.Helper()
	for k, l := range logs {
		id, err := hex.DecodeString(k)
		if err != nil {
			t.Fatal(err)
		}
		l.ID = id
	}
	return logs
}

func testDigest(seed string) string {
	s := sha256.Sum256([]byte(seed))
	return "sha256:" + hex.EncodeToString(s[:])
}

// statement is cosign 3's signature statement about digest (predicate cosign/sign/v1, or another for attestations).
func statement(dgst, predicateType string) []byte {
	b, _ := json.Marshal(map[string]any{
		"_type":         "https://in-toto.io/Statement/v1",
		"subject":       []any{map[string]any{"name": "ghcr.io/acme/web", "digest": map[string]any{"sha256": strings.TrimPrefix(dgst, "sha256:")}}},
		"predicateType": predicateType,
		"predicate":     map[string]any{},
	})
	return b
}

// bundleJSON signs a statement keylessly and returns it as a v0.3 Sigstore bundle (JSON), as cosign 3 attaches it.
func (s *sigstore) bundleJSON(t *testing.T, identity, issuer string, stmt []byte) []byte {
	t.Helper()
	e, err := s.vs.AttestAtTime(identity, issuer, stmt, time.Now().Add(5*time.Minute), true)
	if err != nil {
		t.Fatal(err)
	}
	vc, _ := e.VerificationContent()
	sc, _ := e.SignatureContent()
	env := sc.EnvelopeContent().RawEnvelope()
	payload, _ := base64.StdEncoding.DecodeString(env.Payload)
	var sigs []*protodsse.Signature
	for _, sg := range env.Signatures {
		raw, _ := base64.StdEncoding.DecodeString(sg.Sig)
		sigs = append(sigs, &protodsse.Signature{Sig: raw, Keyid: sg.KeyID})
	}
	entries, _ := e.TlogEntries()
	ts, _ := e.Timestamps()
	var rfc []*protocommon.RFC3161SignedTimestamp
	for _, x := range ts {
		rfc = append(rfc, &protocommon.RFC3161SignedTimestamp{SignedTimestamp: x})
	}
	pb := &protobundle.Bundle{
		MediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
		VerificationMaterial: &protobundle.VerificationMaterial{
			Content:                   &protobundle.VerificationMaterial_Certificate{Certificate: &protocommon.X509Certificate{RawBytes: vc.Certificate().Raw}},
			TlogEntries:               []*protorekor.TransparencyLogEntry{s.complete(t, entries[0])},
			TimestampVerificationData: &protobundle.TimestampVerificationData{Rfc3161Timestamps: rfc},
		},
		Content: &protobundle.Bundle_DsseEnvelope{DsseEnvelope: &protodsse.Envelope{Payload: payload, PayloadType: env.PayloadType, Signatures: sigs}},
	}
	b, err := protojson.Marshal(pb)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// simpleSigning is cosign's legacy payload for digest.
func simpleSigning(dgst string) []byte {
	b, _ := json.Marshal(map[string]any{"critical": map[string]any{"identity": map[string]any{"docker-reference": "ghcr.io/acme/web"}, "image": map[string]any{"docker-manifest-digest": dgst}, "type": "cosign container image signature"}, "optional": nil})
	return b
}

// complete is the entry as Rekor returns it: with its kind and version, and its signed entry timestamp (the test
// entries keep the SET to themselves; signing again with the virtual Rekor's key is as good).
func (s *sigstore) complete(t *testing.T, entry *tlog.Entry) *protorekor.TransparencyLogEntry {
	t.Helper()
	tle := entry.TransparencyLogEntry()
	var kv struct{ Kind, APIVersion string }
	_ = json.Unmarshal(tle.GetCanonicalizedBody(), &kv)
	tle.KindVersion = &protorekor.KindVersion{Kind: kv.Kind, Version: kv.APIVersion}
	set, err := s.vs.RekorSignPayload(tlog.RekorPayload{Body: base64.StdEncoding.EncodeToString(tle.GetCanonicalizedBody()), IntegratedTime: tle.GetIntegratedTime(), LogIndex: tle.GetLogIndex(), LogID: hex.EncodeToString(tle.GetLogId().GetKeyId())})
	if err != nil {
		t.Fatal(err)
	}
	tle.InclusionPromise = &protorekor.InclusionPromise{SignedEntryTimestamp: set}
	return tle
}

func (s *sigstore) rekorAnnotation(t *testing.T, entry *tlog.Entry) string {
	t.Helper()
	tle := s.complete(t, entry)
	b, _ := json.Marshal(map[string]any{
		"SignedEntryTimestamp": base64.StdEncoding.EncodeToString(tle.GetInclusionPromise().GetSignedEntryTimestamp()),
		"Payload": map[string]any{
			"body":           base64.StdEncoding.EncodeToString(tle.GetCanonicalizedBody()),
			"integratedTime": tle.GetIntegratedTime(),
			"logIndex":       tle.GetLogIndex(),
			"logID":          hex.EncodeToString(tle.GetLogId().GetKeyId()),
		},
	})
	return string(b)
}

// legacy signs a payload keylessly as a legacy `.sig` layer (certificate and Rekor bundle as annotations).
func (s *sigstore) legacy(t *testing.T, identity, issuer string, payload []byte) LegacySignature {
	t.Helper()
	e, err := s.vs.Sign(identity, issuer, payload)
	if err != nil {
		t.Fatal(err)
	}
	vc, _ := e.VerificationContent()
	sc, _ := e.SignatureContent()
	entries, _ := e.TlogEntries()
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: vc.Certificate().Raw})
	return LegacySignature{Payload: payload, Signature: base64.StdEncoding.EncodeToString(sc.Signature()), Certificate: string(cert), Bundle: s.rekorAnnotation(t, entries[0])}
}

// keyLegacy signs a payload with a fresh ECDSA key (cosign sign --key) and logs it in the virtual Rekor. It returns
// the layer and the PUBLIC key as PEM.
func (s *sigstore) keyLegacy(t *testing.T, payload []byte) (LegacySignature, []byte) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(payload)
	sig, err := ecdsa.SignASN1(rand.Reader, priv, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	pubPEM, err := cryptoutils.MarshalPublicKeyToPEM(&priv.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]any{
		"apiVersion": "0.0.1", "kind": "hashedrekord",
		"spec": map[string]any{
			"data":      map[string]any{"hash": map[string]any{"algorithm": "sha256", "value": hex.EncodeToString(sum[:])}},
			"signature": map[string]any{"content": base64.StdEncoding.EncodeToString(sig), "publicKey": map[string]any{"content": base64.StdEncoding.EncodeToString(pubPEM)}},
		},
	})
	logID, err := s.vs.RekorLogID()
	if err != nil {
		t.Fatal(err)
	}
	integrated := time.Now().Unix()
	rp := tlog.RekorPayload{Body: base64.StdEncoding.EncodeToString(body), IntegratedTime: integrated, LogIndex: 7, LogID: logID}
	set, err := s.vs.RekorSignPayload(rp)
	if err != nil {
		t.Fatal(err)
	}
	rb, _ := json.Marshal(map[string]any{"SignedEntryTimestamp": base64.StdEncoding.EncodeToString(set), "Payload": map[string]any{"body": rp.Body, "integratedTime": integrated, "logIndex": 7, "logID": logID}})
	return LegacySignature{Payload: payload, Signature: base64.StdEncoding.EncodeToString(sig), Bundle: string(rb)}, pubPEM
}

func parseKey(t *testing.T, pemBytes []byte) any {
	t.Helper()
	blk, _ := pem.Decode(pemBytes)
	k, err := x509.ParsePKIXPublicKey(blk.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	return k
}
