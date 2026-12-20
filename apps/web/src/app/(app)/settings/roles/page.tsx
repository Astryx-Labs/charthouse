import { MATRIX_ROWS, ROLE_CAPABILITIES, ROLE_LABEL, ROLES } from "@charthouse/core/access";
import type { Metadata } from "next";

import { PageHeader, Panel, Table } from "@/components/ui";

export const metadata: Metadata = { title: "Roles" };

/** Settings › Roles: the capability matrix (core/access ROLE_CAPABILITIES, the source of truth for every check). */
export default function RolesPage() {
  return (
    <div className="space-y-6">
      <PageHeader crumbs={[{ href: "/settings", label: "Settings" }]} title="Roles" subtitle="Five built-in roles. A role applies within a scope: the whole organization, an environment, or clusters matching labels." />
      <Panel flush>
        <Table head={["Can", ...ROLES.map((r) => ROLE_LABEL[r])]} minWidth={640}>
          {MATRIX_ROWS.map((row) => (
            <tr key={row.action}>
              <td>{row.label}</td>
              {ROLES.map((r) => {
                const cap = ROLE_CAPABILITIES[r][row.action];
                return (
                  <td key={r} className="text-center">
                    {cap === true ? (
                      <span aria-label="yes" className="text-safe">
                        ●
                      </span>
                    ) : cap === "own-scope" ? (
                      <span className="text-xs text-fg-2">own scope</span>
                    ) : (
                      <span aria-label="no" className="text-muted">
                        –
                      </span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </Table>
        <p className="border-t border-line px-4 py-3 text-sm text-fg-2">
          Owner and Admin are organization-wide. Operator, Approver and Viewer can be scoped. Today&apos;s &quot;member&quot; is Operator; owners and admins stay as they were.
        </p>
      </Panel>
      <Panel title="Rules that hold for every role">
        <ul className="list-disc space-y-2 pl-5 text-fg-2">
          <li>
            <span className="font-medium text-fg">Nobody approves their own plan</span>, except under the solo-owner rule (GitOps) and single-operator mode (direct drivers). Direct drivers always need at least one approval.
          </li>
          <li>
            <span className="font-medium text-fg">Scopes add up.</span> A person&apos;s rights are the union of their organization role and every grant that reaches them; a narrower grant never removes rights a wider one gives.
          </li>
          <li>
            <span className="font-medium text-fg">Plans check every target.</span> Planning or approving a rollout needs the role on every cluster it touches; otherwise the refusal names the clusters you can&apos;t act on.
          </li>
          <li>
            <span className="font-medium text-fg">Organization-wide objects need an organization-wide grant:</span> authoring charts, cluster registration, settings and people. Operators make security decisions on releases in their scope; organization-wide ones need Approver (or Admin, Owner), unless the exceptions policy lets members.
          </li>
          <li>
            <span className="font-medium text-fg">API tokens</span> get an access level and a scope and never exceed their creator. They never approve and never change members, roles, drivers or opt-ins.
          </li>
        </ul>
      </Panel>
    </div>
  );
}
