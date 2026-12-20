"use client";

import { parsePins, PINS_STORAGE_KEY, serializePins, togglePin, type Pin } from "@charthouse/core/pins";
import { useCallback, useSyncExternalStore } from "react";

/*
 * Pinned items, per person. v1 keeps them in this browser's localStorage.
 * TODO(pins): store them server-side per user so they follow the person across browsers.
 */

const EVENT = "charthouse:pins";
const EMPTY: Pin[] = [];

let cacheRaw: string | null | undefined;
let cache: Pin[] = EMPTY;

function read(): Pin[] {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(PINS_STORAGE_KEY);
  } catch {
    // Storage blocked (private mode, policy): no pins.
  }
  if (raw !== cacheRaw) {
    cacheRaw = raw;
    cache = parsePins(raw);
  }
  return cache;
}

function subscribe(onChange: () => void) {
  const onStorage = (e: StorageEvent) => {
    if (e.key === PINS_STORAGE_KEY) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(EVENT, onChange);
  };
}

function write(pins: Pin[]) {
  try {
    window.localStorage.setItem(PINS_STORAGE_KEY, serializePins(pins));
  } catch {
    // Storage blocked: the pin just doesn't stick.
  }
  window.dispatchEvent(new Event(EVENT));
}

/** The viewer's pins (empty during SSR) and a toggle. */
export function usePins(): { pins: Pin[]; toggle: (p: Pin) => void } {
  const pins = useSyncExternalStore(subscribe, read, () => EMPTY);
  const toggle = useCallback((p: Pin) => write(togglePin(read(), p)), []);
  return { pins, toggle };
}
