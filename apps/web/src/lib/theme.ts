import "server-only";

import { cookies } from "next/headers";

export const THEME_COOKIE = "theme";
export const THEME_MODES = ["system", "light", "dark"] as const;
export type ThemeMode = (typeof THEME_MODES)[number];

export function isThemeMode(v: unknown): v is ThemeMode {
  return typeof v === "string" && (THEME_MODES as readonly string[]).includes(v);
}

/** The viewer's theme from its cookie; "system" when unset, so the OS decides. */
export async function getThemeMode(): Promise<ThemeMode> {
  const v = (await cookies()).get(THEME_COOKIE)?.value;
  return isThemeMode(v) ? v : "system";
}
