"use client";

import type { BeforeMount } from "@monaco-editor/react";
import dynamic from "next/dynamic";
import { useEffect, useState } from "react";

// Monaco (VS Code's editor) is browser-only.
export const Editor = dynamic(() => import("@monaco-editor/react").then((m) => m.Editor), {
  ssr: false,
  loading: () => <div className="p-4 text-muted">Loading editor…</div>,
});

/** The app's resolved theme (data-theme, or the OS when "system"), kept in step for Monaco. */
export function useDarkMode(): boolean {
  const [dark, setDark] = useState(true);
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const resolve = () => {
      const t = document.documentElement.dataset.theme;
      setDark(t === "dark" || (t !== "light" && media.matches));
    };
    resolve();
    const observer = new MutationObserver(resolve);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    media.addEventListener("change", resolve);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", resolve);
    };
  }, []);
  return dark;
}

/**
 * Monaco themes on the app's palette (globals.css): the same surfaces and
 * borders, and GitHub Primer's syntax colors for YAML/JSON.
 */
export const defineThemes: BeforeMount = (monaco) => {
  monaco.editor.defineTheme("charthouse-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "comment", foreground: "8b949e", fontStyle: "italic" },
      { token: "type", foreground: "7ee787" }, // YAML keys
      { token: "string", foreground: "a5d6ff" },
      { token: "number", foreground: "79c0ff" },
      { token: "keyword", foreground: "ff7b72" },
      { token: "delimiter", foreground: "c1c4ca" },
    ],
    colors: {
      "editor.background": "#111113",
      "editor.foreground": "#edeef0",
      "editorLineNumber.foreground": "#5d6168",
      "editorLineNumber.activeForeground": "#c1c4ca",
      "editor.lineHighlightBackground": "#18191b",
      "editor.selectionBackground": "#1f3a5f",
      "editorIndentGuide.background1": "#26282b",
      "editorGutter.background": "#111113",
      "minimap.background": "#111113",
      "scrollbarSlider.background": "#36393f80",
    },
  });
  monaco.editor.defineTheme("charthouse-light", {
    base: "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: "6e7781", fontStyle: "italic" },
      { token: "type", foreground: "116329" },
      { token: "string", foreground: "0a3069" },
      { token: "number", foreground: "0550ae" },
      { token: "keyword", foreground: "cf222e" },
      { token: "delimiter", foreground: "3d4249" },
    ],
    colors: {
      "editor.background": "#fcfcfd",
      "editor.foreground": "#1c2024",
      "editorLineNumber.foreground": "#9a9ea6",
      "editorLineNumber.activeForeground": "#3d4249",
      "editor.lineHighlightBackground": "#f3f4f6",
      "editor.selectionBackground": "#d5e6ff",
      "editorIndentGuide.background1": "#e4e5ea",
      "editorGutter.background": "#fcfcfd",
      "minimap.background": "#fcfcfd",
    },
  });
};

