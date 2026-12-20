package commands

import (
	"context"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
)

// applyAdmissionPolicy is apply-admission-policy: server-side apply exactly one generated signature policy (a
// Sigstore ClusterImagePolicy for policy-controller, a Kyverno ClusterPolicy for kyverno), or delete it when the
// manifest is null (not found counts as done). Anything else (another kind or apiVersion, a name mismatch, more
// than one document) was already refused by core.PayloadProblem; it is checked again here, before any write.
func (x *Executor) applyAdmissionPolicy(ctx context.Context, e *core.Envelope, started time.Time) Outcome {
	id := &e.ID
	engine, name := obj.Str(e.Payload, "engine"), obj.Str(e.Payload, "name")
	kind, ok := core.AdmissionKinds[engine]
	if !ok {
		return x.finish(id, started, finishOpts{outcome: "rejected", message: "engine: policy-controller or kyverno"})
	}
	group := strings.SplitN(kind.APIVersion, "/", 2)[0]
	path := "/apis/" + kind.APIVersion + "/" + kind.Resource + "/" + url.PathEscape(name)
	what := strings.ToLower(kind.Kind) + "." + group + "/" + name
	hint := func(err error) string {
		switch kube.StatusOf(err) {
		case 403:
			return fmt.Sprintf(" (the agent lacks RBAC for %s.%s: re-apply the agent install with the cluster's admission policies opt-in on)", kind.Resource, group)
		case 404:
			return fmt.Sprintf(" (%s isn't served here: install %s first)", kind.Kind, engineLabel(engine))
		}
		return ""
	}
	manifest, present := e.Payload["manifest"]
	if !present || manifest == nil {
		found, err := x.o.Kube.Delete(ctx, path)
		if err != nil {
			return x.finish(id, started, finishOpts{outcome: "failed", exitCode: intp(1), message: what + ": " + err.Error() + hint(err), stderr: err.Error()})
		}
		line := what + " deleted"
		if !found {
			line = what + " not found (nothing to delete)"
		}
		return x.finish(id, started, finishOpts{outcome: "succeeded", exitCode: intp(0), stdout: line})
	}
	o, problem := core.AdmissionPolicyObject(engine, name, obj.Str(e.Payload, "manifest"))
	if problem != "" {
		return x.finish(id, started, finishOpts{outcome: "rejected", message: problem + "; nothing was applied"})
	}
	if _, err := x.o.Kube.Apply(ctx, path, o, fieldManager, false); err != nil {
		hint := hint(err)
		if kube.StatusOf(err) == 409 {
			hint = " (field conflict with another manager: Charthouse doesn't take over a policy someone else manages)"
		}
		return x.finish(id, started, finishOpts{outcome: "failed", exitCode: intp(1), message: what + ": " + err.Error() + hint, stderr: err.Error()})
	}
	return x.finish(id, started, finishOpts{outcome: "succeeded", exitCode: intp(0), stdout: what + " serverside-applied"})
}

func engineLabel(engine string) string {
	if engine == "kyverno" {
		return "Kyverno"
	}
	return "Sigstore policy-controller"
}
