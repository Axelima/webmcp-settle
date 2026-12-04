/**
 * Tool registrations still in progress, and waiting for them to finish.
 *
 * A page usually loads its WebMCP tool module after it mounts, so tools are registered some time after the page
 * appears. An agent that navigates and then lists the tools straight away sees only the ones that were already there.
 * A page (or each component that registers tools) announces the promise that registers them; `toolsSettled()` waits
 * until every announced registration has finished.
 *
 * Announcing goes through a window event, so code that registers tools does not need to import this module: it can
 * dispatch `new CustomEvent(PENDING_EVENT, { detail: promise })` itself.
 */

/** The window event a page dispatches with the promise that registers its tools as `detail`. */
export const PENDING_EVENT = "webmcp:pending";

const pending = new Set<Promise<unknown>>();
let listening = false;

/** Counts `loading` as a registration in progress until it settles (fulfilled or rejected). */
export function trackPending(loading: PromiseLike<unknown>): void {
  const promise = Promise.resolve(loading);
  pending.add(promise);
  const done = () => {
    pending.delete(promise);
  };
  promise.then(done, done);
}

/**
 * Announces `loading` on `target` (the window by default) with {@link PENDING_EVENT}, for pages whose waiting code
 * lives in another bundle. Returns `loading` so it can be awaited in place.
 */
export function announcePending<T>(loading: Promise<T>, target: EventTarget | undefined = globalThis.window): Promise<T> {
  target?.dispatchEvent(new CustomEvent(PENDING_EVENT, { detail: loading }));
  return loading;
}

/**
 * Starts counting the registrations announced on `target` with {@link PENDING_EVENT}. Called once, before any page
 * code runs, by whatever waits for the tools (a navigation tool, a test harness). Returns a function that stops it.
 */
export function listenForPending(target: EventTarget | undefined = globalThis.window): () => void {
  if (!target || listening) return () => undefined;
  listening = true;
  const onPending = (event: Event) => {
    const loading = (event as CustomEvent<unknown>).detail;
    if (loading && typeof (loading as PromiseLike<unknown>).then === "function") trackPending(loading as PromiseLike<unknown>);
  };
  target.addEventListener(PENDING_EVENT, onPending);
  return () => {
    target.removeEventListener(PENDING_EVENT, onPending);
    listening = false;
  };
}

/** How many announced registrations have not finished yet. */
export function pendingCount(): number {
  return pending.size;
}

export interface SettleOptions {
  /** Give up after this long, in milliseconds (5000 by default). */
  timeoutMs?: number;
  /** Stop waiting when this aborts (resolves false). */
  signal?: AbortSignal;
  /**
   * Animation frames to wait first (2 by default), so a page that has just committed has had the chance to start its
   * registrations in its effects before the count is read.
   */
  frames?: number;
}

const nextFrame = () =>
  new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 16);
  });

/**
 * Resolves `true` once no announced registration is in progress, or `false` on timeout or abort. New registrations
 * announced while waiting are waited for too.
 */
export async function toolsSettled(options: SettleOptions = {}): Promise<boolean> {
  const { timeoutMs = 5000, signal, frames = 2 } = options;
  const until = Date.now() + timeoutMs;
  for (let i = 0; i < frames; i++) await nextFrame();
  while (pending.size > 0) {
    if (signal?.aborted) return false;
    const left = until - Date.now();
    if (left <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...pending]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, left);
      }),
    ]);
    clearTimeout(timer);
    await nextFrame();
  }
  return !signal?.aborted;
}

/** The members of a WebMCP tool this module relies on. */
export interface ToolLike {
  name: string;
  [key: string]: unknown;
}

/** The part of `document.modelContext` this module uses. */
export interface ModelContextLike {
  registerTool(tool: ToolLike, options?: { signal?: AbortSignal }): unknown;
}

/** The document's model context, or null where the browser offers none. */
export function modelContext(): ModelContextLike | null {
  const doc = (globalThis as { document?: { modelContext?: ModelContextLike } }).document;
  const context = doc?.modelContext;
  return context && typeof context.registerTool === "function" ? context : null;
}

/**
 * Loads and registers a page's tools as one tracked registration: `load()` returns the tool list (typically from a
 * dynamic import), each tool is registered with `signal`, and the whole step is announced so `toolsSettled()` waits
 * for it. A tool the browser refuses (a name already taken) is skipped. Resolves to the names registered.
 */
export function registerTracked(
  context: ModelContextLike,
  load: () => Promise<readonly ToolLike[]> | readonly ToolLike[],
  signal?: AbortSignal,
): Promise<string[]> {
  const run = (async () => {
    const tools = await load();
    const names: string[] = [];
    for (const tool of tools) {
      if (signal?.aborted) break;
      try {
        const result = context.registerTool(tool, signal ? { signal } : undefined);
        if (result && typeof (result as PromiseLike<unknown>).then === "function") await result;
        names.push(tool.name);
      } catch {
        continue;
      }
    }
    return names;
  })();
  trackPending(run);
  return announcePending(run);
}
