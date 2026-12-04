# webmcp-settle

Wait for a page's [WebMCP](https://github.com/webmachinelearning/webmcp) tools to finish registering, and navigate
single-page apps without answering early.

[![CI](https://github.com/Axelima/webmcp-settle/actions/workflows/ci.yml/badge.svg)](https://github.com/Axelima/webmcp-settle/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/webmcp-settle.svg)](https://www.npmjs.com/package/webmcp-settle)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Two small pieces, no dependencies, any framework:

- **`webmcp-settle`**: a ~200-line library for the page.
- **[`probe/`](probe/)**: a read-only command-line tool that measures when a site's tools register.

## The problem

Most pages load their WebMCP tool module after they render, so tools register some time after the page appears. A
navigation is also several steps: the address changes, the new heading is drawn, the document title is set in an
effect, and the page's tools register last.

An agent that acts when the first step finishes works with the wrong state. It reports the previous page's title, or
it lists tools and sees only the site-wide ones.

This was measured on a production site with about 200 WebMCP tools
([craftquantities.com](https://craftquantities.com/developers/webmcp/)) and discussed in
[webmachinelearning/webmcp#402](https://github.com/webmachinelearning/webmcp/issues/402). The site's `open_page` tool
was fixed with exactly the code in this package. Over 42 live navigations:

|  | before | after |
|---|---|---|
| Navigations answered while every one of the new page's tools was still unregistered | 36 / 42 | 1 / 42 |
| Calculator → calculator (the same `<h1>` element reused by React) | 8 s, then timed out | 0.2 s |
| `open_page` median | 1,042 ms | 771 ms |

The same timing shows up in Chrome DevTools MCP. Right after `navigate_page`, `list_webmcp_tools` returned the 8
site-wide tools; about a second later it returned all 19.

## Install

```sh
npm install webmcp-settle
```

## Use

### 1. Announce each registration

Wrap the step that loads and registers a page's tools, so a waiter knows it is in progress:

```ts
import { modelContext, registerTracked } from "webmcp-settle";

const context = modelContext(); // document.modelContext, or null where the browser has none
if (context) {
  const controller = new AbortController(); // abort it when the page unmounts: that unregisters the tools
  registerTracked(context, async () => (await import("./calculator-tools.js")).tools, controller.signal);
}
```

Code in another bundle can announce without importing anything:

```ts
window.dispatchEvent(new CustomEvent("webmcp:pending", { detail: registrationPromise }));
```

### 2. Wait for the tools

```ts
import { listenForPending, toolsSettled } from "webmcp-settle";

listenForPending(); // once, early: counts registrations announced with the window event
const complete = await toolsSettled({ timeoutMs: 5000 }); // false on timeout or abort
```

### 3. Navigate and answer only when the new page is there

For a site-wide navigation tool such as `open_page`:

```ts
import { navigateAndSettle } from "webmcp-settle";

const result = await navigateAndSettle((url) => router.push(url), "/calculators/concrete/", {
  headingSelector: "main h1",
});
// { arrived, toolsSettled, title, heading, path }
```

`navigateAndSettle` waits for four things, in order:

1. The address is the requested one.
2. The heading is new. It counts as new when it is a different element, or the same element with different text,
   because frameworks such as React reuse the `<h1>` between two pages of one kind.
3. The document title has had a short window to follow.
4. Every registration the new page announced has finished.

### With React

```tsx
import { useEffect } from "react";
import { modelContext, registerTracked } from "webmcp-settle";

export function useWebMcpTools(load: () => Promise<readonly { name: string }[]>, key: string) {
  useEffect(() => {
    const context = modelContext();
    if (!context) return;
    const controller = new AbortController();
    registerTracked(context, load, controller.signal);
    return () => controller.abort();
  }, [key]);
}
```

## API

| Export | What it does |
|---|---|
| `modelContext()` | `document.modelContext`, or `null` where the browser offers none |
| `registerTracked(context, load, signal?)` | Loads the tools, registers each with `signal`, skips refused names, announces the whole step. Resolves to the names registered |
| `trackPending(promise)` | Counts a registration in progress until it settles |
| `announcePending(promise, target?)` | Dispatches `webmcp:pending` with the promise; returns it |
| `listenForPending(target?)` | Starts counting announced registrations; returns a stop function |
| `pendingCount()` | Registrations not finished yet |
| `toolsSettled({ timeoutMs, signal, frames })` | `true` once none is pending; `false` on timeout or abort |
| `navigateAndSettle(navigate, url, options)` | Navigates and resolves `{ arrived, toolsSettled, title, heading, path }` |
| `waitFor(check, { timeoutMs, signal })` | Polls `check()` every animation frame |

## Measuring a site

[`probe/`](probe/) opens a site's pages in Chrome with WebMCP switched on. For each page it records when every tool
registers, the registration waves, and the time until the tool set settles. It can also time a site's own navigation
tool and count the tools that register after that tool has answered. It only reads the pages; the one exception is
the navigation tool you name, which it calls. See [probe/README.md](probe/README.md).

## Using the tools from Chrome DevTools MCP

[chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) lists and calls WebMCP tools when it is
started with `--categoryExperimentalWebmcp --chromeArg=--enable-features=WebMCP`. Remember that a list taken right
after `navigate_page` can be partial, so list again or use the site's own settled navigation tool.

## Requirements

- Browsers with WebMCP: Chrome with `--enable-features=WebMCP`. Elsewhere `modelContext()` returns `null` and
  nothing is loaded.
- The library is ES2022 with no dependencies.
- The probe needs Node 20+, Playwright, and an installed Chrome.

## License

[MIT](LICENSE). Made by [Craft Quantities](https://craftquantities.com), a free construction quantities site whose
pages expose their calculators to browser agents through WebMCP.
