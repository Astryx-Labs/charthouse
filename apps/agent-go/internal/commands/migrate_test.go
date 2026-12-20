package commands

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

func migPayload(over func(p *MigratePayload)) MigratePayload {
	p := MigratePayload{CRD: testCRD, Group: "example.com", Resource: "widgets", Scope: "Namespaced", StorageVersion: "v1", DropVersions: []string{"v1alpha1"}, BudgetSeconds: 300, RatePerSecond: 50}
	if over != nil {
		over(&p)
	}
	return p
}

func noSleep(float64) {}

func run(a *migrationAPI, p MigratePayload, o MigrateOptions) MigrateOutcome {
	o.Kube = a
	if o.Sleep == nil {
		o.Sleep = noSleep
	}
	return MigrateStorage(context.Background(), p, o)
}

func cursor(p report.MigrationProgress) string {
	if p.Cursor == nil {
		return ""
	}
	return *p.Cursor
}

func TestMigratePagesRewritesAndTrims(t *testing.T) {
	a := newMigrationAPI(t, many(25), nil, "", "", nil)
	var seen []report.MigrationProgress
	r := run(a, migPayload(nil), MigrateOptions{PageSize: 10, OnProgress: func(p report.MigrationProgress) { seen = append(seen, p) }})
	if r.Outcome != "succeeded" || a.lists != 3 {
		t.Fatalf("%+v lists %d", r, a.lists)
	}
	for k, s := range a.objects {
		if s.storedAs != "v1" {
			t.Errorf("%s stored as %s", k, s.storedAs)
		}
	}
	if a.storedVersions() != "v1" {
		t.Errorf("storedVersions %s", a.storedVersions())
	}
	pr := r.Progress
	if pr.Total != 25 || pr.Migrated != 25 || pr.Failed != 0 || !pr.Complete || !pr.Trimmed || cursor(pr) != "team-b/w-023" {
		t.Errorf("progress %+v", pr)
	}
	if seen[0].Migrated != 10 || seen[0].Total != 25 || seen[0].Complete || !seen[len(seen)-1].Trimmed {
		t.Errorf("progress reports %+v", seen)
	}
	b, _ := json.Marshal(a.patches)
	if string(b) != `[{"Path":"`+testCRDPath+`/status","Body":{"metadata":{"resourceVersion":"100"},"status":{"storedVersions":["v1"]}}}]` {
		t.Errorf("patches %s", b)
	}
}

func TestMigrateConflictAndGone(t *testing.T) {
	a := newMigrationAPI(t, many(4), nil, "", "", nil)
	a.conflicts["team-a/w-000"] = 2
	a.vanishing["team-b/w-001"] = true
	r := run(a, migPayload(nil), MigrateOptions{})
	n := 0
	for _, k := range a.puts {
		if k == "team-a/w-000" {
			n++
		}
	}
	if r.Outcome != "succeeded" || n != 3 || r.Progress.Migrated != 3 || r.Progress.Gone != 1 || !r.Progress.Trimmed {
		t.Errorf("%+v puts %d", r, n)
	}
}

func TestMigrateFailureThenResume(t *testing.T) {
	a := newMigrationAPI(t, many(6), nil, "", "", nil)
	a.failing["team-a/w-004"] = true
	r := run(a, migPayload(nil), MigrateOptions{PageSize: 2})
	if r.Outcome != "failed" || !strings.Contains(r.Message, "team-a/w-004: admission webhook denied") || !strings.Contains(r.Message, "status.storedVersions untouched") {
		t.Fatalf("%+v", r)
	}
	if len(a.patches) != 0 || a.storedVersions() != "v1alpha1,v1" {
		t.Error("trimmed after a failure")
	}
	if r.Progress.Failed != 1 || r.Progress.Complete || r.Progress.Trimmed || cursor(r.Progress) != "team-a/w-002" {
		t.Errorf("progress %+v", r.Progress)
	}
	a.failing = map[string]bool{}
	a.puts = nil
	again := run(a, migPayload(func(p *MigratePayload) { p.ResumeAfter = r.Progress.Cursor }), MigrateOptions{PageSize: 2})
	if again.Outcome != "succeeded" || strings.Join(a.puts, ",") != "team-a/w-004,team-b/w-001,team-b/w-003,team-b/w-005" {
		t.Errorf("%+v puts %v", again, a.puts)
	}
	if again.Progress.Migrated != 6 || again.Progress.Total != 6 || !again.Progress.Trimmed || a.storedVersions() != "v1" {
		t.Errorf("progress %+v", again.Progress)
	}
}

func TestMigrateBudget(t *testing.T) {
	a := newMigrationAPI(t, many(10), nil, "", "", nil)
	clock := 0.0
	r := run(a, migPayload(func(p *MigratePayload) { p.BudgetSeconds = 30 }), MigrateOptions{Now: func() float64 { clock += 4000; return clock }})
	if r.Outcome != "succeeded" || r.Progress.Complete || r.Progress.Trimmed || r.Progress.Migrated == 0 || r.Progress.Migrated >= 10 || !strings.Contains(r.Message, "a continuation resumes after") || len(a.patches) != 0 {
		t.Errorf("%+v", r)
	}
}

func TestMigrateRateLimit(t *testing.T) {
	a := newMigrationAPI(t, many(5), nil, "", "", nil)
	clock := 0.0
	var waits []float64
	run(a, migPayload(func(p *MigratePayload) { p.RatePerSecond = 2 }), MigrateOptions{Now: func() float64 { return clock }, Sleep: func(ms float64) { waits = append(waits, ms); clock += ms }})
	n := 0
	for _, w := range waits {
		if w == 500 {
			n++
		}
	}
	if n != 4 {
		t.Errorf("waits %v", waits)
	}
}

func TestMigrateExpiredContinue(t *testing.T) {
	a := newMigrationAPI(t, many(9), nil, "", "", nil)
	a.expireOn = 2
	r := run(a, migPayload(nil), MigrateOptions{PageSize: 3})
	uniq := map[string]bool{}
	for _, k := range a.puts {
		uniq[k] = true
	}
	if r.Outcome != "succeeded" || len(uniq) != 9 || len(a.puts) != 9 || r.Progress.Migrated != 9 || r.Progress.Total != 9 || !r.Progress.Trimmed || !strings.Contains(strings.Join(r.Lines, "\n"), "continue token expired") {
		t.Errorf("%+v puts %v", r, a.puts)
	}
}

func TestMigrateDryRun(t *testing.T) {
	a := newMigrationAPI(t, many(7), nil, "", "", nil)
	r := run(a, migPayload(func(p *MigratePayload) { p.DryRun = true }), MigrateOptions{PageSize: 3})
	if r.Outcome != "succeeded" || !strings.Contains(r.Message, "Dry run: 7") || len(a.puts) != 0 || len(a.patches) != 0 || len(a.reviews) != 1 || a.reviews[0]["verb"] != "list" {
		t.Errorf("%+v", r)
	}
	if p := r.Progress; p.Total != 7 || p.Migrated != 7 || !p.Complete || p.Trimmed || !p.DryRun {
		t.Errorf("progress %+v", p)
	}
}

func TestMigrateIdempotent(t *testing.T) {
	a := newMigrationAPI(t, many(3), []string{"v1"}, "", "", nil)
	r := run(a, migPayload(nil), MigrateOptions{})
	if r.Outcome != "succeeded" || !r.Progress.Complete || !r.Progress.Trimmed || len(a.puts) != 0 {
		t.Errorf("%+v", r)
	}
}

func TestMigrateStalePlan(t *testing.T) {
	other := newMigrationAPI(t, many(2), nil, "v1alpha1", "", nil)
	if r := run(other, migPayload(nil), MigrateOptions{}); !strings.Contains(r.Message, "storage version is v1alpha1, not the signed v1") {
		t.Error(r.Message)
	}
	extra := newMigrationAPI(t, many(2), []string{"v1beta1", "v1"}, "", "", nil)
	r := run(extra, migPayload(nil), MigrateOptions{})
	if r.Outcome != "rejected" || !strings.Contains(r.Message, "also stores v1beta1") || len(extra.puts) != 0 {
		t.Errorf("%+v", r)
	}
}

func TestMigrateRBAC(t *testing.T) {
	a := newMigrationAPI(t, many(2), nil, "", "", map[string]bool{"widgets:update": false})
	r := run(a, migPayload(nil), MigrateOptions{})
	if r.Outcome != "rejected" || !strings.Contains(r.Message, "update widgets.example.com") || !strings.Contains(r.Message, "deploy/agent/opt-in/rbac-storage-migration.yaml") || len(a.puts) != 0 {
		t.Errorf("%+v", r)
	}
	found := false
	for _, rv := range a.reviews {
		if rv["subresource"] == "status" && rv["group"] == "apiextensions.k8s.io" && rv["resource"] == "customresourcedefinitions" && rv["verb"] == "patch" {
			found = true
		}
	}
	if !found {
		t.Error("no status review")
	}
}

func TestMigrateClusterScoped(t *testing.T) {
	a := newMigrationAPI(t, []fakeObj{{"", "a"}, {"", "b"}}, nil, "", "Cluster", nil)
	r := run(a, migPayload(func(p *MigratePayload) { p.Scope = "Cluster" }), MigrateOptions{})
	if r.Outcome != "succeeded" || strings.Join(a.puts, ",") != "a,b" || cursor(r.Progress) != "b" {
		t.Errorf("%+v %v", r, a.puts)
	}
}
