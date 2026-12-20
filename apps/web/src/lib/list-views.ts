import "server-only";

import type { ListPageId, SavedView } from "@charthouse/contracts";
import { LIST_PAGES } from "@charthouse/core/list-pages";
import { redirect } from "next/navigation";

import { api } from "./rpc";
import { isBareUrl } from "./list-url";

/**
 * The viewer's saved views for a list page. Opening the page with no search params at all applies their
 * default view by redirecting to it, so it shows in the URL and as chips (never silently).
 */
export async function loadViews(page: ListPageId, sp: Record<string, string | string[] | undefined>): Promise<SavedView[]> {
  const views = await api()
    .views.list({ page })
    .catch((): SavedView[] => []);
  const def = views.find((v) => v.isDefault);
  if (def && isBareUrl(sp) && def.query) redirect(`${LIST_PAGES[page].path}?${def.query}`);
  return views;
}
