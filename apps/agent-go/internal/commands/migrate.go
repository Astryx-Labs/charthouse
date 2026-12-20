package commands

import (
	"context"
	"fmt"
	"math"
	"net/url"
	"strings"
	"time"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/jsonx"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

// MigratePayload is a verified migrate-storage payload (core/commands MigrateStoragePayload).
type MigratePayload struct {
	CRD, Group, Resource, Scope, StorageVersion string
	DropVersions                                []string
	ResumeAfter                                 *string
	DryRun                                      bool
	BudgetSeconds, RatePerSecond                float64
}

// MigratePayloadOf reads a verified payload (core.PayloadProblem already checked its shape).
func MigratePayloadOf(p map[string]any) MigratePayload {
	m := MigratePayload{
		CRD: obj.Str(p, "crd"), Group: obj.Str(p, "group"), Resource: obj.Str(p, "resource"), Scope: obj.Str(p, "scope"),
		StorageVersion: obj.Str(p, "storageVersion"), DropVersions: obj.Strings(p, "dropVersions"), DryRun: obj.Bool(p, "dryRun"),
	}
	m.BudgetSeconds, _ = obj.Num(p, "budgetSeconds")
	m.RatePerSecond, _ = obj.Num(p, "ratePerSecond")
	if s, ok := obj.StrOK(p, "resumeAfter"); ok {
		m.ResumeAfter = &s
	}
	return m
}

// MigrateOutcome is a migration's result.
type MigrateOutcome struct {
	Outcome, Message string
	Lines            []string
	Progress         report.MigrationProgress
}

// MigrateOptions are migrateStorage's collaborators (tests pass a fake clock).
type MigrateOptions struct {
	Kube kube.Client
	// Now is milliseconds now.
	Now   func() float64
	Sleep func(ms float64)
	// OnProgress is called at most every ProgressEveryMs while it runs (and once per page). Best-effort.
	OnProgress         func(report.MigrationProgress)
	ProgressEveryMs    float64
	PageSize           int64
	MaxConflictRetries int
}

func crdPath(name string) string {
	return "/apis/apiextensions.k8s.io/v1/customresourcedefinitions/" + url.PathEscape(name)
}

// CRDProblem is why the live CRD isn't the one the hub planned this migration for, or "".
func CRDProblem(crd map[string]any, p MigratePayload) string {
	spec := obj.Map(crd, "spec")
	if obj.Get(spec, "group") != p.Group || obj.Get(spec, "names", "plural") != p.Resource {
		return fmt.Sprintf("%s isn't %s in group %s on this cluster", p.CRD, p.Resource, p.Group)
	}
	scope, ok := obj.StrOK(spec, "scope")
	if !ok {
		scope = "Namespaced"
	}
	if scope != p.Scope {
		return fmt.Sprintf("%s is %s here, not %s", p.CRD, core.JSString(obj.Get(spec, "scope")), p.Scope)
	}
	var storage map[string]any
	for _, v := range obj.Slice(spec, "versions") {
		if obj.Truthy(obj.Get(v, "storage")) {
			storage, _ = v.(map[string]any)
			break
		}
	}
	if storage == nil || obj.Get(storage, "name") != p.StorageVersion {
		name := "unset"
		if storage != nil {
			name = core.JSString(obj.Get(storage, "name"))
		}
		return fmt.Sprintf("%s's storage version is %s, not the signed %s: the CRD changed since the plan, re-plan", p.CRD, name, p.StorageVersion)
	}
	if !obj.Truthy(obj.Get(storage, "served")) {
		return fmt.Sprintf("%s doesn't serve its storage version %s", p.CRD, p.StorageVersion)
	}
	allowed := map[string]bool{p.StorageVersion: true}
	for _, v := range p.DropVersions {
		allowed[v] = true
	}
	var extra []string
	for _, v := range obj.Strings(crd, "status", "storedVersions") {
		if !allowed[v] {
			extra = append(extra, v)
		}
	}
	if len(extra) > 0 {
		return fmt.Sprintf("%s also stores %s, which the plan didn't expect to drop: re-plan", p.CRD, strings.Join(extra, ", "))
	}
	return ""
}

func errMessage(err error) string { return err.Error() }

// MigrateStorage is migrate-storage.ts: rewrite every object of one CRD in its storage version (no-op PUTs, conflict
// retry, rate limit, time budget, progress), then trim status.storedVersions only when every object succeeded.
func MigrateStorage(ctx context.Context, p MigratePayload, o MigrateOptions) MigrateOutcome {
	now := o.Now
	if now == nil {
		now = func() float64 { return float64(time.Now().UnixMilli()) }
	}
	sleep := o.Sleep
	if sleep == nil {
		sleep = func(ms float64) {
			select {
			case <-time.After(time.Duration(ms * float64(time.Millisecond))):
			case <-ctx.Done():
			}
		}
	}
	pageSize := o.PageSize
	if pageSize == 0 {
		pageSize = 100
	}
	maxRetries := o.MaxConflictRetries
	if maxRetries == 0 {
		maxRetries = 5
	}
	progressEvery := o.ProgressEveryMs
	if progressEvery == 0 {
		progressEvery = 5000
	}
	started := now()
	budgetMs := p.BudgetSeconds * 1000
	writeEveryMs := 1000 / p.RatePerSecond
	progress := report.MigrationProgress{CRD: p.CRD, DryRun: p.DryRun, Cursor: p.ResumeAfter}
	lines := []string{}
	done := func(outcome, message string) MigrateOutcome {
		pr := progress
		return MigrateOutcome{Outcome: outcome, Message: message, Lines: lines, Progress: pr}
	}
	reportProgress := func() {
		if o.OnProgress != nil {
			o.OnProgress(progress)
		}
	}

	// 1. The live CRD must be the one the hub planned for.
	crd, err := o.Kube.Get(ctx, crdPath(p.CRD))
	if err != nil {
		return done("failed", fmt.Sprintf("reading %s: %s", p.CRD, errMessage(err)))
	}
	if crd == nil {
		return done("rejected", p.CRD+" doesn't exist on this cluster")
	}
	if problem := CRDProblem(crd, p); problem != "" {
		return done("rejected", problem)
	}
	stored := obj.Strings(crd, "status", "storedVersions")
	if !p.DryRun && len(stored) == 1 && stored[0] == p.StorageVersion {
		progress.Complete, progress.Trimmed = true, true
		return done("succeeded", fmt.Sprintf("%s already stores only %s: nothing to migrate", p.CRD, p.StorageVersion))
	}

	// 2. RBAC, before anything is written.
	type need struct {
		what  string
		attrs kube.AccessAttrs
	}
	needs := []need{{"list " + p.Resource + "." + p.Group, kube.AccessAttrs{Group: p.Group, Resource: p.Resource, Verb: "list"}}}
	if !p.DryRun {
		needs = append(needs,
			need{"update " + p.Resource + "." + p.Group, kube.AccessAttrs{Group: p.Group, Resource: p.Resource, Verb: "update"}},
			need{"patch customresourcedefinitions/status", kube.AccessAttrs{Group: "apiextensions.k8s.io", Resource: "customresourcedefinitions", Subresource: "status", Verb: "patch"}})
	}
	var missing []string
	for _, n := range needs {
		if ok := kube.AccessReview(ctx, o.Kube, n.attrs); ok != nil && !*ok {
			missing = append(missing, n.what)
		}
	}
	if len(missing) > 0 {
		return done("rejected", fmt.Sprintf("the agent lacks RBAC to %s (cluster-wide). Bind deploy/agent/opt-in/rbac-storage-migration.yaml with %s in its rules, then re-deliver. Nothing was written.", strings.Join(missing, ", "), p.Group))
	}

	// 3. Rewrite every object at the storage version.
	base := "/apis/" + p.Group + "/" + p.StorageVersion
	listPath := base + "/" + p.Resource
	kind, hasKind := obj.StrOK(crd, "spec", "names", "kind")
	hasKind = hasKind && kind != ""
	objPath := func(ns, name string) string {
		if ns != "" {
			return base + "/namespaces/" + url.PathEscape(ns) + "/" + p.Resource + "/" + url.PathEscape(name)
		}
		return base + "/" + p.Resource + "/" + url.PathEscape(name)
	}
	// rewrite PUTs the object back unchanged; on a conflict re-reads it and tries again. "" ok, "gone", or an error.
	rewrite := func(item map[string]any, ns, name string) (string, string) {
		cur := item
		for attempt := 0; ; attempt++ {
			body := make(map[string]any, len(cur)+2)
			for k, v := range cur {
				body[k] = v
			}
			body["apiVersion"] = p.Group + "/" + p.StorageVersion
			if hasKind {
				body["kind"] = kind
			}
			_, err := o.Kube.Replace(ctx, objPath(ns, name), body)
			if err == nil {
				return "ok", ""
			}
			status := kube.StatusOf(err)
			if status == 404 {
				return "gone", ""
			}
			if status == 409 && attempt < maxRetries {
				sleep(math.Min(100*math.Pow(2, float64(attempt)), 2000))
				next, e := o.Kube.Get(ctx, objPath(ns, name))
				if e != nil {
					return "", "re-reading after a conflict: " + errMessage(e)
				}
				if next == nil {
					return "gone", ""
				}
				cur = next
				continue
			}
			if status == 409 {
				return "", fmt.Sprintf("still conflicting after %d retries", maxRetries)
			}
			return "", errMessage(err)
		}
	}

	cont := ""
	skipThrough := p.ResumeAfter
	countSkipped := true
	passSeen := 0
	var prevKey *string
	ordered := true
	lastWrite := math.Inf(-1)
	lastReport := now()
	outOfTime := false
	if p.ResumeAfter != nil && *p.ResumeAfter != "" {
		lines = append(lines, "resuming after "+*p.ResumeAfter)
	}
	remaining := func(pg kube.Page) int {
		if pg.RemainingItemCount != nil {
			return int(*pg.RemainingItemCount)
		}
		return 0
	}

pages:
	for {
		if now()-started >= budgetMs {
			outOfTime = true
			break
		}
		page, err := o.Kube.ListPage(ctx, listPath, pageSize, cont)
		if err != nil {
			if kube.StatusOf(err) == 410 && cont != "" && ordered {
				// The continue token expired (etcd compaction): list again, skipping what this run already did.
				from := "the start"
				if progress.Cursor != nil && *progress.Cursor != "" {
					from = *progress.Cursor
				}
				lines = append(lines, "list continue token expired; listing again after "+from)
				cont = ""
				skipThrough = progress.Cursor
				countSkipped = false
				passSeen = 0
				prevKey = nil
				continue
			}
			return done("failed", fmt.Sprintf("listing %s: %s. status.storedVersions untouched.", p.CRD, errMessage(err)))
		}
		items := page.Items
		for i, item := range items {
			name := obj.Str(item, "metadata", "name")
			if name == "" {
				continue
			}
			ns := obj.Str(item, "metadata", "namespace")
			key := core.ObjectKey(ns, name)
			passSeen++
			// The API server lists in key order; if it ever doesn't, the cursor stops moving.
			if prevKey != nil && jsonx.Less16(key, *prevKey) {
				ordered = false
			}
			k := key
			prevKey = &k
			if skipThrough != nil && *skipThrough != "" && !jsonx.Less16(*skipThrough, key) && ordered {
				if countSkipped {
					progress.Migrated++
				}
				continue
			}
			if !p.DryRun {
				if now()-started >= budgetMs {
					passSeen--
					outOfTime = true
					break pages
				}
				if wait := lastWrite + writeEveryMs - now(); wait > 0 {
					sleep(wait)
				}
				lastWrite = now()
				r, problem := rewrite(item, ns, name)
				if problem != "" {
					progress.Failed++
					progress.Total = passSeen + (len(items) - i - 1) + remaining(page)
					after := ""
					if progress.Cursor != nil && *progress.Cursor != "" {
						after = " after " + *progress.Cursor
					}
					return done("failed", fmt.Sprintf("%s: %s. Stopped there; status.storedVersions untouched. Re-deliver to resume%s.", key, problem, after))
				}
				if r == "ok" {
					progress.Migrated++
				} else {
					progress.Gone++
				}
			} else {
				progress.Migrated++
			}
			if ordered {
				c := key
				progress.Cursor = &c
			}
			if now()-lastReport >= progressEvery {
				progress.Total = passSeen + (len(items) - i - 1) + remaining(page)
				lastReport = now()
				reportProgress()
			}
		}
		progress.Total = passSeen + remaining(page)
		if page.Continue == "" {
			break
		}
		cont = page.Continue
		lastReport = now()
		reportProgress()
	}

	if outOfTime {
		lines = append(lines, fmt.Sprintf("stopped after its %s s budget", jsonx.Number(p.BudgetSeconds)))
		verb := "Rewrote"
		if p.DryRun {
			verb = "Counted"
		}
		after := ""
		if progress.Cursor != nil && *progress.Cursor != "" {
			after = " after " + *progress.Cursor
		}
		return done("succeeded", fmt.Sprintf("%s %d %s objects so far within the %s s budget; a continuation resumes%s. status.storedVersions untouched.", verb, progress.Migrated, p.CRD, jsonx.Number(p.BudgetSeconds), after))
	}
	progress.Total = passSeen
	progress.Complete = true
	if p.DryRun {
		progress.Migrated = passSeen
		noun := "objects"
		if passSeen == 1 {
			noun = "object"
		}
		return done("succeeded", fmt.Sprintf("Dry run: %d %s %s would be rewritten as %s; nothing was written", passSeen, p.CRD, noun, p.StorageVersion))
	}
	gone := ""
	if progress.Gone > 0 {
		gone = fmt.Sprintf(" (%d deleted meanwhile)", progress.Gone)
	}
	lines = append(lines, fmt.Sprintf("rewrote %d %s objects as %s%s", progress.Migrated, p.CRD, p.StorageVersion, gone))

	// 4. Every object succeeded: trim status.storedVersions, optimistically (the CRD must not have changed).
	for attempt := 0; ; attempt++ {
		live, err := o.Kube.Get(ctx, crdPath(p.CRD))
		if err != nil {
			return done("failed", fmt.Sprintf("re-reading %s before trimming: %s. Objects are rewritten; re-deliver to trim.", p.CRD, errMessage(err)))
		}
		if live == nil {
			return done("failed", p.CRD+" disappeared before storedVersions could be trimmed")
		}
		if changed := CRDProblem(live, p); changed != "" {
			return done("rejected", changed+". Objects are rewritten; storedVersions untouched.")
		}
		meta := map[string]any{}
		if rv, ok := obj.StrOK(live, "metadata", "resourceVersion"); ok {
			meta["resourceVersion"] = rv
		}
		_, err = o.Kube.MergePatch(ctx, crdPath(p.CRD)+"/status", map[string]any{"metadata": meta, "status": map[string]any{"storedVersions": []any{p.StorageVersion}}})
		if err == nil {
			progress.Trimmed = true
			lines = append(lines, fmt.Sprintf("status.storedVersions of %s: %s → %s", p.CRD, strings.Join(obj.Strings(live, "status", "storedVersions"), ", "), p.StorageVersion))
			reportProgress()
			return done("succeeded", fmt.Sprintf("Migrated %s: %d objects rewritten as %s; status.storedVersions is now [%s]", p.CRD, progress.Migrated, p.StorageVersion, p.StorageVersion))
		}
		if kube.StatusOf(err) == 409 && attempt < 3 {
			continue
		}
		return done("failed", fmt.Sprintf("trimming status.storedVersions of %s: %s. Objects are rewritten; re-deliver to trim.", p.CRD, errMessage(err)))
	}
}
