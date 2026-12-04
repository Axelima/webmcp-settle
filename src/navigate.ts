/**
 * Navigating inside a single-page app and answering only once the new page is really there.
 *
 * In a client-side navigation the address changes first, the new page's heading is drawn next, the document title is
 * set in an effect after that, and the page's own tools register later still. A navigation tool that answers at the
 * first of these reports the page it came from, or leaves the agent with the old page's tool list. This waits for
 * each step in turn.
 */
import { toolsSettled } from "./settle.js";

export interface WaitOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Resolves true once `check()` holds (checked every animation frame), false on timeout or abort. */
export function waitFor(check: () => boolean, { timeoutMs = 8000, signal }: WaitOptions = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const until = Date.now() + timeoutMs;
    const tick = () => {
      if (signal?.aborted) return resolve(false);
      let ok = false;
      try {
        ok = check();
      } catch {
        ok = false;
      }
      if (ok) return resolve(true);
      if (Date.now() >= until) return resolve(false);
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(tick);
      else setTimeout(tick, 16);
    };
    tick();
  });
}

export interface NavigateOptions {
  /** Where the page's main heading is (default "main h1"): its change marks the new page as drawn. */
  headingSelector?: string;
  /** How long the new page may take to show, in ms (default 8000). */
  timeoutMs?: number;
  /** How long to wait for the document title to follow the heading, in ms (default 1500). */
  titleTimeoutMs?: number;
  /** How long to wait for the new page's tools, in ms (default 5000). */
  toolsTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface NavigateResult {
  /** The new page was shown at the requested path before the timeout. */
  arrived: boolean;
  /** Every tool registration announced by the new page finished before its timeout. */
  toolsSettled: boolean;
  /** The new page's title: the document title, or its heading when the title was never updated. */
  title: string;
  heading: string;
  path: string;
}

const trimSlash = (p: string) => p.replace(/\/+$/, "") || "/";

/**
 * Calls `navigate(url)` (the app router's push, or a link click) and resolves once the requested path shows a new
 * heading, the title has had a moment to follow, and the new page's announced tool registrations have finished.
 *
 * A heading counts as new when it is a different element OR the same element with different text: frameworks such as
 * React keep the same `<h1>` between two pages of one kind, so an element check alone never sees the second page.
 */
export async function navigateAndSettle(navigate: (url: string) => unknown, url: string, options: NavigateOptions = {}): Promise<NavigateResult> {
  const { headingSelector = "main h1", timeoutMs = 8000, titleTimeoutMs = 1500, toolsTimeoutMs = 5000, signal } = options;
  const target = new URL(url, location.href);
  const samePage = trimSlash(target.pathname) === trimSlash(location.pathname);
  const oldHeading = document.querySelector(headingSelector);
  const oldHeadingText = oldHeading?.textContent ?? "";
  const oldTitle = document.title;

  navigate(url);

  const arrived = await waitFor(() => {
    if (trimSlash(location.pathname) !== trimSlash(target.pathname)) return false;
    const heading = document.querySelector(headingSelector);
    return heading !== null && (samePage || heading !== oldHeading || (heading.textContent ?? "") !== oldHeadingText);
  }, { timeoutMs, signal });

  const read = () => ({ heading: (document.querySelector(headingSelector)?.textContent ?? "").trim(), path: location.pathname + location.search });
  if (!arrived) return { arrived: false, toolsSettled: false, title: document.title, ...read() };

  if (!samePage) await waitFor(() => document.title !== oldTitle, { timeoutMs: titleTimeoutMs, signal });
  const settled = await toolsSettled({ timeoutMs: toolsTimeoutMs, signal });
  const now = read();
  const title = samePage || document.title !== oldTitle ? document.title : now.heading || document.title;
  return { arrived: true, toolsSettled: settled, title, ...now };
}
