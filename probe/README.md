# webmcp-timing-probe

A command-line tool that measures **when** a site's WebMCP tools register. It works on any site.

Many sites register their tools in waves: some at the load event, more after hydration, more once lazy-loaded code arrives. An agent that lists tools at load can see only part of the set. So can an agent that calls a site's "open page" tool and lists tools as soon as that call returns. This is the late-registration race discussed in [webmachinelearning/webmcp#402](https://github.com/webmachinelearning/webmcp/issues/402). The probe measures it on real pages.

## How it works

The probe adds a script that runs before any page script. That script wraps `document.modelContext.registerTool` (and `provideContext`, if the page has it) and records the time of every registration. For each page and run, the probe reports:

- how many tools existed at the load event
- the final tool count
- the registration waves (a new wave starts after a gap of more than 100 ms)
- when the tool set settled (no new registration for 3 s, giving up after 20 s)

Two measurements are optional:

- **Navigation race.** The probe calls the site's own navigation tool. It then compares the title the tool returned with `document.title` once the page has settled. It also counts the **late tools**: tools of the new page that registered after the call returned. 0 late tools means the navigation tool waited for the new page's tools.
- **Read-only call timing.** The probe calls tools marked `readOnlyHint` that need no input. It times call → `toolactivated` → resolve and records the Event Timing and Long Animation Frame (LoAF) entries inside that window.

**Read-only by default.** The probe calls no tools unless you ask. Then it calls only tools marked `readOnlyHint` that need no input, plus the one navigation tool you name. It sends no telemetry. Sitemap requests use the user-agent `webmcp-timing-probe`.

## Requirements

- Node 20 or later
- Playwright: the `playwright` or `@playwright/test` package, in the current directory or in the folder you pass with `--playwright`
- Google Chrome with WebMCP support, installed. The probe launches it as channel `chrome` with `--enable-features=WebMCPTesting,WebMCP --enable-blink-features=WebMCP,WebMCPTesting`.

## Usage

```sh
node probe/webmcp-timing-probe.mjs --url https://example.com/ --url https://example.com/docs/ --runs 3
node probe/webmcp-timing-probe.mjs --sitemap https://example.com/sitemap.xml --max 30
node probe/webmcp-timing-probe.mjs --url https://example.com/a/ \
     --navigate-tool open_page --navigate-arg-json '{"path":"/b/"}'
node probe/webmcp-timing-probe.mjs --navigate-tool open_page --follow https://example.com/a/ https://example.com/b/
```

| Flag | Meaning |
|---|---|
| `--url <u>` | Page to probe. You can repeat it. |
| `--urls-file <file>` | File with one URL per line. Lines starting with `#` are ignored. |
| `--sitemap <url>` | Sitemap or sitemap index. Pages are sampled evenly up to `--max`. |
| `--max <n>` | Most pages to take from the sitemap (default 20). |
| `--runs <n>` | Runs per page, each in a fresh browser context (default 1). |
| `--quiet-ms <ms>` | Gap with no new registration that counts as settled (default 3000). |
| `--settle-timeout-ms <ms>` | Longest wait for the set to settle (default 20000). |
| `--wave-gap-ms <ms>` | Gap that starts a new wave (default 100). |
| `--navigate-tool <name>` | The site's navigation tool. This is the only tool without `readOnlyHint` the probe will call. |
| `--navigate-arg-json <json>` | Arguments for the navigation tool. `{path}` and `{url}` are replaced with the target's path and URL. |
| `--follow <from> <to>` | Run the navigation race from `<from>` to `<to>`. You can repeat it. The default arguments are `{"path":"{path}"}`. |
| `--call-readonly` | Also time calls to read-only tools that need no input. |
| `--call-max <n>` | Most read-only tools to call per page (default 3). |
| `--headed` | Show the browser window. |
| `--out <dir>` | Output folder (default `./webmcp-timing-out`). |
| `--playwright <dir>` | Folder whose `node_modules` contains Playwright (default: the current directory). |

If a page does not register the navigation tool, the navigation race is skipped for that page and the report says so.

## Output

The probe writes two files to `--out`:

- `results.json`: the raw runs, including every registration with its time, plus medians for each page.
- `summary.md`: the tables below. Medians are taken across runs. Times are in ms from the start of navigation.

```
| Page | Tools at load | Final tools | Waves | First wave (tools @ ms) | Load | Last registration | Settle after load | Unsettled runs |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| example.com/calc/ | 0 | 19 | 2 | 8 @ 712.3 | 615.9 | 1170.2 | 554.3 | 0 |

## Navigation race (open_page)
| From | Target / args | Run | Tool ms | Returned title | Final title | Title matches | New page tools | Late tools | Settled after call |
|---|---|---:|---:|---|---|---|---:|---:|---:|
| example.com/calc/ | {"path":"/tile/"} | 1 | 980.6 | Tile Calculator | Tile Calculator | yes | 11 | 0 | 963.5 |
```

If you pass `--call-readonly`, a third table lists each read-only call: call time, time to `toolactivated`, Event Timing entries and LoAF entries.
