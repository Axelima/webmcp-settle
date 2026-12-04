#!/usr/bin/env node
/**
 * webmcp-timing-probe — measure WHEN a site's WebMCP tools register, and whether a navigation tool returns before the
 * next page's tools exist.
 *
 * WHY
 *   WebMCP tools are registered by page scripts (document.modelContext.registerTool). Many sites register them in
 *   several waves: a few at load, more after hydration, more after lazy chunks arrive. An agent that lists tools at the
 *   load event, or that calls a site's own "open page" tool and lists tools as soon as it resolves, can see a partial
 *   set. This is the late-registration race discussed in webmachinelearning/webmcp#402. The probe measures it on real
 *   pages so sites (and the spec discussion) can work from numbers:
 *
 *   1. Registration waves: an init script wraps document.modelContext.registerTool (and provideContext, if present)
 *      before any page script runs and timestamps every registration. Reported per page: tools present at the load
 *      event, final tool count, waves (clusters separated by more than --wave-gap-ms), and when the set settled (no
 *      registration for --quiet-ms, capped at --settle-timeout-ms).
 *   2. Navigation race (optional): call the site's own navigation tool, then compare the title it returned with
 *      document.title once the page has settled, and count the new page's tools that registered AFTER the tool call
 *      resolved ("late tools"). Zero late tools means the tool waited for the next page's registrations.
 *   3. Read-only call timing (optional, --call-readonly): call tools annotated readOnlyHint that need no input, timing
 *      call -> toolactivated -> resolve, with Event Timing and Long Animation Frame entries inside the call window.
 *
 * SAFETY
 *   Read-only by default: it opens pages and records registrations. It never calls a tool unless asked, and then only
 *   tools annotated readOnlyHint with no required inputs (--call-readonly) or the one navigation tool you name
 *   (--navigate-tool). No telemetry; HTTP fetches (sitemaps) use the user-agent "webmcp-timing-probe".
 *
 * REQUIREMENTS
 *   - Node 18+.
 *   - Playwright (the "playwright" or "@playwright/test" package) installed in the current directory or in the
 *     directory given by --playwright.
 *   - An installed Google Chrome with native WebMCP (Chrome 158+). It is launched as channel "chrome" with
 *     --enable-features=WebMCPTesting,WebMCP --enable-blink-features=WebMCP,WebMCPTesting.
 *
 * USAGE
 *   node webmcp-timing-probe.mjs --url https://example.com/ --url https://example.com/docs/ --runs 3
 *   node webmcp-timing-probe.mjs --urls-file pages.txt --out ./timing
 *   node webmcp-timing-probe.mjs --sitemap https://example.com/sitemap.xml --max 30 --runs 2
 *   node webmcp-timing-probe.mjs --url https://craftquantities.com/ \
 *        --navigate-tool open_page --navigate-arg-json '{"path":"/build/"}'
 *   node webmcp-timing-probe.mjs --navigate-tool open_page --follow https://example.com/a/ https://example.com/b/
 *   node webmcp-timing-probe.mjs --url https://example.com/ --call-readonly --playwright ../some-project
 *
 * OPTIONS
 *   --url <u>                 page to probe (repeatable)
 *   --urls-file <file>        file with one URL per line (# comments allowed)
 *   --sitemap <url>           sitemap or sitemap index; pages are sampled evenly up to --max (default 20)
 *   --max <n>                 cap for sitemap pages (default 20)
 *   --runs <n>                runs per page, each in a fresh browser context (default 1)
 *   --quiet-ms <ms>           settled after this long without a registration (default 3000)
 *   --settle-timeout-ms <ms>  give up waiting for settle after this (default 20000)
 *   --wave-gap-ms <ms>        registrations further apart than this start a new wave (default 100)
 *   --navigate-tool <name>    the site's navigation tool (only this non-read-only tool is ever called)
 *   --navigate-arg-json <j>   arguments for it; "{path}" and "{url}" are replaced with the target's path / URL
 *                             (default with --follow: {"path":"{path}"})
 *   --follow <from> <to>      navigation race from page <from> to <to> (repeatable); without --follow the race runs
 *                             on every probed page with --navigate-arg-json as given
 *   --call-readonly           also time calls of readOnlyHint tools with no required inputs
 *   --call-max <n>            at most this many read-only tools per page (default 3)
 *   --headed                  show the browser
 *   --out <dir>               output directory (default ./webmcp-timing-out): results.json, summary.md
 *   --playwright <dir>        directory whose node_modules holds playwright or @playwright/test (default: cwd)
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

/* ---------------------------------------------------------------- arguments */
const argv = process.argv.slice(2);
const opts = { url: [], follow: [] };
const FLAGS = new Set(["call-readonly", "headed", "help"]);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith("--")) die(`unexpected argument: ${a}`);
  const name = a.slice(2);
  if (FLAGS.has(name)) { opts[name] = true; continue; }
  if (name === "follow") {
    const from = argv[++i], to = argv[++i];
    if (!from || !to) die("--follow needs two URLs: --follow <from> <to>");
    opts.follow.push({ from, to });
    continue;
  }
  const v = argv[++i];
  if (v === undefined) die(`--${name} needs a value`);
  if (name === "url") opts.url.push(v);
  else opts[name] = v;
}
if (opts.help) {
  const src = fs.readFileSync(new URL(import.meta.url), "utf8");
  console.log(src.slice(src.indexOf("/**") + 3, src.indexOf("*/")).replace(/^ \* ?/gm, ""));
  process.exit(0);
}
function die(msg) {
  console.error(`webmcp-timing-probe: ${msg}\nRun with --help for usage.`);
  process.exit(2);
}
const num = (name, fallback) => {
  const v = opts[name] === undefined ? fallback : Number(opts[name]);
  if (!Number.isFinite(v) || v < 0) die(`--${name} must be a non-negative number`);
  return v;
};
const RUNS = Math.max(1, num("runs", 1));
const MAX = Math.max(1, num("max", 20));
const QUIET_MS = num("quiet-ms", 3000);
const SETTLE_TIMEOUT_MS = num("settle-timeout-ms", 20_000);
const WAVE_GAP_MS = num("wave-gap-ms", 100);
const CALL_MAX = num("call-max", 3);
const NAV_TOOL = opts["navigate-tool"] ?? null;
const NAV_ARG_TEMPLATE = opts["navigate-arg-json"] ?? (opts.follow.length ? '{"path":"{path}"}' : null);
if (NAV_ARG_TEMPLATE) {
  try { JSON.parse(NAV_ARG_TEMPLATE.replaceAll("{path}", "x").replaceAll("{url}", "x")); }
  catch (e) { die(`--navigate-arg-json is not valid JSON: ${e.message}`); }
}
if (opts.follow.length && !NAV_TOOL) die("--follow needs --navigate-tool");
if (NAV_TOOL && !NAV_ARG_TEMPLATE) die("--navigate-tool needs --navigate-arg-json (or --follow)");
const OUT = path.resolve(opts.out ?? "webmcp-timing-out");
const UA = "webmcp-timing-probe";

/* ---------------------------------------------------------------- playwright */
function loadChromium() {
  const dir = path.resolve(opts.playwright ?? process.cwd());
  const req = createRequire(path.join(dir, "package.json"));
  for (const pkg of ["playwright", "@playwright/test"]) {
    try { return req(pkg).chromium; } catch {}
  }
  die(`cannot find Playwright from ${dir}.\n  Install it there (npm i -D playwright) or pass --playwright <dir> whose node_modules has playwright or @playwright/test.`);
}

/* ---------------------------------------------------------------- pages */
async function fetchText(url) {
  const r = await fetch(url, { headers: { "user-agent": UA } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.text();
}
async function sitemapUrls(url, depth = 0) {
  const xml = await fetchText(url);
  const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1].replaceAll("&amp;", "&"));
  if (/<sitemapindex[\s>]/.test(xml) && depth < 3) {
    const out = [];
    for (const m of locs) {
      try { out.push(...(await sitemapUrls(m, depth + 1))); } catch (e) { console.warn(`  skip sitemap ${m}: ${e.message}`); }
    }
    return out;
  }
  return locs;
}
const sampleEvenly = (xs, n) => (xs.length <= n ? xs : Array.from({ length: n }, (_, i) => xs[Math.floor((i * xs.length) / n)]));

async function pickPages() {
  const pages = [...opts.url];
  if (opts["urls-file"]) {
    const lines = fs.readFileSync(opts["urls-file"], "utf8").split(/\r?\n/).map((l) => l.trim());
    pages.push(...lines.filter((l) => l && !l.startsWith("#")));
  }
  if (opts.sitemap) {
    const all = [...new Set(await sitemapUrls(opts.sitemap))];
    console.log(`sitemap: ${all.length} URLs, sampling ${Math.min(all.length, MAX)}`);
    pages.push(...sampleEvenly(all, MAX));
  }
  for (const u of pages) {
    try { new URL(u); } catch { die(`not an absolute URL: ${u}`); }
  }
  return [...new Set(pages)];
}

/* ---------------------------------------------------------------- the in-page recorder (runs before any script) */
const INIT = () => {
  if (window.__webmcpProbe) return;
  const rec = (window.__webmcpProbe = { regs: [], events: [], loaf: [], et: [], ctx: false });
  const t = () => performance.now();
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) rec.loaf.push({ start: e.startTime, duration: e.duration, blocking: e.blockingDuration ?? 0 }); })
      .observe({ type: "long-animation-frame", buffered: true });
  } catch {}
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) rec.et.push({ name: e.name, start: e.startTime, duration: e.duration }); })
      .observe({ type: "event", buffered: true, durationThreshold: 16 });
  } catch {}
  const note = (tool, via) => rec.regs.push({
    name: tool?.name,
    t: t(),
    via,
    readOnly: tool?.annotations?.readOnlyHint === true,
    required: (() => { try { const s = typeof tool?.inputSchema === "string" ? JSON.parse(tool.inputSchema) : tool?.inputSchema; return (s?.required ?? []).length; } catch { return -1; } })(),
  });
  const wrap = (ctx) => {
    if (!ctx || ctx.__webmcpProbeWrapped) return;
    ctx.__webmcpProbeWrapped = true;
    rec.ctx = true;
    const reg = ctx.registerTool;
    if (typeof reg === "function") {
      ctx.registerTool = function (tool, options) { note(tool, "registerTool"); return reg.call(this, tool, options); };
    }
    const provide = ctx.provideContext;
    if (typeof provide === "function") {
      ctx.provideContext = function (context, ...rest) {
        for (const tool of context?.tools ?? []) note(tool, "provideContext");
        return provide.call(this, context, ...rest);
      };
    }
    for (const type of ["toolactivated", "toolcancel"]) {
      try { ctx.addEventListener(type, (e) => rec.events.push({ type, tool: e.toolName, t: t(), on: "modelContext" })); } catch {}
      window.addEventListener(type, (e) => rec.events.push({ type, tool: e.toolName, t: t(), on: "window" }));
    }
  };
  wrap(document.modelContext ?? navigator.modelContext);
};

/* ---------------------------------------------------------------- helpers */
const round = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);

/** Waits until no tool has registered (after sinceT) for QUIET_MS, or SETTLE_TIMEOUT_MS passes. */
async function waitSettled(page, sinceT = 0) {
  const started = Date.now();
  for (;;) {
    const s = await page.evaluate(() => ({ now: performance.now(), regs: window.__webmcpProbe?.regs ?? [] }));
    const after = s.regs.filter((r) => r.t >= sinceT);
    const last = after.length ? after[after.length - 1].t : null;
    if (s.now - (last ?? sinceT) >= QUIET_MS) return { settled: true, last };
    if (Date.now() - started > SETTLE_TIMEOUT_MS) return { settled: false, last };
    await page.waitForTimeout(100);
  }
}

function waves(regs) {
  const out = [];
  for (const r of regs) {
    const w = out[out.length - 1];
    if (w && r.t - w.end <= WAVE_GAP_MS) { w.end = r.t; w.count++; }
    else out.push({ start: r.t, end: r.t, count: 1 });
  }
  return out.map((w) => ({ at: round(w.start), until: round(w.end), tools: w.count }));
}

/** Calls one tool through the native surface, with its lifecycle measured in the page. */
async function callTool(page, name, args) {
  return page.evaluate(async ({ name, args }) => {
    const rec = window.__webmcpProbe;
    const ctx = document.modelContext ?? navigator.modelContext;
    const testing = navigator.modelContextTesting;
    const list = (await (ctx?.getTools?.() ?? testing?.listTools?.() ?? [])) || [];
    const tool = list.find((x) => x.name === name);
    if (!tool) return { error: `no tool ${name} (${list.length} listed)` };
    const evBefore = rec.events.length;
    const t0 = performance.now();
    let result, error;
    try {
      if (ctx?.executeTool) result = await ctx.executeTool(tool, args);
      else if (testing?.executeTool) result = await testing.executeTool(name, JSON.stringify(args));
      else error = "no executeTool on document.modelContext or navigator.modelContextTesting";
    } catch (e) { error = String(e?.message ?? e); }
    const t1 = performance.now();
    await new Promise((r) => setTimeout(r, 300)); // let the observers deliver
    const activated = rec.events.slice(evBefore).filter((e) => e.type === "toolactivated");
    const loaf = rec.loaf.filter((f) => f.start + f.duration >= t0 && f.start <= t1);
    let text;
    try { text = typeof result === "string" ? result : JSON.stringify(result); } catch { text = String(result); }
    return {
      t0, t1,
      ms: t1 - t0,
      activatedAfter: activated.length ? activated[0].t - t0 : null,
      activatedBeforeResolve: activated.length ? t1 - activated[0].t : null,
      activatedOn: activated.map((a) => a.on),
      eventTimingEntries: rec.et.filter((e) => e.start >= t0 && e.start <= t1).length,
      loafCount: loaf.length,
      loafMax: loaf.reduce((m, f) => Math.max(m, f.duration), 0),
      loafBlocking: loaf.reduce((s, f) => s + f.blocking, 0),
      error,
      text: text ?? "",
    };
  }, { name, args });
}

/** Best-effort title from a tool result: a "title" field anywhere in JSON, else "Opened: X", else a heading. */
function titleFromResult(text) {
  const find = (v, depth = 0) => {
    if (depth > 6 || v == null) return null;
    if (typeof v === "string") {
      if (/^\s*[[{]/.test(v)) { try { return find(JSON.parse(v), depth + 1); } catch {} }
      return null;
    }
    if (Array.isArray(v)) { for (const x of v) { const r = find(x, depth + 1); if (r) return r; } return null; }
    if (typeof v === "object") {
      if (typeof v.title === "string" && v.title.trim()) return v.title.trim();
      for (const x of Object.values(v)) { const r = find(x, depth + 1); if (r) return r; }
    }
    return null;
  };
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  const fromJson = find(parsed);
  if (fromJson) return fromJson;
  const flat = typeof parsed === "string" ? parsed : text.replace(/\\n/g, "\n");
  return (flat.match(/Opened:?\s+["“]?([^\n"”\\]+)/) ?? flat.match(/^#{1,3}\s+(.+)$/m) ?? [])[1]?.trim() ?? null;
}
const normTitle = (s) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();

function navArgs(target) {
  const u = new URL(target);
  const json = NAV_ARG_TEMPLATE.replaceAll("{path}", u.pathname + u.search + u.hash).replaceAll("{url}", u.href);
  return JSON.parse(json);
}

/* ---------------------------------------------------------------- one run of one page */
async function runPage(browser, url, run, navTarget) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(INIT);
  const page = await context.newPage();
  const out = { url, run };
  try {
    await page.goto(url, { waitUntil: "load", timeout: 45_000 });
    const s = await waitSettled(page);
    const data = await page.evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0];
      const fcp = performance.getEntriesByName("first-contentful-paint")[0];
      const p = window.__webmcpProbe;
      return { regs: p?.regs ?? [], ctx: !!p?.ctx, load: nav?.loadEventEnd ?? null, dcl: nav?.domContentLoadedEventEnd ?? null, fcp: fcp?.startTime ?? null, loaf: p?.loaf ?? [], title: document.title };
    });
    out.title = data.title;
    out.nativeContext = data.ctx;
    out.load = round(data.load);
    out.dcl = round(data.dcl);
    out.fcp = round(data.fcp);
    out.settled = s.settled;
    out.tools = data.regs.length;
    out.toolNames = data.regs.map((r) => r.name);
    out.toolsAtLoad = data.regs.filter((r) => r.t <= data.load).length;
    out.firstRegistration = round(data.regs[0]?.t);
    out.lastRegistration = round(s.last);
    out.settleAfterLoad = s.last == null ? null : round(Math.max(0, s.last - data.load));
    out.waves = waves(data.regs);
    out.registrations = data.regs.map((r) => ({ name: r.name, t: round(r.t), via: r.via, readOnly: r.readOnly }));
    const upTo = s.last ?? data.load;
    out.loadLoafMax = round(data.loaf.filter((f) => f.start <= upTo).reduce((m, f) => Math.max(m, f.duration), 0));
    out.loadLoafCount = data.loaf.filter((f) => f.start <= upTo).length;

    if (opts["call-readonly"] && data.ctx) {
      out.calls = {};
      const seen = new Set();
      const candidates = data.regs.filter((r) => r.readOnly && r.required === 0 && r.name && r.name !== NAV_TOOL && !seen.has(r.name) && seen.add(r.name));
      for (const r of candidates.slice(0, CALL_MAX)) {
        const c = await callTool(page, r.name, {});
        delete c.t0; delete c.t1;
        c.text = c.text.slice(0, 300);
        for (const k of ["ms", "activatedAfter", "activatedBeforeResolve", "loafMax", "loafBlocking"]) c[k] = round(c[k]);
        out.calls[r.name] = c;
      }
    }

    if (navTarget && NAV_TOOL) {
      const hasTool = data.regs.some((r) => r.name === NAV_TOOL);
      if (!hasTool) {
        out.navigation = { skipped: `the page did not register ${NAV_TOOL}` };
      } else {
        const args = navArgs(navTarget);
        const before = await page.evaluate(() => performance.now());
        let r, crossDocument = false;
        try {
          r = await callTool(page, NAV_TOOL, args);
        } catch (e) {
          // a cross-document navigation destroys the page that made the call: the tool's answer is lost
          crossDocument = true;
          r = { error: String(e?.message ?? e).split("\n")[0], text: "", ms: null, t1: null };
          await page.waitForLoadState("load", { timeout: 45_000 }).catch(() => {});
        }
        if (!crossDocument && r.error?.startsWith("no tool")) {
          out.navigation = { skipped: r.error };
        } else {
          const s2 = await waitSettled(page, crossDocument ? 0 : before + 0.001);
          const after = await page.evaluate((since) => ({
            title: document.title,
            href: location.href,
            regs: (window.__webmcpProbe?.regs ?? []).filter((x) => x.t > since),
          }), crossDocument ? -1 : before);
          const returnedTitle = r.text ? titleFromResult(r.text) : null;
          const a = normTitle(returnedTitle), b = normTitle(after.title);
          out.navigation = {
            target: opts.follow.length ? navTarget : null,
            args,
            crossDocument,
            toolMs: round(r.ms),
            error: r.error ?? null,
            returnedTitle,
            finalTitle: after.title,
            titleMatches: returnedTitle ? (a === b || b.startsWith(a) || a.startsWith(b)) : null,
            arrivedAt: after.href,
            newPageTools: after.regs.length,
            settled: s2.settled,
            newToolsSettledAfterCall: crossDocument || s2.last == null ? null : round(s2.last - before),
            lateTools: crossDocument || r.t1 == null ? null : after.regs.filter((x) => x.t > r.t1).length,
            lateToolNames: crossDocument || r.t1 == null ? [] : after.regs.filter((x) => x.t > r.t1).map((x) => x.name),
            resultExcerpt: r.text.slice(0, 300),
          };
        }
      }
    }
  } catch (e) {
    out.error = String(e?.message ?? e).split("\n")[0];
  } finally {
    await context.close();
  }
  return out;
}

/* ---------------------------------------------------------------- main */
const median = (xs) => {
  const v = xs.filter((x) => typeof x === "number").sort((a, b) => a - b);
  return v.length ? v[Math.floor((v.length - 1) / 2)] : null;
};

const pages = await pickPages();
const jobs = [];
if (opts.follow.length) {
  for (const u of pages) jobs.push({ url: u, nav: null });
  for (const f of opts.follow) jobs.push({ url: f.from, nav: f.to });
} else {
  for (const u of pages) jobs.push({ url: u, nav: NAV_TOOL ? u : null });
}
if (!jobs.length) die("no pages: give --url, --urls-file, --sitemap or --follow");

const chromium = loadChromium();
fs.mkdirSync(OUT, { recursive: true });
let browser;
try {
  browser = await chromium.launch({
    channel: "chrome",
    headless: !opts.headed,
    args: ["--enable-features=WebMCPTesting,WebMCP", "--enable-blink-features=WebMCP,WebMCPTesting"],
  });
} catch (e) {
  die(`cannot launch installed Chrome (channel "chrome"): ${String(e?.message ?? e).split("\n")[0]}\n  Install Google Chrome 158+ (native WebMCP).`);
}
const chromeVersion = browser.version();
console.log(`Chrome ${chromeVersion}; ${jobs.length} page(s) x ${RUNS} run(s); quiet ${QUIET_MS} ms, cap ${SETTLE_TIMEOUT_MS} ms${NAV_TOOL ? `; navigation tool ${NAV_TOOL}` : ""}${opts["call-readonly"] ? "; read-only calls on" : ""}`);

const results = [];
for (const [i, job] of jobs.entries()) {
  for (let run = 1; run <= RUNS; run++) {
    const label = `[${i + 1}/${jobs.length}] run ${run} ${job.url}${job.nav && opts.follow.length ? ` -> ${job.nav}` : ""}`;
    process.stdout.write(`${label} ... `);
    const r = await runPage(browser, job.url, run, job.nav);
    results.push(r);
    if (r.error) console.log(`ERROR ${r.error}`);
    else if (!r.nativeContext) console.log("no document.modelContext (WebMCP not enabled in this Chrome?)");
    else {
      let line = `${r.toolsAtLoad} at load, ${r.tools} final, ${r.waves.length} wave(s), settled ${r.settleAfterLoad ?? "-"} ms after load${r.settled ? "" : " (NOT settled)"}`;
      if (r.navigation?.skipped) line += `; navigation skipped: ${r.navigation.skipped}`;
      else if (r.navigation) line += `; ${NAV_TOOL} ${r.navigation.toolMs ?? "-"} ms, late tools ${r.navigation.lateTools ?? "-"}, title ${r.navigation.titleMatches === true ? "matches" : r.navigation.titleMatches === false ? "DIFFERS" : "not returned"}`;
      console.log(line);
    }
  }
}
await browser.close();

/* ---------------------------------------------------------------- output */
const ok = results.filter((r) => !r.error && r.nativeContext);
const byUrl = new Map();
for (const r of ok) (byUrl.get(r.url) ?? byUrl.set(r.url, []).get(r.url)).push(r);
const perPage = [...byUrl.entries()].map(([url, rs]) => ({
  url,
  runs: rs.length,
  toolsAtLoad: median(rs.map((r) => r.toolsAtLoad)),
  tools: median(rs.map((r) => r.tools)),
  waves: median(rs.map((r) => r.waves.length)),
  firstWaveTools: median(rs.map((r) => r.waves[0]?.tools ?? 0)),
  firstRegistration: median(rs.map((r) => r.firstRegistration)),
  load: median(rs.map((r) => r.load)),
  lastRegistration: median(rs.map((r) => r.lastRegistration)),
  settleAfterLoad: median(rs.map((r) => r.settleAfterLoad)),
  unsettledRuns: rs.filter((r) => !r.settled).length,
}));
const navs = ok.filter((r) => r.navigation && !r.navigation.skipped).map((r) => ({ from: r.url, run: r.run, ...r.navigation }));
const calls = ok.flatMap((r) => Object.entries(r.calls ?? {}).map(([tool, c]) => ({ url: r.url, run: r.run, tool, ...c })));

fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify({
  when: new Date().toISOString(),
  chrome: chromeVersion,
  settings: { runs: RUNS, quietMs: QUIET_MS, settleTimeoutMs: SETTLE_TIMEOUT_MS, waveGapMs: WAVE_GAP_MS, navigateTool: NAV_TOOL, navigateArgs: NAV_ARG_TEMPLATE, callReadonly: !!opts["call-readonly"] },
  perPage, navigation: navs, calls, raw: results,
}, null, 2));

const pathOf = (u) => { try { const x = new URL(u); return x.host + x.pathname; } catch { return u; } };
const cell = (v) => (v == null ? "-" : String(v).replace(/\|/g, "\\|"));
const md = [];
md.push("# WebMCP registration timing", "");
md.push(`Chrome ${chromeVersion}, ${new Date().toISOString()}. ${RUNS} run(s) per page; medians shown. Settled = no registration for ${QUIET_MS} ms (cap ${SETTLE_TIMEOUT_MS} ms); waves split at gaps > ${WAVE_GAP_MS} ms. Times in ms from navigation start.`, "");
md.push("| Page | Tools at load | Final tools | Waves | First wave (tools @ ms) | Load | Last registration | Settle after load | Unsettled runs |");
md.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
for (const p of perPage) md.push(`| ${cell(pathOf(p.url))} | ${cell(p.toolsAtLoad)} | ${cell(p.tools)} | ${cell(p.waves)} | ${p.firstRegistration == null ? "-" : `${p.firstWaveTools} @ ${p.firstRegistration}`} | ${cell(p.load)} | ${cell(p.lastRegistration)} | ${cell(p.settleAfterLoad)} | ${p.unsettledRuns} |`);
const failed = results.filter((r) => r.error || !r.nativeContext);
if (failed.length) {
  md.push("", "Failed or no WebMCP:", "");
  for (const r of failed) md.push(`- ${r.url} (run ${r.run}): ${r.error ?? "no document.modelContext"}`);
}
if (NAV_TOOL) {
  md.push("", `## Navigation race (${NAV_TOOL})`, "");
  md.push("Late tools = tools of the new page that registered after the tool call resolved (0 = the tool waited for them).", "");
  if (navs.length) {
    md.push("| From | Target / args | Run | Tool ms | Returned title | Final title | Title matches | New page tools | Late tools | Settled after call |");
    md.push("|---|---|---:|---:|---|---|---|---:|---:|---:|");
    for (const n of navs) md.push(`| ${cell(pathOf(n.from))} | ${cell(n.target ? pathOf(n.target) : JSON.stringify(n.args))} | ${n.run} | ${cell(n.toolMs)} | ${cell(n.returnedTitle)} | ${cell(n.finalTitle)} | ${n.titleMatches == null ? "-" : n.titleMatches ? "yes" : "NO"} | ${cell(n.newPageTools)} | ${cell(n.lateTools)} | ${cell(n.newToolsSettledAfterCall)} |`);
    if (navs.some((n) => n.crossDocument)) md.push("", "Cross-document navigations lose the tool's answer (the calling page is gone); late tools cannot be measured for them.");
  }
  const skipped = ok.filter((r) => r.navigation?.skipped);
  for (const r of skipped) md.push(`- skipped on ${r.url} (run ${r.run}): ${r.navigation.skipped}`);
}
if (calls.length) {
  md.push("", "## Read-only tool calls", "");
  md.push("| Page | Tool | Call ms | toolactivated after call | Activated before resolve | Event Timing entries | LoAF count | LoAF max | Error |");
  md.push("|---|---|---:|---:|---:|---:|---:|---:|---|");
  for (const c of calls) md.push(`| ${cell(pathOf(c.url))} | ${cell(c.tool)} | ${cell(c.ms)} | ${cell(c.activatedAfter)} | ${cell(c.activatedBeforeResolve)} | ${c.eventTimingEntries} | ${c.loafCount} | ${cell(c.loafMax)} | ${cell(c.error)} |`);
}
fs.writeFileSync(path.join(OUT, "summary.md"), md.join("\n") + "\n");
console.log(`\nwrote ${path.join(OUT, "results.json")}\nwrote ${path.join(OUT, "summary.md")}`);
