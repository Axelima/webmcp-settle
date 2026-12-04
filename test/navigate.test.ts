import { beforeEach, describe, expect, it } from "vitest";
import { announcePending, listenForPending, navigateAndSettle } from "../src/index.js";

listenForPending(window);

const later = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A tiny client-side router: the address changes at once, the heading after `drawMs`, the title after `titleMs`. */
function router({ drawMs = 30, titleMs = 60, toolsMs = 0, reuseHeading = false } = {}) {
  return (url: string) => {
    history.pushState(null, "", url);
    const name = url.split("/").filter(Boolean).pop() ?? "home";
    setTimeout(() => {
      const main = document.querySelector("main")!;
      const old = main.querySelector("h1");
      if (reuseHeading && old) old.textContent = `Page ${name}`;
      else main.innerHTML = `<h1>Page ${name}</h1>`;
      if (toolsMs) announcePending(later(toolsMs));
    }, drawMs);
    setTimeout(() => {
      document.title = `${name} | Site`;
    }, titleMs);
  };
}

describe("navigateAndSettle", () => {
  beforeEach(() => {
    history.replaceState(null, "", "/start/");
    document.body.innerHTML = "<main><h1>Page start</h1></main>";
    document.title = "start | Site";
  });

  it("answers with the new page's title, not the old one", async () => {
    const result = await navigateAndSettle(router(), "/concrete/");
    expect(result).toMatchObject({ arrived: true, toolsSettled: true, title: "concrete | Site", heading: "Page concrete", path: "/concrete/" });
  });

  it("sees a heading element that is reused with new text", async () => {
    const result = await navigateAndSettle(router({ reuseHeading: true }), "/tile/", { timeoutMs: 1000 });
    expect(result.arrived).toBe(true);
    expect(result.heading).toBe("Page tile");
  });

  it("waits for the new page's tool registrations", async () => {
    const started = Date.now();
    const result = await navigateAndSettle(router({ toolsMs: 150 }), "/deck/");
    expect(result.toolsSettled).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  });

  it("names the page by its heading when the title never changes", async () => {
    const result = await navigateAndSettle(router({ titleMs: 10_000 }), "/roof/", { titleTimeoutMs: 100 });
    expect(result.title).toBe("Page roof");
  });

  it("reports a page that never shows", async () => {
    const result = await navigateAndSettle(() => undefined, "/missing/", { timeoutMs: 100 });
    expect(result).toMatchObject({ arrived: false, toolsSettled: false });
  });
});
