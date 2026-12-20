/**
 * The shared list filter (mirrors ListFilter in @charthouse/core/list-filter) every list procedure takes,
 * the facet counts and groups they return, and saved views. Merged into the main contract in ./index.ts.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
  CONFLICT: { status: 409, message: "Already exists" },
});

const Key = z.string().min(1).max(40).regex(/^[a-z][a-z0-9]*$/);
const Value = z.string().min(1).max(253);
const Bound = z.string().max(32);

export const ListFilter = z.object({
  q: z.string().max(200).optional(),
  facets: z.record(Key, z.object({ op: z.enum(["any", "none"]), values: z.array(Value).max(50) })).default({}),
  ranges: z.record(Key, z.object({ min: Bound.optional(), max: Bound.optional() })).default({}),
  sort: Key.optional(),
  group: Key.optional(),
});
export type ListFilter = z.infer<typeof ListFilter>;

/** Per facet: its top values with counts (computed with the other filters applied) and how many more exist. */
export const FacetCounts = z.record(z.string(), z.object({ values: z.array(z.object({ value: z.string(), label: z.string().optional(), count: z.number().int() })), more: z.number().int() }));
export type FacetCounts = z.infer<typeof FacetCounts>;

/** Groups over the returned rows (`items` index into them); `count` is over every matching row. */
export const ListGroups = z.array(z.object({ key: z.string(), label: z.string(), count: z.number().int(), items: z.array(z.number().int()) })).nullable();
export type ListGroups = z.infer<typeof ListGroups>;

/** What every filtered list returns besides its rows (and its own matching count). */
export const ListMeta = { facets: FacetCounts.default({}), groups: ListGroups.default(null) };

export const ListPageId = z.enum(["vulnerabilities", "issues", "images", "misconfigurations", "fleet", "rollouts", "charts", "crds", "audit", "drift"]);
export type ListPageId = z.infer<typeof ListPageId>;

export const SavedView = z.object({
  id: z.uuid(),
  page: ListPageId,
  name: z.string(),
  /** The page's canonical filter query string (no leading "?"). */
  query: z.string(),
  shared: z.boolean(),
  owner: z.object({ id: z.string(), name: z.string() }),
  /** Yours: you can rename, change or delete it (shared ones also by owners/admins). */
  mine: z.boolean(),
  canEdit: z.boolean(),
  /** Your default for this page. */
  isDefault: z.boolean(),
  updatedAt: z.iso.datetime(),
});
export type SavedView = z.infer<typeof SavedView>;

const ViewName = z.string().trim().min(1).max(60);
const ViewQuery = z.string().max(2000);
const ok = z.object({ ok: z.literal(true) });

export const viewsContract = {
  views: {
    /** Your views for a page and the ones shared with the organization. */
    list: base.input(z.object({ page: ListPageId })).output(z.array(SavedView)),
    /** Save a view (yours). Sharing it with the organization needs owner or admin. */
    create: base.input(z.object({ page: ListPageId, name: ViewName, query: ViewQuery, shared: z.boolean().default(false), isDefault: z.boolean().default(false) })).output(z.object({ id: z.uuid() })),
    /** Rename, change the filter or the sharing: your own views; shared ones also owners/admins. */
    update: base.input(z.object({ id: z.uuid(), name: ViewName.optional(), query: ViewQuery.optional(), shared: z.boolean().optional() })).output(ok),
    delete: base.input(z.object({ id: z.uuid() })).output(ok),
    /** Your default view for the page (one of yours or a shared one); null: none. */
    setDefault: base.input(z.object({ page: ListPageId, id: z.uuid().nullable() })).output(ok),
  },
};
