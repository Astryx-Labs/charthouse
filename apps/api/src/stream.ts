import { realtime } from "@charthouse/domain";
import type { Hono } from "hono";
import { EventEmitter } from "node:events";

import type { ResolveSession } from "./session";

/**
 * Live updates:
 *
 *   GET /api/stream   text/event-stream of tiny signals for the caller's organization:
 *                     {type:"rollout", ref, clusters?} · {type:"cluster", id} · {type:"issues"}
 *
 * Needs what every RPC needs: a signed-in member of an organization (the
 * session cookie or an API token); signals are only ever sent to streams of
 * the organization they belong to. They carry ids, never values: the page
 * refetches through the session-checked API.
 *
 * Cross-replica over Postgres LISTEN/NOTIFY: any replica's
 * realtime.publishRealtime reaches this process's ONE listening connection
 * (opened with the first stream; postgres.js re-listens after a reconnect),
 * which fans each signal out to this process's open streams of that
 * organization, at most one burst per organization every COALESCE_MS
 * (5 s; later signals in the window are de-duplicated and sent when it
 * ends). A stream opens with `retry: 5000` and a `connected` event (a
 * second one on the client means it reconnected and should resync), then a
 * `: ping` comment every 25 s keeps proxies from closing it. Streams end
 * after MAX_STREAM_MS so the browser reconnects and the session is checked
 * again (a revoked session or a switched organization stops hearing signals).
 * Bun's idle timeout is lifted for this path in index.ts.
 */
export type Listen = (channel: string, onMessage: (payload: string) => void) => Promise<unknown>;

export const STREAM_PATH = "/api/stream";
export const HEARTBEAT_MS = 25_000;
/** One user's open streams (one per tab) at most. */
export const MAX_USER_STREAMS = 10;
/** Open streams one API process holds at most. */
export const MAX_STREAMS = 2000;
/** A stream's lifetime before the browser is made to reconnect (and re-authenticate); jittered by up to 10%. */
export const MAX_STREAM_MS = 30 * 60_000;

/** Signals to one organization's streams go out at most once per this window (the first at once, the rest batched). */
export const COALESCE_MS = 5_000;

type Signal = realtime.RealtimeSignal;

/** Signals with the same key say the same thing (the latest wins). */
export function signalKey(s: Signal): string {
  return s.type === "rollout" ? `rollout:${s.ref}` : s.type === "cluster" ? `cluster:${s.id}` : s.type;
}

/** Two held signals of one key: a rollout's target lists are merged (no list on either: "could be any cluster"). */
export function mergeSignals(held: Signal | undefined, next: Signal): Signal {
  if (held?.type !== "rollout" || next.type !== "rollout") return next;
  if (!held.clusters || !next.clusters) return { type: "rollout", ref: next.ref };
  return { type: "rollout", ref: next.ref, clusters: [...new Set([...held.clusters, ...next.clusters])] };
}

export type StreamDeps = {
  resolveSession: ResolveSession;
  /** COALESCE_MS by default; 0 delivers every signal at once. */
  coalesceMs?: number;
  /** Subscribe to a Postgres channel (postgres.js sql.listen). Absent: no cross-process signals (tests). */
  listen?: Listen;
  heartbeatMs?: number;
  maxUserStreams?: number;
  maxStreams?: number;
  maxStreamMs?: number;
};

const noStore = (body: string, status: number, extra: Record<string, string> = {}) => new Response(body, { status, headers: { "cache-control": "no-store", ...extra } });

export function mountStream(app: Hono, deps: StreamDeps) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0); // one listener per open stream
  const closers = new Set<() => void>();
  let listening: Promise<unknown> | null = null;
  const perUser = new Map<string, number>();

  /**
   * Per organization, at most one burst of signals per COALESCE_MS: the first signal goes out at once, the ones
   * that follow within the window are held (one per rollout ref / cluster id / kind, the latest kept, rollout
   * target lists merged) and go out together when it ends. A busy fleet then costs each open tab a refetch every
   * few seconds at most, not one per agent report.
   */
  const coalesceMs = deps.coalesceMs ?? COALESCE_MS;
  const windows = new Map<string, { held: Map<string, Signal>; timer: ReturnType<typeof setTimeout> }>();
  const openWindow = (org: string) => {
    const timer = setTimeout(() => {
      const w = windows.get(org);
      windows.delete(org);
      if (!w?.held.size) return;
      for (const s of w.held.values()) emitter.emit(org, s);
      openWindow(org);
    }, coalesceMs);
    (timer as { unref?: () => void }).unref?.();
    windows.set(org, { held: new Map(), timer });
  };
  const deliver = (org: string, signal: Signal) => {
    if (coalesceMs <= 0) return void emitter.emit(org, signal);
    const w = windows.get(org);
    if (!w) {
      emitter.emit(org, signal);
      openWindow(org);
      return;
    }
    const key = signalKey(signal);
    w.held.set(key, mergeSignals(w.held.get(key), signal));
  };

  /** Deliver a NOTIFY payload to this process's streams of its organization. */
  const dispatch = (payload: string) => {
    try {
      const { org, ...signal } = JSON.parse(payload) as realtime.RealtimePayload;
      if (typeof org !== "string" || !org || typeof signal.type !== "string") return;
      deliver(org, signal);
    } catch {
      // A malformed payload is dropped.
    }
  };

  const ensureListener = () => {
    if (listening || !deps.listen) return;
    listening = deps.listen(realtime.REALTIME_CHANNEL, dispatch).catch((error: unknown) => {
      console.error("[stream] LISTEN failed", error);
      listening = null;
    });
  };

  app.get(STREAM_PATH, async (c) => {
    const session = await deps.resolveSession(c.req.raw).catch(() => null);
    if (!session) return noStore("Sign in required", 401);
    if (!session.organizationId) return noStore("Not a member of an organization", 403);
    const org = session.organizationId;
    const user = session.userId;
    if ((perUser.get(user) ?? 0) >= (deps.maxUserStreams ?? MAX_USER_STREAMS)) return noStore("Too many open streams", 429, { "retry-after": "30" });
    if (closers.size >= (deps.maxStreams ?? MAX_STREAMS)) return noStore("Busy", 503, { "retry-after": "30" });
    ensureListener();
    perUser.set(user, (perUser.get(user) ?? 0) + 1);

    const encoder = new TextEncoder();
    const signal = c.req.raw.signal;
    const lifetime = deps.maxStreamMs ?? MAX_STREAM_MS;
    let closeStream = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const send = (chunk: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            close();
          }
        };
        const onSignal = (s: unknown) => send(`data: ${JSON.stringify(s)}\n\n`);
        const heartbeat = setInterval(() => send(": ping\n\n"), deps.heartbeatMs ?? HEARTBEAT_MS);
        const expiry = setTimeout(() => close(), lifetime + Math.random() * lifetime * 0.1);
        function close() {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          clearTimeout(expiry);
          emitter.off(org, onSignal);
          const n = (perUser.get(user) ?? 1) - 1;
          if (n > 0) perUser.set(user, n);
          else perUser.delete(user);
          closers.delete(close);
          signal.removeEventListener("abort", close);
          try {
            controller.close();
          } catch {
            // already closed
          }
        }
        closeStream = close;
        closers.add(close);
        signal.addEventListener("abort", close);
        emitter.on(org, onSignal);
        send("retry: 5000\n\n");
        send(`data: ${JSON.stringify({ type: "connected" })}\n\n`);
      },
      cancel() {
        closeStream();
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        // NGINX (the ingress) and anything else in front: don't buffer this.
        "x-accel-buffering": "no",
      },
    });
  });

  return {
    dispatch,
    /** Open streams in this process. */
    openCount: () => closers.size,
    /** Close every open stream (graceful shutdown: they would otherwise hold the process open). */
    closeAll: () => {
      for (const close of [...closers]) close();
      for (const w of windows.values()) clearTimeout(w.timer);
      windows.clear();
    },
  };
}
