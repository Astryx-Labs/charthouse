// Package commands is direct delivery on the agent (commands.ts): verify a signed command from the hub, then run
// it. Only six kinds exist, and nothing else is ever executed:
//
//	apply-crds      server-side apply of CustomResourceDefinitions (field manager "charthouse", force=false). A
//	                conflict only with Helm (which installs CRDs once and never upgrades them) is retried with force
//	                to adopt those fields; a conflict with any other manager fails the command; any non-CRD object
//	                refuses the whole command before anything is applied
//	helm-upgrade    upgrade --install with --skip-crds, --wait=watcher, --rollback-on-failure when atomic and the
//	                signed timeout, through the Helm v4 Go SDK; first, when the payload asks, it re-verifies image and
//	                chart signatures (signatures.go: Require refuses before anything is applied), then applies its
//	                signed chart secrets (secrets.go)
//	helm-rollback   rollback <release> [revision]
//	helm-uninstall  uninstall <release> with wait and the signed timeout (hooks always run)
//	migrate-storage rewrite one CRD's objects in its storage version, then trim status.storedVersions (migrate.go)
//	apply-admission-policy  server-side apply (or delete) one generated signature policy: a Sigstore
//	                ClusterImagePolicy or a Kyverno ClusterPolicy named charthouse-…, nothing else (admission.go)
//
// Before running, the agent checks (core.VerifyCommand): the Ed25519 signature over the canonical envelope with
// COMMAND_PUBLIC_KEY, the payload digest, that the command is for its own cluster and organization, that it hasn't
// expired (15 min at most), and that its id and nonce were never seen (kept in memory and in STATE_DIR, written
// before running, so a command runs at most once even across restarts).
//
// Values (and secret values) stay in this process's memory: they are handed to the Helm SDK, never written to disk.
// Results carry exit code, timings and redacted output tails, never values.
package commands

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/signatures"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/yamlx"
)

// SeenStore holds command ids and nonces this agent has accepted, kept until well past their expiry. In memory,
// and in a file when given (STATE_DIR/seen-commands.json).
type SeenStore struct {
	mu      sync.Mutex
	file    string
	entries map[string]float64
}

// NewSeenStore loads the file when there is one. A corrupt file only loses replay memory older than this process
// (the hub never re-leases a command anyway).
func NewSeenStore(file string) *SeenStore {
	s := &SeenStore{file: file, entries: map[string]float64{}}
	if file != "" {
		if b, err := os.ReadFile(file); err == nil {
			var m map[string]float64
			if json.Unmarshal(b, &m) == nil {
				s.entries = m
			}
		}
	}
	return s
}

// Has reports whether the id or the nonce was seen.
func (s *SeenStore) Has(id, nonce string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, a := s.entries["id:"+id]
	_, b := s.entries["nonce:"+nonce]
	return a || b
}

// Add remembers a command before it runs, for a day past its expiry. The file is written before returning.
func (s *SeenStore) Add(e *core.Envelope, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	exp, _ := core.ParseJSDate(e.ExpiresAt)
	until := float64(exp.UnixMilli() + 24*3600_000)
	s.entries["id:"+e.ID] = until
	s.entries["nonce:"+e.Nonce] = until
	nowMs := float64(now.UnixMilli())
	for k, t := range s.entries {
		if t < nowMs {
			delete(s.entries, k)
		}
	}
	if s.file == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(s.file), 0o700); err != nil {
		return err
	}
	b, _ := json.Marshal(s.entries)
	tmp := s.file + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.file)
}

// Identity is the agent's identity as the hub returned it for its token (and CHARTHOUSE_CLUSTER_ID when pinned).
type Identity struct{ ClusterID, OrganizationID string }

// Options are the executor's collaborators.
type Options struct {
	Kube      kube.Client
	Helm      Helm
	PublicKey ed25519.PublicKey
	Identity  func() *Identity
	// FetchArchive GETs an archive path on the hub (with the agent token).
	FetchArchive func(ctx context.Context, path string) (*http.Response, error)
	Seen         *SeenStore
	// Secrets are literals never to echo (the agent token).
	Secrets []string
	Now     func() time.Time
	// SopsAgeKeyFile decrypts SOPS chart secrets; read per command, never logged or sent.
	SopsAgeKeyFile         string
	SecretWait, SecretPoll time.Duration
	// Progress posts a running migration's progress to the hub (best-effort).
	Progress          func(commandID string, p report.MigrationProgress)
	Sleep             func(ms float64)
	MigrationPageSize int64
	// Signatures re-verifies a helm-upgrade's image and chart signatures before anything is applied (nil: not
	// re-verified, and the agent doesn't advertise signatures.verify).
	Signatures SignatureChecker
}

// SignatureChecker re-verifies a helm-upgrade's signature expectations in the release namespace.
type SignatureChecker interface {
	Check(ctx context.Context, namespace string, exps []signatures.Expectation, trust *signatures.Trust) signatures.Report
}

// Outcome is one command's result, with its id when it had a well-formed one.
type Outcome struct {
	ID     *string
	Result report.CommandResult
}

// Executor verifies and runs signed commands, one at a time.
type Executor struct {
	o        Options
	mu       sync.Mutex
	literals Literals
}

// NewExecutor builds an executor.
func NewExecutor(o Options) *Executor { return &Executor{o: o, literals: Literals{}} }

func (x *Executor) now() time.Time {
	if x.o.Now != nil {
		return x.o.Now()
	}
	return time.Now()
}

func (x *Executor) tail(s string) string {
	return core.OutputTail(x.literals.Redact(s), x.o.Secrets, 0)
}

type finishOpts struct {
	outcome        string
	exitCode       *int
	message        string
	stdout, stderr string
	migration      *report.MigrationProgress
}

func intp(i int) *int { return &i }

func payloadInt(p map[string]any, key string) int {
	n, _ := obj.Int(p, key)
	return n
}

func (x *Executor) finish(id *string, started time.Time, r finishOpts) Outcome {
	finished := x.now()
	var msg *string
	if r.message != "" {
		m := core.SliceJS(x.tail(r.message), 2000)
		msg = &m
	}
	s, f := core.ISO(started), core.ISO(finished)
	d := max(0, finished.UnixMilli()-started.UnixMilli())
	return Outcome{ID: id, Result: report.CommandResult{
		Outcome: r.outcome, ExitCode: r.exitCode, Message: msg,
		StdoutTail: x.tail(r.stdout), StderrTail: x.tail(r.stderr),
		StartedAt: &s, FinishedAt: &f, DurationMs: &d, Migration: r.migration,
	}}
}

var reCommandID = regexp.MustCompile(`^[0-9a-f-]{36}$`)

// Execute verifies and runs one signed command (the decoded JSON tree). Never panics: refusals and failures come
// back as results.
func (x *Executor) Execute(ctx context.Context, signed any) (out Outcome) {
	x.mu.Lock()
	defer x.mu.Unlock()
	started := x.now()
	var id *string
	if raw, ok := obj.Get(signed, "envelope", "id").(string); ok && reCommandID.MatchString(raw) {
		id = &raw
	}
	who := (*Identity)(nil)
	if x.o.Identity != nil {
		who = x.o.Identity()
	}
	if who == nil {
		return x.finish(id, started, finishOpts{outcome: "rejected", message: "agent identity unknown or doesn't match CHARTHOUSE_CLUSTER_ID"})
	}
	e, reason := core.VerifyCommand(signed, core.VerifyOptions{PublicKey: x.o.PublicKey, ClusterID: who.ClusterID, OrganizationID: who.OrganizationID, Now: started, Seen: x.o.Seen.Has})
	if e == nil {
		return x.finish(id, started, finishOpts{outcome: "rejected", message: reason})
	}
	eid := e.ID
	id = &eid
	// Single use: remembered before running, so a crash mid-run can't make it run twice.
	if err := x.o.Seen.Add(e, started); err != nil {
		return x.finish(id, started, finishOpts{outcome: "failed", message: "can't record the command as seen in STATE_DIR (" + err.Error() + "); not running it"})
	}
	x.literals = Literals{}
	defer func() {
		if p := recover(); p != nil {
			out = x.finish(id, started, finishOpts{outcome: "failed", message: fmt.Sprint(p)})
		}
		// Plaintext the command handled isn't kept past its (already redacted) result.
		x.literals = Literals{}
	}()
	switch e.Kind {
	case "apply-crds":
		return x.applyCRDs(ctx, e, started)
	case "helm-upgrade":
		return x.helmUpgrade(ctx, e, started)
	case "helm-rollback":
		return x.runHelm(ctx, e, started, HelmRequest{Action: "rollback", Revision: payloadInt(e.Payload, "revision")}, nil)
	case "helm-uninstall":
		return x.runHelm(ctx, e, started, HelmRequest{Action: "uninstall"}, nil)
	case "migrate-storage":
		return x.migrate(ctx, e, started)
	case "apply-admission-policy":
		return x.applyAdmissionPolicy(ctx, e, started)
	}
	return x.finish(id, started, finishOpts{outcome: "rejected", message: "unknown command kind"})
}

func (x *Executor) applyCRDs(ctx context.Context, e *core.Envelope, started time.Time) Outcome {
	id := &e.ID
	type crd struct {
		name string
		obj  map[string]any
	}
	// Parse and check everything first: one bad document refuses the whole command.
	var objects []crd
	for _, c := range obj.Slice(e.Payload, "crds") {
		name := obj.Str(c, "name")
		all, err := yamlx.Documents(obj.Str(c, "manifest"))
		if err != nil {
			return x.finish(id, started, finishOpts{outcome: "failed", message: err.Error()})
		}
		var docs []map[string]any
		for _, d := range all {
			if m, ok := d.(map[string]any); ok && m != nil {
				docs = append(docs, m)
			} else if d != nil {
				docs = append(docs, map[string]any{})
			}
		}
		if len(docs) != 1 {
			return x.finish(id, started, finishOpts{outcome: "rejected", message: fmt.Sprintf("%s: expected exactly one document, got %d", name, len(docs))})
		}
		o := docs[0]
		if o["apiVersion"] != "apiextensions.k8s.io/v1" || o["kind"] != "CustomResourceDefinition" {
			return x.finish(id, started, finishOpts{outcome: "rejected", message: fmt.Sprintf("%s: not a CustomResourceDefinition (%s %s); refusing the whole command", name, core.JSString(o["apiVersion"]), core.JSString(o["kind"]))})
		}
		if mn := obj.Get(o, "metadata", "name"); mn != name {
			return x.finish(id, started, finishOpts{outcome: "rejected", message: fmt.Sprintf("%s: metadata.name is %s", name, core.JSString(mn))})
		}
		objects = append(objects, crd{name, o})
	}
	var lines []string
	for _, c := range objects {
		path := "/apis/apiextensions.k8s.io/v1/customresourcedefinitions/" + url.PathEscape(c.name)
		_, err := x.o.Kube.Apply(ctx, path, c.obj, fieldManager, false)
		if err == nil {
			lines = append(lines, "customresourcedefinition.apiextensions.k8s.io/"+c.name+" serverside-applied")
			continue
		}
		// Helm owns fields of CRDs it installed but never updates them: adopt those (and only those).
		if kube.StatusOf(err) == 409 {
			if adopt, managers := core.AdoptableConflict(err.Error()); adopt {
				if _, err = x.o.Kube.Apply(ctx, path, c.obj, fieldManager, true); err == nil {
					lines = append(lines, fmt.Sprintf("customresourcedefinition.apiextensions.k8s.io/%s serverside-applied (took over fields from %s, which never upgrades CRDs)", c.name, strings.Join(managers, ", ")))
					continue
				}
			}
		}
		hint := ""
		switch kube.StatusOf(err) {
		case 409:
			who := "another manager"
			if m := core.ConflictManagers(err.Error()); len(m) > 0 {
				q := make([]string, len(m))
				for i, s := range m {
					q[i] = `"` + s + `"`
				}
				who = strings.Join(q, ", ")
			}
			hint = " (field conflict with " + who + "; Charthouse only takes over fields from Helm)"
		case 403:
			hint = " (the agent lacks RBAC to patch customresourcedefinitions)"
		}
		return x.finish(id, started, finishOpts{outcome: "failed", exitCode: intp(1), message: c.name + ": " + err.Error() + hint, stdout: strings.Join(lines, "\n"), stderr: err.Error()})
	}
	return x.finish(id, started, finishOpts{outcome: "succeeded", exitCode: intp(0), stdout: strings.Join(lines, "\n")})
}

// runHelm runs one Helm action for a verified command; prelude lines (chart secrets) go before Helm's own output.
func (x *Executor) runHelm(ctx context.Context, e *core.Envelope, started time.Time, req HelmRequest, prelude []string) Outcome {
	id := &e.ID
	if x.o.Helm == nil {
		return x.finish(id, started, finishOpts{outcome: "failed", message: "helm isn't available in this agent"})
	}
	version := x.o.Helm.Version()
	timeoutSeconds := payloadInt(e.Payload, "timeoutSeconds")
	req.Release = obj.Str(e.Payload, "release")
	req.Namespace = obj.Str(e.Payload, "namespace")
	req.Timeout = time.Duration(timeoutSeconds) * time.Second
	r := x.o.Helm.Run(ctx, req)
	stdout := r.Stdout
	if len(prelude) > 0 {
		stdout = strings.Join(prelude, "\n") + "\n" + stdout
	}
	if r.TimedOut {
		return x.finish(id, started, finishOpts{outcome: "failed", message: fmt.Sprintf("helm didn't finish within %d s and was stopped", timeoutSeconds+60), stdout: stdout, stderr: r.Stderr})
	}
	if r.Err != nil {
		return x.finish(id, started, finishOpts{outcome: "failed", exitCode: intp(1), message: fmt.Sprintf("%s: %s exited 1", version, req.Action), stdout: stdout, stderr: r.Stderr})
	}
	return x.finish(id, started, finishOpts{outcome: "succeeded", exitCode: intp(0), message: fmt.Sprintf("%s: %s ok", version, req.Action), stdout: stdout, stderr: r.Stderr})
}

func (x *Executor) fetchArchive(ctx context.Context, path string) ([]byte, int, error) {
	if x.o.FetchArchive == nil {
		return nil, 0, errors.New("no hub to fetch the archive from")
	}
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	res, err := x.o.FetchArchive(ctx, path)
	if err != nil {
		return nil, 0, err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return nil, res.StatusCode, nil
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, MaxArchiveBytes+1))
	return b, res.StatusCode, err
}

func (x *Executor) helmUpgrade(ctx context.Context, e *core.Envelope, started time.Time) Outcome {
	id := &e.ID
	p := e.Payload
	req := HelmRequest{Action: "upgrade", Atomic: obj.Bool(p, "atomic"), Version: obj.Str(p, "version")}
	values, err := ParseValues(obj.Str(p, "valuesYaml"))
	if err != nil {
		return x.finish(id, started, finishOpts{outcome: "failed", exitCode: intp(1), message: err.Error()})
	}
	// Signatures before anything else (defense in depth: the hub already gated on them): a required signature that
	// doesn't verify here refuses the command before the chart is fetched, secrets applied or helm run.
	var prelude []string
	if exps, trust := signatures.FromPayload(p); len(exps) > 0 {
		if x.o.Signatures == nil {
			prelude = append(prelude, "signatures: not re-verified (this agent has no verifier)")
		} else {
			r := x.o.Signatures.Check(ctx, obj.Str(p, "namespace"), exps, trust)
			if r.Refuse != "" {
				return x.finish(id, started, finishOpts{outcome: "rejected", exitCode: intp(1), message: r.Refuse + " helm wasn't run.", stdout: strings.Join(r.Lines, "\n")})
			}
			prelude = append(prelude, r.Lines...)
		}
	}
	chart := obj.Map(p, "chart")
	if ref, ok := obj.StrOK(chart, "ociRef"); ok {
		req.OCIRef = ref
	} else {
		// Only the hub's archive endpoint for this very command.
		archivePath := obj.Str(chart, "archivePath")
		if archivePath != core.ArchivePathFor(e.ID) {
			return x.finish(id, started, finishOpts{outcome: "rejected", message: "archive path isn't this command's"})
		}
		b, status, err := x.fetchArchive(ctx, archivePath)
		if err != nil {
			return x.finish(id, started, finishOpts{outcome: "failed", message: "chart download failed: " + err.Error()})
		}
		if b == nil && status != 0 {
			return x.finish(id, started, finishOpts{outcome: "failed", message: fmt.Sprintf("chart download failed: %d", status)})
		}
		if len(b) > MaxArchiveBytes {
			return x.finish(id, started, finishOpts{outcome: "rejected", message: "chart archive over 20 MiB"})
		}
		digest := core.SHA256Hex(b)
		if want, _ := obj.StrOK(chart, "sha256"); want != "" && digest != want {
			return x.finish(id, started, finishOpts{outcome: "rejected", message: fmt.Sprintf("chart archive sha256 %s doesn't match the signed %s", digest, want)})
		}
		req.Chart = b
	}
	// Chart secrets first (the chart is in hand and verified): ExternalSecrets, then SOPS Secrets decrypted in memory.
	secrets, has := p["secrets"].(map[string]any)
	if !has || secrets == nil {
		req.Values = values
		return x.runHelm(ctx, e, started, req, prelude)
	}
	s := ApplyCommandSecrets(ctx, secrets, SecretsOptions{Kube: x.o.Kube, Namespace: obj.Str(p, "namespace"), SopsAgeKeyFile: x.o.SopsAgeKeyFile, Literals: x.literals, Wait: x.o.SecretWait, Poll: x.o.SecretPoll})
	if !s.OK {
		outcome := "failed"
		if s.Rejected {
			outcome = "rejected"
		}
		return x.finish(id, started, finishOpts{outcome: outcome, exitCode: intp(1), message: s.Message + " helm wasn't run.", stdout: strings.Join(append(prelude, s.Lines...), "\n")})
	}
	// Values-mode secrets win over the hub's values (as a later --values file does).
	if s.Values != nil {
		values = MergeValues(values, s.Values)
	}
	req.Values = values
	return x.runHelm(ctx, e, started, req, append(prelude, s.Lines...))
}

func (x *Executor) migrate(ctx context.Context, e *core.Envelope, started time.Time) Outcome {
	o := MigrateOptions{Kube: x.o.Kube, Sleep: x.o.Sleep, PageSize: x.o.MigrationPageSize, Now: func() float64 { return float64(x.now().UnixMilli()) }}
	if x.o.Progress != nil {
		o.OnProgress = func(p report.MigrationProgress) { x.o.Progress(e.ID, p) }
	}
	r := MigrateStorage(ctx, MigratePayloadOf(e.Payload), o)
	code := 1
	if r.Outcome == "succeeded" {
		code = 0
	}
	pr := r.Progress
	return x.finish(&e.ID, started, finishOpts{outcome: r.Outcome, exitCode: &code, message: r.Message, stdout: strings.Join(r.Lines, "\n"), migration: &pr})
}
