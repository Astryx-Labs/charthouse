"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { Tooltip } from "@/components/tooltip";
import { createThrottle } from "@/lib/throttle";

/** The window event every live signal is re-dispatched as. */
export const REALTIME_EVENT = "charthouse-rt";

/**
 * A live signal (ids only; pages refetch through the API):
 *  - rollout: a rollout changed (state, targets, activity) or was created; `clusters` are its targets when few enough to list;
 *  - cluster: an agent report changed what's known about a cluster;
 *  - issues: issue triage changed;
 *  - connected: the stream (re)opened; resync: it reopened after a drop, so signals may have been missed.
 */
export type RealtimeDetail =
  | { type: "rollout"; ref: string; clusters?: string[] }
  | { type: "cluster"; id: string }
  | { type: "issues" }
  | { type: "connected" }
  | { type: "resync" };

/** After EventSource gives up (an error response), reopen after this long, doubling up to the max. */
const RECONNECT_MIN_MS = 5_000;
const RECONNECT_MAX_MS = 60_000;

/** Where the tab's one live connection stands. */
export type RealtimeStatus = "connecting" | "live" | "offline";

let status: RealtimeStatus = "connecting";
const listeners = new Set<() => void>();

function setStatus(next: RealtimeStatus) {
  if (next === status) return;
  status = next;
  for (const l of listeners) l();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

/** The live connection's state: pages poll only while it isn't "live". */
export function useRealtimeStatus(): RealtimeStatus {
  return useSyncExternalStore(
    subscribe,
    () => status,
    () => "connecting" as const,
  );
}

/**
 * Opens the tab's ONE EventSource (/api/stream) and re-dispatches each signal
 * as a window event, so every live part of the page listens without opening
 * its own stream. EventSource reconnects by itself (the API asks for 5 s, and
 * ends each stream after a while so the session is checked again); the API
 * greets every (re)opened stream with "connected", so a second one means
 * signals may have been missed and listeners get a "resync" to catch up.
 * Mounted once in the (app) layout, keyed by organization.
 */
export function RealtimeListener() {
  useEffect(() => {
    if (typeof EventSource === "undefined") {
      setStatus("offline");
      return;
    }
    let es: EventSource | null = null;
    let greeted = false;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let backoff = RECONNECT_MIN_MS;
    let disposed = false;
    const connect = () => {
      retry = null;
      if (disposed) return;
      setStatus("connecting");
      const source = new EventSource("/api/stream");
      es = source;
      source.onopen = () => {
        backoff = RECONNECT_MIN_MS;
        setStatus("live");
      };
      source.onerror = () => {
        if (source.readyState !== EventSource.CLOSED) return setStatus("connecting");
        // EventSource gives up on an error response (API restarting, 503, signed out): try again later, backing off.
        setStatus("offline");
        if (!disposed && !retry) {
          retry = setTimeout(connect, backoff);
          backoff = Math.min(backoff * 2, RECONNECT_MAX_MS);
        }
      };
      source.onmessage = (e) => {
        setStatus("live");
        try {
          const detail = JSON.parse(e.data as string) as RealtimeDetail;
          if (detail?.type === "connected") {
            if (greeted) window.dispatchEvent(new CustomEvent<RealtimeDetail>(REALTIME_EVENT, { detail: { type: "resync" } }));
            greeted = true;
          }
          window.dispatchEvent(new CustomEvent<RealtimeDetail>(REALTIME_EVENT, { detail }));
        } catch {
          // A malformed frame.
        }
      };
    };
    connect();
    const onOffline = () => setStatus("offline");
    const onOnline = () => {
      if (es?.readyState === EventSource.OPEN) return setStatus("live");
      if (es?.readyState === EventSource.CLOSED) {
        if (retry) clearTimeout(retry);
        connect();
      }
    };
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      disposed = true;
      if (retry) clearTimeout(retry);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
      es?.close();
      setStatus("offline");
    };
  }, []);
  return null;
}

/** Run `handler` for each live signal (the latest handler, without re-subscribing). */
export function useRealtime(handler: (detail: RealtimeDetail) => void) {
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => {
    const on = (e: Event) => ref.current((e as CustomEvent<RealtimeDetail>).detail);
    window.addEventListener(REALTIME_EVENT, on);
    return () => window.removeEventListener(REALTIME_EVENT, on);
  }, []);
}

/**
 * Which signals a page cares about. Every listed condition is OR-ed:
 *  - rollouts: any rollout signal (lists, overview), or only these refs;
 *  - cluster: this cluster's reports, and rollouts that target it (or might: a signal with too many targets to list);
 *  - clusters: any cluster report;
 *  - issues: issue triage.
 */
export type LiveMatch = { rollouts?: true | string[]; cluster?: string; clusters?: boolean; issues?: boolean };

export function matches(m: LiveMatch, d: RealtimeDetail): boolean {
  switch (d.type) {
    case "rollout":
      return m.rollouts === true || (Array.isArray(m.rollouts) && m.rollouts.includes(d.ref)) || (!!m.cluster && (!d.clusters || d.clusters.includes(m.cluster)));
    case "cluster":
      return !!m.clusters || m.cluster === d.id;
    case "issues":
      return !!m.issues;
    default:
      return false;
  }
}

/** A signal refreshes after this long (one operation often logs several activity entries: one refresh)… */
const DEBOUNCE_MS = 300;
/** …but at most once per this long, however many signals arrive (lib/throttle.ts). */
const THROTTLE_MS = 5_000;
/** While the stream isn't live, pages with work in flight poll this often. */
const FALLBACK_POLL_MS = 15_000;

/** One throttle for the component's lifetime, always calling the latest `run`. */
function useThrottle(run: () => void, leadMs: number, waitMs: number) {
  const latest = useRef(run);
  useEffect(() => {
    latest.current = run;
  });
  const throttle = useRef<ReturnType<typeof createThrottle> | null>(null);
  throttle.current ??= createThrottle(() => latest.current(), { leadMs, waitMs });
  useEffect(() => () => throttle.current?.cancel(), []);
  return throttle.current;
}

/**
 * Re-fetch the page's server components in place (router.refresh) when a
 * matching signal arrives, and after a reconnect: 300 ms after the first
 * signal, then at most once every 5 s while they keep coming. While the live
 * connection is down and `poll` is set (the page has work in flight), it
 * refreshes every 15 s instead. Renders nothing.
 */
export function LiveRefresh({ match, poll = false }: { match: LiveMatch; poll?: boolean }) {
  const router = useRouter();
  const live = useRealtimeStatus() === "live";
  /** A signal arrived while the tab was hidden: refresh when it's shown. */
  const stale = useRef(false);
  const throttle = useThrottle(
    () => {
      // A hidden tab catches up when it's shown again (below), not on every signal.
      if (document.visibilityState === "hidden") stale.current = true;
      else router.refresh();
    },
    DEBOUNCE_MS,
    THROTTLE_MS,
  );

  useRealtime((d) => {
    if (d.type !== "resync" && !matches(match, d)) return;
    throttle.trigger();
  });

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible" && stale.current) {
        stale.current = false;
        router.refresh();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [router]);

  useEffect(() => {
    if (live || !poll) return;
    const id = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, FALLBACK_POLL_MS);
    return () => clearInterval(id);
  }, [live, poll, router]);

  return null;
}

/**
 * For client components that load their own data (slide-in panels, nav counts): a number that goes up when a
 * matching signal arrives or the stream reconnects (`delayMs` after the first, then at most once per 5 s). Put it
 * in the loading effect's deps. `null` matches nothing.
 */
export function useLiveVersion(match: LiveMatch | null, delayMs = DEBOUNCE_MS): number {
  const [version, setVersion] = useState(0);
  const throttle = useThrottle(() => setVersion((v) => v + 1), delayMs, THROTTLE_MS);
  useRealtime((d) => {
    if (!match || (d.type !== "resync" && !matches(match, d))) return;
    throttle.trigger();
  });
  return version;
}

/** The header's status dot: green live, amber reconnecting, grey offline, with our Tooltip. */
export function LiveDot() {
  const { label, className } = DOT[useRealtimeStatus()];
  return (
    <Tooltip label={label} side="bottom">
      <span role="status" tabIndex={0} aria-label={label} className="inline-flex size-8 items-center justify-center rounded-md focus-visible:outline-2">
        <span aria-hidden="true" className={`size-2 rounded-full ${className}`} />
      </span>
    </Tooltip>
  );
}

const DOT: Record<RealtimeStatus, { label: string; className: string }> = {
  live: { label: "Live: pages update as things change", className: "bg-safe" },
  connecting: { label: "Reconnecting: pages may be out of date", className: "bg-warn" },
  offline: { label: "Offline: refresh to see changes", className: "bg-muted" },
};
