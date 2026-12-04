#!/usr/bin/env -S deno run --allow-net --allow-read --allow-write --allow-run=ping
/**
 * Link Monitor - ping every Router / WAN IP found in a CSV and show live status in a web dashboard.
 *
 * Usage:
 *   deno run --allow-net --allow-read --allow-write --allow-run=ping monitor.ts devices.csv
 *
 * Options:
 *   --port=8080          Dashboard port                        (default 8080)
 *   --host=127.0.0.1     Bind address (use 0.0.0.0 for LAN)    (default 127.0.0.1)
 *   --interval=15        Seconds between ping cycles           (default 15)
 *   --timeout=2          Ping timeout in seconds               (default 2)
 *   --fail=2             Consecutive misses before DOWN        (default 2)
 *   --concurrency=64     Parallel pings                        (default 64)
 *   --log=ping-changes.jsonl   Status-change log file (JSON lines, appended, reloaded on start)
 *
 * CSV format: header row must contain "Router IP" and one "<ISP> WAN IP" column per link
 * (e.g. "Airtel WAN IP", "BSNL WAN IP", "Jio WAN IP", "PGCIL WAN IP"). Comma / tab / semicolon
 * separated files and pipe-delimited markdown-style tables are all accepted.
 * Cells such as "No Link", "NA" or blank are skipped.
 */

// ───────────────────────────── Types ─────────────────────────────
type Status = "up" | "down" | "unknown";

interface LinkInfo {
  id: string;
  ip: string;
  bw: string;
  csvStatus: string;
  csvSince: string;
}
interface Site {
  i: number;
  key: string;
  sno: string;
  plant: string;
  location: string;
  office: string;
  state: string;
  links: Record<string, LinkInfo | null>;
}
interface Target {
  id: string;
  ip: string;
  site: Site;
  link: string;
  status: Status;
  since: number | null;
  fails: number;
  rtt: number | null;
  sent: number;
  recv: number;
  checked: number | null;
}
interface Ev {
  ms: number;
  ts: string;
  time: string;
  id: string;
  plant: string;
  location: string;
  state: string;
  link: string;
  ip: string;
  from: Status;
  to: Status;
  prevMs: number | null;
  note?: string;
}

// ───────────────────────────── CLI ─────────────────────────────
function usage() {
  console.log(
    "Usage: deno run --allow-net --allow-read --allow-write --allow-run=ping monitor.ts <devices.csv> [options]\n" +
      "  --port=8080 --host=127.0.0.1 --interval=15 --timeout=2 --fail=2 --concurrency=64 --log=ping-changes.jsonl",
  );
}

function parseArgs(argv: string[]) {
  const o = {
    csv: "",
    port: 8080,
    host: "127.0.0.1",
    interval: 15,
    timeout: 2,
    fail: 2,
    concurrency: 64,
    log: "ping-changes.jsonl",
  };
  const num = (k: string, v: string | undefined, min: number) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < min) {
      console.error(`Invalid value for --${k}: ${v}`);
      Deno.exit(1);
    }
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      usage();
      Deno.exit(0);
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const k = eq > 0 ? a.slice(2, eq) : a.slice(2);
      const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
      switch (k) {
        case "port": o.port = num(k, v, 1); break;
        case "host": o.host = v; break;
        case "interval": o.interval = num(k, v, 1); break;
        case "timeout": o.timeout = Math.ceil(num(k, v, 1)); break;
        case "fail": o.fail = Math.floor(num(k, v, 1)); break;
        case "concurrency": o.concurrency = Math.floor(num(k, v, 1)); break;
        case "log": o.log = v; break;
        default:
          console.error(`Unknown option --${k}`);
          Deno.exit(1);
      }
    } else if (!o.csv) {
      o.csv = a;
    }
  }
  return o;
}

const opts = parseArgs(Deno.args);
if (!opts.csv) {
  usage();
  Deno.exit(1);
}

// ───────────────────────────── CSV parsing ─────────────────────────────
function parseTable(raw: string): string[][] {
  const text = raw.replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  const first = lines.find((l) => l.trim()) ?? "";

  // Pipe-delimited (markdown-style) table
  if ((first.match(/\|/g) || []).length >= 2) {
    return lines
      .filter((l) => l.trim())
      .map((l) => {
        const t = l.trim();
        const cells = t.split("|").map((c) => c.trim());
        if (t.startsWith("|")) cells.shift();
        if (t.endsWith("|")) cells.pop();
        return cells;
      })
      .filter((r) => !r.every((c) => c === "" || /^:?-{2,}:?$/.test(c)));
  }

  // Regular delimited file (quote-aware)
  const candidates = [",", "\t", ";"];
  let delim = ",";
  let best = 0;
  for (const d of candidates) {
    const n = first.split(d).length;
    if (n > best) {
      best = n;
      delim = d;
    }
  }
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else inQ = false;
      } else cell += c;
    } else if (c === '"') inQ = true;
    else if (c === delim) {
      row.push(cell.trim());
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell.trim());
      cell = "";
      rows.push(row);
      row = [];
    } else cell += c;
  }
  if (cell !== "" || row.length) {
    row.push(cell.trim());
    rows.push(row);
  }
  return rows.filter((r) => !r.every((c) => c === ""));
}

function validIPv4(s: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  return !!m && m.slice(1).every((x) => Number(x) <= 255);
}

// ───────────────────────────── State ─────────────────────────────
const sites: Site[] = [];
const targets = new Map<string, Target>();
const ipMap = new Map<string, Target[]>();
let linkNames: string[] = ["Router"];

const events: Ev[] = [];
const newEvents: Ev[] = [];
const dirty = new Set<string>();
const lastState = new Map<string, { to: Status; ms: number }>();

const info = {
  cycle: 0,
  running: false,
  cycleStart: 0,
  lastCycleEnd: 0,
  lastCycleMs: 0,
  targets: 0,
  uniqueIps: 0,
};
let infoDirty = true;

const fmtLocal = (ms: number) =>
  new Date(ms).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "medium" });

async function loadLog() {
  try {
    const text = await Deno.readTextFile(opts.log);
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as Ev;
        events.push(e);
        lastState.set(e.id, { to: e.to, ms: e.ms });
      } catch { /* ignore bad line */ }
    }
    if (events.length > 5000) events.splice(0, events.length - 5000);
  } catch { /* no log yet */ }
}

async function loadCsv() {
  const text = await Deno.readTextFile(opts.csv);
  const rows = parseTable(text);
  const hi = rows.findIndex((r) => r.some((c) => c.trim().toLowerCase() === "router ip"));
  if (hi < 0) throw new Error('Could not find a header row containing "Router IP" in the CSV.');
  const header = rows[hi].map((h) => h.trim().replace(/\s+/g, " "));
  const col = new Map<string, number>();
  header.forEach((h, i) => col.set(h.toLowerCase(), i));
  const get = (r: string[], name: string) => (r[col.get(name.toLowerCase()) ?? -1] ?? "").trim();

  const isps = header
    .map((h) => /^(.*?)\s+wan ip$/i.exec(h)?.[1])
    .filter((x): x is string => !!x);
  linkNames = ["Router", ...isps];

  const addTarget = (site: Site, link: string, ip: string, bw: string, csvStatus: string, csvSince: string) => {
    if (!validIPv4(ip)) {
      site.links[link] = null;
      return;
    }
    const id = `${site.key}|${link}|${ip}`;
    const restored = lastState.get(id);
    const t: Target = {
      id,
      ip,
      site,
      link,
      status: restored ? restored.to : "unknown",
      since: restored ? restored.ms : null,
      fails: 0,
      rtt: null,
      sent: 0,
      recv: 0,
      checked: null,
    };
    targets.set(id, t);
    const arr = ipMap.get(ip) ?? [];
    arr.push(t);
    ipMap.set(ip, arr);
    site.links[link] = { id, ip, bw, csvStatus, csvSince };
  };

  let idx = 0;
  for (const r of rows.slice(hi + 1)) {
    const routerIp = get(r, "Router IP");
    const location = get(r, "Location Name");
    const plant = get(r, "Plant Code");
    if (!routerIp && !location && !plant) continue;
    const sno = get(r, "SNo");
    const site: Site = {
      i: idx++,
      key: plant || sno || String(idx),
      sno: sno || String(idx),
      plant,
      location: location || routerIp,
      office: get(r, "Controlling Office"),
      state: get(r, "State"),
      links: {},
    };
    addTarget(site, "Router", routerIp, "", "", "");
    for (const n of isps) {
      addTarget(
        site,
        n,
        get(r, `${n} WAN IP`),
        get(r, `${n} Bandwidth`),
        get(r, `${n} Status`),
        get(r, `${n} Status Since`),
      );
    }
    sites.push(site);
  }
  info.targets = targets.size;
  info.uniqueIps = ipMap.size;
}

// ───────────────────────────── Ping ─────────────────────────────
const OS = Deno.build.os;
interface PingResult {
  ok: boolean;
  rtt: number | null;
  error?: string;
}

async function ping(ip: string, timeoutSec: number): Promise<PingResult> {
  if (!validIPv4(ip)) return { ok: false, rtt: null, error: "invalid ip" };
  const args = OS === "windows"
    ? ["-n", "1", "-w", String(timeoutSec * 1000), ip]
    : OS === "darwin"
    ? ["-c", "1", "-W", String(timeoutSec * 1000), ip]
    : ["-c", "1", "-W", String(timeoutSec), ip];
  let proc: Deno.CommandOutput;
  try {
    proc = await new Deno.Command("ping", {
      args,
      stdout: "piped",
      stderr: "piped",
      signal: AbortSignal.timeout((timeoutSec + 4) * 1000),
    }).output();
  } catch (e) {
    const err = e as Error;
    if (err.name === "AbortError" || err.name === "TimeoutError") return { ok: false, rtt: null };
    return { ok: false, rtt: null, error: err.message };
  }
  const out = new TextDecoder().decode(proc.stdout);
  // Windows returns exit 0 for "Destination host unreachable" replies, so also require TTL=
  const ok = proc.success && (OS !== "windows" || /TTL=/i.test(out));
  const m = /time[=<]\s*([\d.,]+)\s*ms/i.exec(out);
  const rtt = ok && m ? parseFloat(m[1].replace(",", ".")) : null;
  return { ok, rtt };
}

// ───────────────────────────── Events / logging ─────────────────────────────
let logChain: Promise<void> = Promise.resolve();
let logWarned = false;

function pushEvent(e: Ev) {
  events.push(e);
  if (events.length > 5000) events.shift();
  newEvents.push(e);
  logChain = logChain.then(() =>
    Deno.writeTextFile(opts.log, JSON.stringify(e) + "\n", { append: true }).catch((err) => {
      if (!logWarned) {
        logWarned = true;
        console.error(`Cannot write log file ${opts.log}: ${err.message}`);
      }
    })
  );
  const c = e.to === "down" ? "\x1b[31m" : "\x1b[32m";
  console.log(
    `${e.time}  ${c}${e.to.toUpperCase().padEnd(4)}\x1b[0m  ${e.location} [${e.link}] ${e.ip}` +
      (e.note ? `  (${e.note})` : "") +
      (e.prevMs != null && e.from === "down" ? `  was down ${Math.round(e.prevMs / 1000)}s` : ""),
  );
}

function transition(t: Target, to: "up" | "down", now: number) {
  const from = t.status;
  const prevMs = t.since != null ? now - t.since : null;
  t.status = to;
  t.since = now;
  dirty.add(t.id);
  if (from === "unknown" && to === "up") return; // healthy at startup: nothing to log
  pushEvent({
    ms: now,
    ts: new Date(now).toISOString(),
    time: fmtLocal(now),
    id: t.id,
    plant: t.site.plant,
    location: t.site.location,
    state: t.site.state,
    link: t.link,
    ip: t.ip,
    from,
    to,
    prevMs,
    note: from === "unknown" ? "initial check" : undefined,
  });
}

function applyResult(ip: string, r: PingResult) {
  const now = Date.now();
  for (const t of ipMap.get(ip) ?? []) {
    t.checked = now;
    t.sent++;
    if (r.ok) {
      t.recv++;
      t.rtt = r.rtt;
      t.fails = 0;
      if (t.status !== "up") transition(t, "up", now);
    } else {
      t.fails++;
      t.rtt = null;
      if (t.status !== "down" && t.fails >= opts.fail) transition(t, "down", now);
    }
    dirty.add(t.id);
  }
}

async function runCycle() {
  const ips = [...ipMap.keys()];
  let next = 0;
  info.running = true;
  info.cycleStart = Date.now();
  infoDirty = true;
  const worker = async () => {
    while (next < ips.length) {
      const ip = ips[next++];
      applyResult(ip, await ping(ip, opts.timeout));
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency, ips.length) }, worker));
  info.cycle++;
  info.running = false;
  info.lastCycleEnd = Date.now();
  info.lastCycleMs = info.lastCycleEnd - info.cycleStart;
  infoDirty = true;
}

async function monitorLoop() {
  while (true) {
    const started = Date.now();
    await runCycle();
    const wait = Math.max(500, opts.interval * 1000 - (Date.now() - started));
    await new Promise((r) => setTimeout(r, wait));
  }
}

// ───────────────────────────── Web server ─────────────────────────────
const dyn = (t: Target) => ({
  s: t.status,
  since: t.since,
  rtt: t.rtt,
  sent: t.sent,
  recv: t.recv,
  chk: t.checked,
});

function snapshot() {
  const states: Record<string, unknown> = {};
  for (const t of targets.values()) states[t.id] = dyn(t);
  return {
    sites,
    states,
    events: events.slice(-2000),
    info,
    meta: {
      linkNames,
      interval: opts.interval,
      fail: opts.fail,
      timeout: opts.timeout,
      csv: opts.csv,
      log: opts.log,
    },
  };
}

const enc = new TextEncoder();
const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();

function broadcastRaw(chunk: Uint8Array) {
  for (const c of clients) {
    try {
      c.enqueue(chunk);
    } catch {
      clients.delete(c);
    }
  }
}
const sse = (name: string, data: unknown) =>
  enc.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);

function flush() {
  if (!dirty.size && !newEvents.length && !infoDirty) return;
  const states: Record<string, unknown> = {};
  for (const id of dirty) {
    const t = targets.get(id);
    if (t) states[id] = dyn(t);
  }
  const msg = { states, events: newEvents.splice(0), info };
  dirty.clear();
  infoDirty = false;
  if (clients.size) broadcastRaw(sse("patch", msg));
}

const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

function logCsv() {
  const head = [
    "Timestamp (UTC)", "Local Time", "Plant Code", "Location", "State", "Link", "IP",
    "From", "To", "Previous State Duration (s)", "Note",
  ];
  const lines = [head.join(",")];
  for (const e of events) {
    lines.push(
      [
        e.ts, e.time, e.plant, e.location, e.state, e.link, e.ip, e.from, e.to,
        e.prevMs != null ? Math.round(e.prevMs / 1000) : "", e.note ?? "",
      ].map(csvCell).join(","),
    );
  }
  return lines.join("\n");
}

function handler(req: Request): Response {
  const url = new URL(req.url);
  switch (url.pathname) {
    case "/":
      return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
    case "/api/state":
      return Response.json(snapshot());
    case "/api/log":
      return Response.json(events.slice(-Number(url.searchParams.get("limit") || 500)));
    case "/api/log.csv":
      return new Response(logCsv(), {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="status-changes.csv"',
        },
      });
    case "/api/stream": {
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
          clients.add(c);
          c.enqueue(sse("snapshot", snapshot()));
        },
        cancel() {
          clients.delete(ctrl);
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          "x-accel-buffering": "no",
        },
      });
    }
    default:
      return new Response("Not found", { status: 404 });
  }
}

// ───────────────────────────── Dashboard page ─────────────────────────────
// NOTE: this is a String.raw template - the client code below must not contain backticks or dollar-brace.
const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Link Monitor</title>
<script src="https://cdn.tailwindcss.com"></script>
<style>
  :root { color-scheme: dark; }
  body { font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  .pulse-red { animation: pr 1.4s ease-in-out infinite; }
  @keyframes pr { 50% { opacity: .55; } }
  thead th { position: sticky; top: 0; z-index: 5; }
  ::-webkit-scrollbar { width: 10px; height: 10px; }
  ::-webkit-scrollbar-thumb { background: #334155; border-radius: 6px; }
  ::-webkit-scrollbar-track { background: transparent; }
</style>
</head>
<body class="bg-slate-950 text-slate-200 min-h-screen">

<header class="sticky top-0 z-20 border-b border-slate-800 bg-slate-950/90 backdrop-blur">
  <div class="px-4 py-3 flex flex-wrap items-center gap-x-6 gap-y-2">
    <div class="flex items-center gap-3">
      <div class="h-8 w-8 rounded-lg bg-sky-500/20 ring-1 ring-sky-500/40 flex items-center justify-center text-sky-300 font-bold">&#9677;</div>
      <div>
        <h1 class="text-base font-semibold leading-tight">Link Monitor</h1>
        <div id="sub" class="text-xs text-slate-500">connecting&hellip;</div>
      </div>
    </div>
    <div id="conn" class="ml-auto flex items-center gap-2 text-xs"></div>
  </div>
</header>

<main class="p-4 space-y-4">
  <section id="stats" class="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3"></section>

  <section class="flex flex-wrap items-center gap-2">
    <input id="q" type="search" placeholder="Search plant, location, office, IP&hellip;" class="w-64 rounded-md bg-slate-900 border border-slate-700 px-3 py-1.5 text-sm placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-sky-500/50">
    <select id="fState" class="rounded-md bg-slate-900 border border-slate-700 px-2 py-1.5 text-sm"><option value="">All states</option></select>
    <select id="fLink" class="rounded-md bg-slate-900 border border-slate-700 px-2 py-1.5 text-sm"><option value="">All links</option></select>
    <select id="fStatus" class="rounded-md bg-slate-900 border border-slate-700 px-2 py-1.5 text-sm">
      <option value="">Any status</option>
      <option value="down">Has DOWN</option>
      <option value="up">All UP</option>
      <option value="pending">Pending</option>
    </select>
    <select id="fSort" class="rounded-md bg-slate-900 border border-slate-700 px-2 py-1.5 text-sm">
      <option value="down">Sort: down first</option>
      <option value="csv">Sort: CSV order</option>
      <option value="loc">Sort: location</option>
    </select>
    <div id="count" class="ml-auto text-xs text-slate-500"></div>
  </section>

  <div class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px] items-start">
    <section class="rounded-xl border border-slate-800 bg-slate-900/40 overflow-auto" style="max-height: calc(100vh - 250px)">
      <table class="min-w-full text-sm">
        <thead id="thead" class="bg-slate-900 text-xs uppercase tracking-wide text-slate-400"></thead>
        <tbody id="tbody"></tbody>
      </table>
    </section>

    <aside class="rounded-xl border border-slate-800 bg-slate-900/40 flex flex-col xl:sticky xl:top-20" style="max-height: calc(100vh - 250px)">
      <div class="px-3 py-2 border-b border-slate-800 flex items-center gap-2">
        <h2 class="font-semibold text-sm">Change log</h2>
        <select id="logFilter" class="ml-auto rounded bg-slate-900 border border-slate-700 px-1.5 py-1 text-xs">
          <option value="">All</option><option value="down">DOWN only</option><option value="up">UP only</option>
        </select>
        <a href="/api/log.csv" class="text-xs rounded border border-slate-700 px-2 py-1 hover:bg-slate-800">CSV</a>
      </div>
      <div id="log" class="overflow-auto flex-1"></div>
    </aside>
  </div>
</main>

<script>
var sites = [], meta = {linkNames: []}, states = {}, events = [], info = {}, live = false;
var filt = {q: '', state: '', link: '', status: '', sort: 'down'};
function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c];
  });
}
function fmtDur(ms) {
  var s = Math.max(0, Math.floor(ms / 1000));
  var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
  s = s % 60;
  if (d) return d + 'd ' + h + 'h';
  if (h) return h + 'h ' + m + 'm';
  if (m) return m + 'm ' + s + 's';
  return s + 's';
}
function fmtTs(ms) {
  return new Date(ms).toLocaleString(undefined, {day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false});
}
function linkList(site) {
  var out = [];
  meta.linkNames.forEach(function (n) {
    var l = site.links[n];
    if (l) out.push({name: n, l: l, st: (states[l.id] || {}).s || 'unknown'});
  });
  return out;
}

/* ---------- stats ---------- */
function renderStats() {
  var up = 0, down = 0, pend = 0, bad = 0;
  sites.forEach(function (s) {
    var isBad = false;
    linkList(s).forEach(function (x) {
      if (x.st === 'up') up++; else if (x.st === 'down') { down++; isBad = true; } else pend++;
    });
    if (isBad) bad++;
  });
  function card(label, val, cls) {
    return '<div class="rounded-xl border border-slate-800 bg-slate-900/60 px-4 py-3"><div class="text-xs uppercase tracking-wide text-slate-500">' + label +
      '</div><div class="mt-1 text-2xl font-semibold tabular-nums ' + cls + '">' + val + '</div></div>';
  }
  $('stats').innerHTML =
    card('Sites', sites.length, 'text-slate-100') +
    card('Sites with issues', bad, bad ? 'text-rose-300' : 'text-emerald-300') +
    card('Links monitored', up + down + pend, 'text-slate-100') +
    card('Up', up, 'text-emerald-300') +
    card('Down', down, down ? 'text-rose-300' : 'text-slate-300') +
    card('Pending', pend, 'text-slate-400');
  document.title = (down ? '(' + down + ' down) ' : '') + 'Link Monitor';

  var sub = [];
  if (info.cycle != null) {
    sub.push('cycle #' + info.cycle + (info.running ? ' running' : ''));
    if (info.lastCycleEnd) sub.push('last done <span data-ago="' + info.lastCycleEnd + '"></span> ago (' + (info.lastCycleMs / 1000).toFixed(1) + 's)');
  }
  if (meta.interval) sub.push('every ' + meta.interval + 's');
  if (meta.fail) sub.push('DOWN after ' + meta.fail + ' misses');
  if (info.uniqueIps != null) sub.push(info.uniqueIps + ' unique IPs');
  $('sub').innerHTML = sub.join(' &middot; ');
  $('conn').innerHTML = live
    ? '<span class="h-2 w-2 rounded-full bg-emerald-400"></span><span class="text-emerald-300">LIVE</span>'
    : '<span class="h-2 w-2 rounded-full bg-rose-500 pulse-red"></span><span class="text-rose-300">Disconnected - retrying</span>';
}

/* ---------- table ---------- */
function cellHtml(l) {
  if (!l) return '<td class="px-3 py-2 text-slate-700">&mdash;</td>';
  var s = states[l.id] || {s: 'unknown'};
  var cls, label;
  if (s.s === 'up') { cls = 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30'; label = 'UP'; }
  else if (s.s === 'down') { cls = 'bg-rose-500/15 text-rose-300 ring-rose-500/40 pulse-red'; label = 'DOWN'; }
  else { cls = 'bg-slate-500/15 text-slate-400 ring-slate-500/30'; label = 'WAIT'; }
  var rtt = (s.s === 'up' && s.rtt != null) ? ' <span class="font-normal opacity-70">' + (s.rtt < 10 ? s.rtt.toFixed(1) : Math.round(s.rtt)) + ' ms</span>' : '';
  var loss = s.sent ? Math.round((s.sent - s.recv) * 100 / s.sent) : 0;
  var title = l.ip + (s.since ? ' | ' + s.s + ' since ' + fmtTs(s.since) : '') + (s.sent ? ' | loss ' + loss + '% (' + s.recv + '/' + s.sent + ')' : '');
  var csv = (l.csvStatus || '').toLowerCase();
  var mism = (s.s !== 'unknown' && (csv === 'up' || csv === 'down') && csv !== s.s)
    ? ' <span class="ml-1 rounded bg-amber-500/15 text-amber-300 px-1 text-[10px]" title="Status in the CSV differs from live status">CSV: ' + esc(l.csvStatus) + '</span>' : '';
  var since = s.since ? '<div class="text-[11px] text-slate-500 tabular-nums">for <span data-since="' + s.since + '">' + fmtDur(Date.now() - s.since) + '</span></div>' : '';
  return '<td class="px-3 py-2 align-top" title="' + esc(title) + '">' +
    '<span class="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-semibold ring-1 ' + cls + '">' + label + rtt + '</span>' + mism +
    '<div class="font-mono text-[11px] text-slate-400 mt-0.5">' + esc(l.ip) + (l.bw && l.bw !== 'NA' ? ' <span class="text-slate-600">' + esc(l.bw) + ' Mbps</span>' : '') + '</div>' +
    since + '</td>';
}

function visibleSites() {
  var q = filt.q.toLowerCase(), out = [];
  sites.forEach(function (s) {
    if (filt.state && s.state !== filt.state) return;
    var all = linkList(s);
    var sel = filt.link ? all.filter(function (x) { return x.name === filt.link; }) : all;
    if (filt.link && !sel.length) return;
    if (q) {
      var hay = [s.plant, s.location, s.office, s.state, s.sno].concat(all.map(function (x) { return x.l.ip; })).join(' ').toLowerCase();
      if (hay.indexOf(q) < 0) return;
    }
    var nd = sel.filter(function (x) { return x.st === 'down'; }).length;
    var nu = sel.filter(function (x) { return x.st === 'up'; }).length;
    var np = sel.length - nd - nu;
    if (filt.status === 'down' && !nd) return;
    if (filt.status === 'up' && !(sel.length && nu === sel.length)) return;
    if (filt.status === 'pending' && !np) return;
    out.push({s: s, nd: all.filter(function (x) { return x.st === 'down'; }).length});
  });
  if (filt.sort === 'down') out.sort(function (a, b) { return ((b.nd > 0) - (a.nd > 0)) || (a.s.i - b.s.i); });
  else if (filt.sort === 'loc') out.sort(function (a, b) { return a.s.location.localeCompare(b.s.location); });
  else out.sort(function (a, b) { return a.s.i - b.s.i; });
  return out;
}

function renderTable() {
  var th = '<tr><th class="px-3 py-2 text-left">#</th><th class="px-3 py-2 text-left">Plant</th><th class="px-3 py-2 text-left">Location</th>';
  meta.linkNames.forEach(function (n) { th += '<th class="px-3 py-2 text-left">' + esc(n) + '</th>'; });
  $('thead').innerHTML = th + '</tr>';
  var vis = visibleSites(), h = '';
  vis.forEach(function (v) {
    var s = v.s;
    h += '<tr class="border-t border-slate-800 hover:bg-slate-800/40 ' + (v.nd ? 'bg-rose-950/20' : '') + '">' +
      '<td class="px-3 py-2 text-slate-500 align-top">' + esc(s.sno) + '</td>' +
      '<td class="px-3 py-2 font-mono text-slate-400 align-top">' + esc(s.plant) + '</td>' +
      '<td class="px-3 py-2 align-top"><div class="font-medium text-slate-100">' + esc(s.location) + '</div>' +
      '<div class="text-[11px] text-slate-500">' + esc(s.office) + (s.office && s.state ? ' &middot; ' : '') + esc(s.state) + '</div></td>';
    meta.linkNames.forEach(function (n) { h += cellHtml(s.links[n]); });
    h += '</tr>';
  });
  if (!vis.length) h = '<tr><td colspan="' + (3 + meta.linkNames.length) + '" class="px-3 py-10 text-center text-slate-500">No sites match the current filters.</td></tr>';
  $('tbody').innerHTML = h;
  $('count').textContent = 'Showing ' + vis.length + ' of ' + sites.length + ' sites';
}

/* ---------- log ---------- */
function renderLog() {
  var f = $('logFilter').value, h = '', n = 0;
  for (var i = events.length - 1; i >= 0 && n < 300; i--) {
    var e = events[i];
    if (f && e.to !== f) continue;
    n++;
    var up = e.to === 'up';
    var note = '';
    if (e.note) note = ' &middot; ' + esc(e.note);
    else if (up && e.prevMs != null) note = ' &middot; was down ' + fmtDur(e.prevMs);
    else if (!up && e.prevMs != null) note = ' &middot; was up ' + fmtDur(e.prevMs);
    h += '<div class="px-3 py-2 border-b border-slate-800/70">' +
      '<div class="flex items-center justify-between gap-2">' +
      '<span class="inline-flex rounded px-1.5 py-0.5 text-[11px] font-semibold ' + (up ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-300') + '">' + (up ? 'UP' : 'DOWN') + '</span>' +
      '<span class="text-[11px] text-slate-500 tabular-nums">' + fmtTs(e.ms) + '</span></div>' +
      '<div class="mt-1 text-sm text-slate-200">' + esc(e.location) + ' <span class="text-slate-500">&middot; ' + esc(e.link) + '</span></div>' +
      '<div class="text-xs text-slate-500"><span class="font-mono">' + esc(e.ip) + '</span>' + note + '</div></div>';
  }
  if (!n) h = '<div class="px-3 py-10 text-center text-sm text-slate-500">No status changes yet.</div>';
  $('log').innerHTML = h;
}

/* ---------- live relative times ---------- */
function tickRel() {
  var now = Date.now();
  document.querySelectorAll('[data-since]').forEach(function (el) {
    el.textContent = fmtDur(now - Number(el.getAttribute('data-since')));
  });
  document.querySelectorAll('[data-ago]').forEach(function (el) {
    el.textContent = fmtDur(now - Number(el.getAttribute('data-ago')));
  });
}
setInterval(tickRel, 1000);

/* ---------- rendering plumbing ---------- */
var scheduled = false;
function schedule() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(function () {
    scheduled = false;
    renderStats(); renderTable(); renderLog(); tickRel();
  });
}

function fillSelects() {
  var st = {};
  sites.forEach(function (s) { if (s.state) st[s.state] = 1; });
  var keep = $('fState').value;
  $('fState').innerHTML = '<option value="">All states</option>' + Object.keys(st).sort().map(function (x) { return '<option>' + esc(x) + '</option>'; }).join('');
  $('fState').value = keep;
  var kl = $('fLink').value;
  $('fLink').innerHTML = '<option value="">All links</option>' + meta.linkNames.map(function (x) { return '<option>' + esc(x) + '</option>'; }).join('');
  $('fLink').value = kl;
}

$('q').addEventListener('input', function (e) { filt.q = e.target.value; schedule(); });
$('fState').addEventListener('change', function (e) { filt.state = e.target.value; schedule(); });
$('fLink').addEventListener('change', function (e) { filt.link = e.target.value; schedule(); });
$('fStatus').addEventListener('change', function (e) { filt.status = e.target.value; schedule(); });
$('fSort').addEventListener('change', function (e) { filt.sort = e.target.value; schedule(); });
$('logFilter').addEventListener('change', schedule);

/* ---------- live stream ---------- */
var es = new EventSource('/api/stream');
es.onopen = function () { live = true; schedule(); };
es.onerror = function () { live = false; schedule(); };
es.addEventListener('snapshot', function (m) {
  var d = JSON.parse(m.data);
  sites = d.sites; meta = d.meta; states = d.states; events = d.events; info = d.info; live = true;
  fillSelects(); schedule();
});
es.addEventListener('patch', function (m) {
  var d = JSON.parse(m.data);
  for (var id in d.states) states[id] = d.states[id];
  if (d.events && d.events.length) {
    events = events.concat(d.events);
    if (events.length > 2000) events = events.slice(-2000);
  }
  info = d.info; schedule();
});
</script>
</body>
</html>`;

// ───────────────────────────── Main ─────────────────────────────
async function main() {
  await loadLog();
  try {
    await loadCsv();
  } catch (e) {
    console.error(`Failed to load ${opts.csv}: ${(e as Error).message}`);
    Deno.exit(1);
  }
  if (!targets.size) {
    console.error("No valid IPv4 addresses found in the CSV.");
    Deno.exit(1);
  }

  const probe = await ping("127.0.0.1", opts.timeout);
  if (probe.error) {
    console.error(`Cannot run the system "ping" command: ${probe.error}`);
    console.error("Make sure ping is installed and Deno was started with --allow-run=ping");
    Deno.exit(1);
  }
  if (!probe.ok) console.warn("Warning: ping to 127.0.0.1 failed - check ping permissions in this environment.");

  console.log(
    `Loaded ${sites.length} sites, ${targets.size} targets (${ipMap.size} unique IPs) from ${opts.csv}`,
  );
  console.log(`Status changes are logged to ${opts.log}`);

  Deno.serve(
    {
      hostname: opts.host,
      port: opts.port,
      onListen: ({ hostname, port }) =>
        console.log(`Dashboard: http://${hostname === "0.0.0.0" ? "localhost" : hostname}:${port}\n`),
    },
    handler,
  );

  setInterval(flush, 1000);
  setInterval(() => broadcastRaw(enc.encode(": keep-alive\n\n")), 15000);
  await monitorLoop();
}

await main();
