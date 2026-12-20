import type { Metadata } from "next";
import type { ReactNode } from "react";

import { getThemeMode } from "@/lib/theme";

import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Charthouse", template: "%s · Charthouse" },
  description: "Helm chart and CRD management for your clusters.",
};

/** Bare document. The app chrome lives in (app)/layout.tsx; sign-in pages in (auth) render without it. */
export default async function RootLayout({ children }: { children: ReactNode }) {
  const theme = await getThemeMode();
  return (
    <html lang="en" data-theme={theme}>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        {/* eslint-disable-next-line @next/next/no-page-custom-font */}
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap"
        />
      </head>
      <body className="min-h-dvh font-sans text-sm antialiased">{children}</body>
    </html>
  );
}
