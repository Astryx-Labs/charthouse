/**
 * Saved list views: a named filter (the page's canonical query string) per person, optionally shared with
 * the organization by an owner or admin, and each person's default view per page.
 *
 * Who may do what: everyone sees their own views and the shared ones of their organization; members
 * create, change and delete their own (unshared) views; sharing, and changing or deleting a shared view,
 * takes owner or admin (`canManage`, checked by the API from the member's role). Anything outside the
 * organization, or another person's unshared view, is NOT_FOUND.
 */
import { canonicalQuery } from "@charthouse/core/list-filter";
import { LIST_PAGES, type ListPageId } from "@charthouse/core/list-pages";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq, or } from "drizzle-orm";

import { DomainError } from "./errors";
import type { OrgId } from "./scope";

const { savedViews, savedViewDefaults, user } = schema;

export type ViewActor = { userId: string; canManage: boolean };

/** At most this many views of your own per page. */
export const MAX_VIEWS_PER_PAGE = 30;

const visible = (orgId: OrgId, userId: string) => and(eq(savedViews.organizationId, orgId), or(eq(savedViews.userId, userId), eq(savedViews.shared, true)));

export async function listViews(db: Db, orgId: OrgId, actor: ViewActor, page: ListPageId) {
  const [rows, [def]] = await Promise.all([
    db
      .select({ v: savedViews, ownerName: user.name })
      .from(savedViews)
      .innerJoin(user, eq(user.id, savedViews.userId))
      .where(and(visible(orgId, actor.userId), eq(savedViews.page, page)))
      .orderBy(asc(savedViews.name)),
    db
      .select({ viewId: savedViewDefaults.viewId })
      .from(savedViewDefaults)
      .where(and(eq(savedViewDefaults.organizationId, orgId), eq(savedViewDefaults.userId, actor.userId), eq(savedViewDefaults.page, page))),
  ]);
  return rows
    .map(({ v, ownerName }) => ({
      id: v.id,
      page: v.page as ListPageId,
      name: v.name,
      query: v.query,
      shared: v.shared,
      owner: { id: v.userId, name: ownerName },
      mine: v.userId === actor.userId,
      canEdit: v.userId === actor.userId ? !v.shared || actor.canManage : v.shared && actor.canManage,
      isDefault: def?.viewId === v.id,
      updatedAt: v.updatedAt.toISOString(),
    }))
    .sort((a, b) => Number(b.mine) - Number(a.mine) || a.name.localeCompare(b.name));
}

/** The person's default view for the page, if they picked one (and can still see it). */
export async function defaultView(db: Db, orgId: OrgId, userId: string, page: ListPageId) {
  const [row] = await db
    .select({ id: savedViews.id, name: savedViews.name, query: savedViews.query })
    .from(savedViewDefaults)
    .innerJoin(savedViews, eq(savedViews.id, savedViewDefaults.viewId))
    .where(and(eq(savedViewDefaults.organizationId, orgId), eq(savedViewDefaults.userId, userId), eq(savedViewDefaults.page, page), visible(orgId, userId)));
  return row ?? null;
}

const canonical = (page: ListPageId, query: string) => canonicalQuery(LIST_PAGES[page], query);

async function editable(db: Db, orgId: OrgId, actor: ViewActor, id: string) {
  const [v] = await db.select().from(savedViews).where(and(eq(savedViews.id, id), visible(orgId, actor.userId)));
  if (!v) throw new DomainError("NOT_FOUND", "View not found");
  const mayEdit = v.userId === actor.userId ? !v.shared || actor.canManage : v.shared && actor.canManage;
  if (!mayEdit) throw new DomainError("CONFLICT", "Only owners and admins can change a view shared with the organization");
  return v;
}

async function assertFreeName(db: Db, orgId: OrgId, userId: string, page: string, name: string, except?: string) {
  const mine = await db
    .select({ id: savedViews.id, name: savedViews.name })
    .from(savedViews)
    .where(and(eq(savedViews.organizationId, orgId), eq(savedViews.userId, userId), eq(savedViews.page, page)));
  if (mine.some((v) => v.id !== except && v.name.toLowerCase() === name.toLowerCase())) throw new DomainError("CONFLICT", `You already have a view named ${name}`);
  return mine.length;
}

export async function createView(db: Db, orgId: OrgId, actor: ViewActor, input: { page: ListPageId; name: string; query: string; shared?: boolean; isDefault?: boolean }): Promise<{ id: string }> {
  const name = input.name.trim();
  if (input.shared && !actor.canManage) throw new DomainError("CONFLICT", "Only owners and admins can share a view with the organization");
  const count = await assertFreeName(db, orgId, actor.userId, input.page, name);
  if (count >= MAX_VIEWS_PER_PAGE) throw new DomainError("CONFLICT", `At most ${MAX_VIEWS_PER_PAGE} views per page; delete one first`);
  const [row] = await db
    .insert(savedViews)
    .values({ organizationId: orgId, page: input.page, name, query: canonical(input.page, input.query), userId: actor.userId, shared: !!input.shared })
    .returning({ id: savedViews.id });
  if (input.isDefault) await setDefaultView(db, orgId, actor.userId, input.page, row!.id);
  return { id: row!.id };
}

export async function updateView(db: Db, orgId: OrgId, actor: ViewActor, input: { id: string; name?: string; query?: string; shared?: boolean }): Promise<{ name: string; page: string }> {
  const v = await editable(db, orgId, actor, input.id);
  if (input.shared !== undefined && input.shared !== v.shared && !actor.canManage) throw new DomainError("CONFLICT", "Only owners and admins can share a view with the organization");
  const name = input.name?.trim();
  if (name && name !== v.name) await assertFreeName(db, orgId, v.userId, v.page, name, v.id);
  await db
    .update(savedViews)
    .set({
      ...(name ? { name } : {}),
      ...(input.query !== undefined ? { query: canonical(v.page as ListPageId, input.query) } : {}),
      ...(input.shared !== undefined ? { shared: input.shared } : {}),
      updatedAt: new Date(),
    })
    .where(eq(savedViews.id, v.id));
  // Unshared: other people can't see it any more, so it can't stay their default.
  if (input.shared === false && v.shared) {
    const others = await db.select({ userId: savedViewDefaults.userId }).from(savedViewDefaults).where(eq(savedViewDefaults.viewId, v.id));
    for (const o of others) if (o.userId !== v.userId) await db.delete(savedViewDefaults).where(and(eq(savedViewDefaults.viewId, v.id), eq(savedViewDefaults.userId, o.userId)));
  }
  return { name: name ?? v.name, page: v.page };
}

export async function deleteView(db: Db, orgId: OrgId, actor: ViewActor, id: string): Promise<{ name: string; page: string; shared: boolean }> {
  const v = await editable(db, orgId, actor, id);
  await db.delete(savedViews).where(eq(savedViews.id, v.id));
  return { name: v.name, page: v.page, shared: v.shared };
}

/** Your default for the page: one of your views or a shared one; null clears it. */
export async function setDefaultView(db: Db, orgId: OrgId, userId: string, page: ListPageId, id: string | null): Promise<void> {
  if (id) {
    const [v] = await db
      .select({ page: savedViews.page })
      .from(savedViews)
      .where(and(eq(savedViews.id, id), visible(orgId, userId)));
    if (!v || v.page !== page) throw new DomainError("NOT_FOUND", "View not found");
  }
  await db.delete(savedViewDefaults).where(and(eq(savedViewDefaults.organizationId, orgId), eq(savedViewDefaults.userId, userId), eq(savedViewDefaults.page, page)));
  if (id) await db.insert(savedViewDefaults).values({ organizationId: orgId, userId, page, viewId: id });
}
