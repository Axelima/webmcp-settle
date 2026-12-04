import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { announcePending, listenForPending, modelContext, pendingCount, PENDING_EVENT, registerTracked, toolsSettled, trackPending } from "../src/index.js";

const later = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

describe("toolsSettled", () => {
  let stop: () => void = () => undefined;
  beforeEach(() => {
    stop = listenForPending(window);
  });
  afterEach(async () => {
    stop();
    await toolsSettled({ timeoutMs: 2000 });
  });

  it("resolves true at once when nothing is pending", async () => {
    expect(pendingCount()).toBe(0);
    expect(await toolsSettled({ timeoutMs: 200 })).toBe(true);
  });

  it("waits for a tracked registration", async () => {
    let done = false;
    trackPending(later(80, null).then(() => (done = true)));
    expect(pendingCount()).toBe(1);
    expect(await toolsSettled({ timeoutMs: 2000 })).toBe(true);
    expect(done).toBe(true);
    expect(pendingCount()).toBe(0);
  });

  it("waits for a registration announced through the window event", async () => {
    let done = false;
    window.dispatchEvent(new CustomEvent(PENDING_EVENT, { detail: later(60, null).then(() => (done = true)) }));
    expect(await toolsSettled({ timeoutMs: 2000 })).toBe(true);
    expect(done).toBe(true);
  });

  it("also waits for registrations announced while it waits", async () => {
    const order: string[] = [];
    announcePending(later(40, null).then(() => {
      order.push("first");
      announcePending(later(60, null).then(() => order.push("second")));
    }));
    expect(await toolsSettled({ timeoutMs: 2000 })).toBe(true);
    expect(order).toEqual(["first", "second"]);
  });

  it("counts a rejected registration as finished", async () => {
    trackPending(Promise.reject(new Error("refused")));
    expect(await toolsSettled({ timeoutMs: 500 })).toBe(true);
  });

  it("resolves false on timeout", async () => {
    trackPending(later(400, null));
    expect(await toolsSettled({ timeoutMs: 50 })).toBe(false);
  });

  it("resolves false when aborted", async () => {
    const controller = new AbortController();
    trackPending(later(300, null));
    setTimeout(() => controller.abort(), 30);
    expect(await toolsSettled({ timeoutMs: 2000, signal: controller.signal })).toBe(false);
  });
});

describe("registerTracked", () => {
  afterEach(() => {
    delete (document as unknown as { modelContext?: unknown }).modelContext;
  });

  it("registers each loaded tool with the signal, skips a refused one, and is waited for", async () => {
    const seen: { name: string; signal?: AbortSignal }[] = [];
    const context = {
      registerTool(tool: { name: string }, options?: { signal?: AbortSignal }) {
        if (tool.name === "taken") throw new Error("name taken");
        seen.push({ name: tool.name, signal: options?.signal });
      },
    };
    Object.defineProperty(document, "modelContext", { value: context, configurable: true });
    expect(modelContext()).toBe(context);
    const controller = new AbortController();
    const names = registerTracked(context, () => later(50, [{ name: "a" }, { name: "taken" }, { name: "b" }]), controller.signal);
    expect(pendingCount()).toBeGreaterThan(0);
    expect(await toolsSettled({ timeoutMs: 2000 })).toBe(true);
    expect(await names).toEqual(["a", "b"]);
    expect(seen.map((s) => s.name)).toEqual(["a", "b"]);
    expect(seen.every((s) => s.signal === controller.signal)).toBe(true);
  });

  it("modelContext() is null where the browser offers none", () => {
    expect(modelContext()).toBeNull();
  });
});
