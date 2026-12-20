"use server";

import type { ListPageId } from "@charthouse/contracts";
import { LIST_PAGES } from "@charthouse/core/list-pages";
import { revalidatePath } from "next/cache";

import { errorMessage } from "./errors";
import { api } from "./rpc";

export type ViewResult = { ok: true; id?: string } | { ok: false; message: string };

const done = (page: ListPageId) => revalidatePath(LIST_PAGES[page].path);

export async function saveView(input: { page: ListPageId; name: string; query: string; shared: boolean; isDefault: boolean }): Promise<ViewResult> {
  try {
    const { id } = await api().views.create(input);
    done(input.page);
    return { ok: true, id };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}

export async function changeView(page: ListPageId, input: { id: string; name?: string; query?: string; shared?: boolean }): Promise<ViewResult> {
  try {
    await api().views.update(input);
    done(page);
    return { ok: true };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}

export async function removeView(page: ListPageId, id: string): Promise<ViewResult> {
  try {
    await api().views.delete({ id });
    done(page);
    return { ok: true };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}

export async function makeDefaultView(page: ListPageId, id: string | null): Promise<ViewResult> {
  try {
    await api().views.setDefault({ page, id });
    done(page);
    return { ok: true };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}
