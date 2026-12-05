// Browser bench for the Insight indexer. Runs the bundled indexing Web Worker (dist/worker/worker.js) in headless Chrome.
// Insight's own repository is served through the page's same-origin archive route (GET /api/private/archive) from a
// tarball of origin/master, so it runs with no network through the real unpack path. Two public GitHub repositories go
// through the real public path (GitHub API and raw.githubusercontent.com) unless --offline is given. The same Insight
// tree is also indexed on Node with exportProject, for comparison.
//
// Usage, from apps/browser-indexer after pnpm build:
//   node bench/run.mjs [--out <file.json>] [--runs <n>] [--offline] [--scratch <dir>] [--chrome <path>]
// Scratch files (the archive, the extracted tree, the Chrome profile) go under --scratch, default $CLAUDE_JOB_DIR/tmp.
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { cpus, release, tmpdir, totalmem } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { exportProject } from "@insight/export";
import puppeteer from "puppeteer-core";

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const offline = args.includes("--offline");
const outPath = opt("--out", null);
const runs = Number(opt("--runs", "3"));
const chromePath = opt("--chrome", "/usr/bin/google-chrome");
const scratch = resolve(opt("--scratch", process.env.CLAUDE_JOB_DIR ? join(process.env.CLAUDE_JOB_DIR, "tmp") : join(tmpdir(), "browser-indexer-bench")));

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const repoRoot = resolve(pkgRoot, "../..");
const workerDir = join(pkgRoot, "dist", "worker");
const LIMIT_SECONDS = 60;
const LIMIT_MIB = 2048;
const PUBLIC_CASES = [
  { owner: "sindresorhus", repo: "p-limit", label: "p-limit (small, public)" },
  { owner: "pmndrs", repo: "zustand", label: "zustand (medium, public)" },
];

const round = (x) => (typeof x === "number" && Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const readText = (p) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};
const git = (a) => execFileSync("git", ["-C", repoRoot, ...a], { encoding: "utf8" });

function parseRemote(url) {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (!m) throw new Error(`cannot read owner/repo from origin: ${url.trim()}`);
  return { owner: m[1], repo: m[2] };
}

// Seconds spent in each phase: a phase lasts from its first event until the next phase's first event (or the end).
function phaseSeconds(events, endMs) {
  const out = {};
  let cur = null;
  let start = 0;
  for (const e of events) {
    if (e.phase === cur) continue;
    if (cur !== null) out[cur] = (out[cur] ?? 0) + (e.t - start) / 1000;
    cur = e.phase;
    start = e.t;
  }
  if (cur !== null) out[cur] = (out[cur] ?? 0) + (endMs - start) / 1000;
  for (const k of Object.keys(out)) out[k] = round(out[k]);
  return out;
}

// ---- Node comparison: exportProject over the same tree (stripped tarball), timed in this process ----
async function runNode(tarball, sha, name, url) {
  const tree = join(scratch, "node-tree");
  const home = join(scratch, "node-home");
  for (const d of [tree, home]) {
    rmSync(d, { recursive: true, force: true });
    mkdirSync(d, { recursive: true });
  }
  execFileSync("tar", ["-xzf", tarball, "-C", tree, "--strip-components=1"]);
  const treeFiles = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\n")
    .filter((l) => l && !l.endsWith("/")).length;
  const events = [];
  const t0 = performance.now();
  const result = await exportProject({
    root: tree,
    name,
    commit: sha,
    url,
    home,
    onPhase: (p) => events.push({ t: performance.now() - t0, phase: p.phase }),
  });
  const endMs = performance.now() - t0;
  const fileNames = [...result.files.keys()].sort();
  let exportBytes = 0;
  for (const n of fileNames) exportBytes += Buffer.byteLength(result.files.get(n), "utf8");
  return {
    seconds: round(endMs / 1000),
    phases: phaseSeconds(events, endMs),
    meta: result.meta,
    fileNames,
    exportMiB: round(exportBytes / 1048576),
    treeFiles,
    processPeakRssMiB: round(process.resourceUsage().maxRSS / 1024),
  };
}

// ---- Static server: the page, the wrapper worker, dist/worker, and the same-origin archive route ----
const TYPES = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
};
const PAGE_HTML = `<!doctype html>
<meta charset="utf-8">
<title>insight browser-index bench</title>
<script>
// Starts one index run on a NEW worker and resolves with its outcome. Progress is timed from the worker's creation.
window.runIndex = (req) => new Promise((resolve) => {
  const t0 = performance.now();
  const progress = [];
  const worker = new Worker("/bench-worker.js", { type: "module" });
  const finish = (outcome) => { worker.terminate(); resolve({ ...outcome, progress, elapsedMs: performance.now() - t0 }); };
  worker.onmessage = (event) => {
    const m = event.data;
    if (m.type === "progress") { progress.push({ t: performance.now() - t0, phase: m.phase, done: m.done ?? null, total: m.total ?? null }); return; }
    if (m.type !== "done") return finish({ ok: false, error: { code: m.code, message: m.message, retryAfter: m.retryAfter ?? null } });
    const enc = new TextEncoder();
    const names = Object.keys(m.files).sort();
    let chars = 0;
    let bytes = 0;
    for (const name of names) { chars += m.files[name].length; bytes += enc.encode(m.files[name]).length; }
    finish({ ok: true, done: { owner: m.owner, repo: m.repo, sha: m.sha, private: m.private, meta: m.meta, fileNames: names, exportChars: chars, exportBytes: bytes } });
  };
  worker.onerror = (event) => finish({ ok: false, error: { code: "worker_error", message: event.message, filename: event.filename, lineno: event.lineno } });
  worker.onmessageerror = () => finish({ ok: false, error: { code: "message_error", message: "the worker sent a message that could not be read" } });
  worker.postMessage(req);
});
</script>
`;
const WRAPPER_JS = 'import { installIndexWorker } from "/worker/worker.js";\ninstallIndexWorker(self);\n';

function startServer(tarBytes, sha) {
  const counters = { archive: [] };
  const send = (res, status, type, body) => {
    res.writeHead(status, { "content-type": type });
    res.end(body);
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/") return send(res, 200, "text/html; charset=utf-8", PAGE_HTML);
    if (url.pathname === "/bench-worker.js") return send(res, 200, TYPES[".js"], WRAPPER_JS);
    if (url.pathname === "/api/private/archive") {
      const q = Object.fromEntries(url.searchParams);
      counters.archive.push(q);
      if (q.sha !== sha) return send(res, 404, "application/json", JSON.stringify({ error: { code: "not_found", message: "no such archive" } }));
      res.writeHead(200, { "content-type": "application/gzip", "content-length": tarBytes.length });
      return res.end(tarBytes);
    }
    if (url.pathname.startsWith("/worker/")) {
      const file = resolve(workerDir, "." + url.pathname.slice("/worker".length));
      if (file.startsWith(workerDir + sep) && existsSync(file) && statSync(file).isFile()) {
        res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "content-length": statSync(file).size });
        return createReadStream(file).pipe(res);
      }
    }
    if (url.pathname === "/favicon.ico") {
      res.writeHead(204);
      return res.end();
    }
    process.stderr.write(`[404] ${req.url}\n`);
    return send(res, 404, "text/plain", "not found");
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ server, port: server.address().port, counters })));
}

// ---- Process sampling: VmRSS of the Chrome process tree under the launched browser, every 200 ms ----
function startSampler(rootPid) {
  let peakRendererKb = 0;
  let peakAllKb = 0;
  let maxRendererProcesses = 0;
  let samples = 0;
  const take = () => {
    const children = new Map();
    for (const pid of readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      const stat = readText(`/proc/${pid}/stat`);
      if (stat === null) continue;
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(Number(pid));
    }
    const tree = [rootPid];
    for (let i = 0; i < tree.length; i++) for (const c of children.get(tree[i]) ?? []) tree.push(c);
    let renderer = 0;
    let all = 0;
    let rendererCount = 0;
    for (const pid of tree) {
      const m = /^VmRSS:\s+(\d+) kB/m.exec(readText(`/proc/${pid}/status`) ?? "");
      if (!m) continue;
      const kb = Number(m[1]);
      all += kb;
      if ((readText(`/proc/${pid}/cmdline`) ?? "").includes("--type=renderer")) {
        rendererCount++;
        renderer = Math.max(renderer, kb);
      }
    }
    samples++;
    peakRendererKb = Math.max(peakRendererKb, renderer);
    peakAllKb = Math.max(peakAllKb, all);
    maxRendererProcesses = Math.max(maxRendererProcesses, rendererCount);
  };
  take();
  const timer = setInterval(take, 200);
  return {
    stop() {
      clearInterval(timer);
      take();
      return {
        peakRendererMiB: round(peakRendererKb / 1024),
        peakAllChromeMiB: round(peakAllKb / 1024),
        maxRendererProcesses,
        samples,
      };
    },
  };
}

async function runIndexOnce(browser, base, req) {
  const page = await browser.newPage();
  const logs = [];
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") logs.push(`${m.type()}: ${m.text()}`);
  });
  page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`));
  let outcome;
  let mem = null;
  try {
    await page.goto(base, { waitUntil: "load" });
    const sampler = startSampler(browser.process()?.pid ?? process.pid);
    try {
      outcome = await page.evaluate((r) => window.runIndex(r), req);
    } catch (err) {
      outcome = { ok: false, error: { code: "harness", message: String(err?.message ?? err) } };
    }
    mem = sampler.stop();
  } finally {
    await page.close().catch(() => undefined);
  }
  return { ...outcome, mem, logs: logs.slice(0, 30) };
}

function digest(r) {
  const events = (r.progress ?? []).map((p) => ({ t: p.t, phase: p.phase }));
  const unpacked = (r.progress ?? []).filter((p) => p.phase === "unpack").reduce((m, p) => Math.max(m, p.done ?? 0), 0);
  return {
    ok: r.ok,
    error: r.error ?? null,
    totalS: round((r.elapsedMs ?? 0) / 1000),
    bootS: round(events.length ? events[0].t / 1000 : null),
    phasesS: phaseSeconds(events, r.elapsedMs ?? 0),
    unpackedFiles: unpacked || null,
    peakRendererMiB: r.mem?.peakRendererMiB ?? null,
    peakAllChromeMiB: r.mem?.peakAllChromeMiB ?? null,
    maxRendererProcesses: r.mem?.maxRendererProcesses ?? null,
    meta: r.done?.meta ?? null,
    exportFiles: r.done?.fileNames.length ?? null,
    exportMiB: r.done ? round(r.done.exportBytes / 1048576) : null,
    fileNames: r.done?.fileNames ?? null,
    logs: r.logs ?? [],
  };
}

function caseSummary(name, rawRuns) {
  const runsDigest = rawRuns.map(digest);
  const okRuns = runsDigest.filter((d) => d.ok);
  const totals = runsDigest.map((d) => d.totalS ?? 0);
  const byTotal = [...runsDigest].sort((a, b) => (a.totalS ?? 0) - (b.totalS ?? 0));
  const medianRun = byTotal[Math.floor(byTotal.length / 2)];
  const ref = okRuns[0] ?? null;
  return {
    name,
    runs: runsDigest.length,
    ok: okRuns.length === runsDigest.length,
    error: runsDigest.find((d) => !d.ok)?.error ?? null,
    totalS: { median: round(median(totals)), max: round(Math.max(...totals)), all: totals },
    bootS: { median: round(median(runsDigest.map((d) => d.bootS ?? 0))) },
    peakRendererMiB: { max: Math.max(...runsDigest.map((d) => d.peakRendererMiB ?? 0)), all: runsDigest.map((d) => d.peakRendererMiB) },
    peakAllChromeMiB: { max: Math.max(...runsDigest.map((d) => d.peakAllChromeMiB ?? 0)), all: runsDigest.map((d) => d.peakAllChromeMiB) },
    maxRendererProcesses: Math.max(...runsDigest.map((d) => d.maxRendererProcesses ?? 0)),
    meta: ref?.meta ?? null,
    exportFiles: ref?.exportFiles ?? null,
    exportMiB: ref?.exportMiB ?? null,
    unpackedFiles: ref?.unpackedFiles ?? null,
    phasesS_medianRun: medianRun?.phasesS ?? null,
    fileNames: ref?.fileNames ?? [],
    logs: runsDigest.flatMap((d) => d.logs).slice(0, 30),
  };
}

const fmt = (x, d = 1) => (x === null || x === undefined ? "-" : Number(x).toFixed(d));
const pad = (s, n) => String(s).padEnd(n);

async function main() {
  mkdirSync(scratch, { recursive: true });
  if (!existsSync(join(workerDir, "worker.js"))) throw new Error(`${join(workerDir, "worker.js")} is missing: run pnpm build first`);
  const sha = git(["rev-parse", "origin/master"]).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`origin/master is not a commit: ${sha}`);
  const insightRepo = parseRemote(git(["remote", "get-url", "origin"]));
  const insightUrl = `https://github.com/${insightRepo.owner}/${insightRepo.repo}`;
  const tarball = join(scratch, `repo-${sha}.tar.gz`);
  execFileSync("git", ["-C", repoRoot, "archive", "--format=tar.gz", `--prefix=repo-${sha}/`, "-o", tarball, sha]);

  // Node first, so the process's peak RSS reflects only this export and not the Chrome run.
  process.stderr.write("[node] exportProject over the Insight tree\n");
  const node = await runNode(tarball, sha, insightRepo.repo, insightUrl);

  const { server, port, counters } = await startServer(readFileSync(tarball), sha);
  const base = `http://127.0.0.1:${port}/`;
  const profileDir = join(scratch, "chrome-profile");
  rmSync(profileDir, { recursive: true, force: true });
  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    userDataDir: profileDir,
    protocolTimeout: 60 * 60 * 1000,
    args: ["--no-first-run", "--no-default-browser-check", "--disable-dev-shm-usage"],
  });
  const machine = {
    cpu: cpus()[0]?.model ?? "unknown",
    logicalCores: cpus().length,
    ramGiB: round(totalmem() / 2 ** 30),
    kernel: release(),
    node: process.version,
    chromeBinary: chromePath,
    chrome: null,
    date: new Date().toISOString(),
  };
  let insightCase;
  const publicCases = [];
  try {
    machine.chrome = await browser.version();
    const insightRuns = [];
    for (let i = 1; i <= runs; i++) {
      process.stderr.write(`[insight] run ${i}/${runs}\n`);
      insightRuns.push(
        await runIndexOnce(browser, base, { type: "index", id: `insight-${i}`, owner: insightRepo.owner, repo: insightRepo.repo, private: true, sha, name: insightRepo.repo, url: insightUrl }),
      );
    }
    insightCase = caseSummary("insight (own repo, local archive)", insightRuns);
    if (!offline) {
      for (const c of PUBLIC_CASES) {
        process.stderr.write(`[public] ${c.owner}/${c.repo}\n`);
        const r = await runIndexOnce(browser, base, { type: "index", id: `${c.repo}-1`, owner: c.owner, repo: c.repo, private: false, name: c.repo, url: `https://github.com/${c.owner}/${c.repo}` });
        publicCases.push({ label: c.label, ...caseSummary(c.label, [r]) });
      }
    }
  } finally {
    await browser.close().catch(() => undefined);
    server.close();
    rmSync(profileDir, { recursive: true, force: true });
  }

  // Comparison of the browser and Node exports of the Insight tree.
  const ref = insightCase.fileNames;
  const browserNames = new Set(ref);
  const nodeNames = new Set(node.fileNames);
  const comparison = {
    browserMeta: insightCase.meta,
    nodeMeta: node.meta,
    nodesDiff: insightCase.meta && node.meta ? insightCase.meta.nodes - node.meta.nodes : null,
    edgesDiff: insightCase.meta && node.meta ? insightCase.meta.edges - node.meta.edges : null,
    filesDiff: insightCase.meta && node.meta ? insightCase.meta.files - node.meta.files : null,
    exportFilesOnlyInBrowser: ref.filter((n) => !nodeNames.has(n)),
    exportFilesOnlyInNode: node.fileNames.filter((n) => !browserNames.has(n)),
    sourceFilesBrowserUnpacked: insightCase.unpackedFiles,
    sourceFilesTree: node.treeFiles,
    note: "Browser build omits the C++ and SystemVerilog frontends (NOT_YET_IN_BROWSER in build.mjs); Node runs them.",
  };

  const checks = {
    insightIndexedNonEmpty: insightCase.ok && !!insightCase.meta && insightCase.meta.nodes > 0 && insightCase.meta.edges > 0,
    medianUnder60s: insightCase.totalS.median !== null && insightCase.totalS.median < LIMIT_SECONDS,
    peakRendererUnder2GiB: insightCase.peakRendererMiB.max < LIMIT_MIB,
    publicIndexed: offline ? "skipped (--offline)" : publicCases.every((p) => p.ok),
  };
  const report = { generatedAt: new Date().toISOString(), machine, archiveRequests: counters.archive.length, sha, insight: insightCase, publicCases, node, comparison, checks, limits: { seconds: LIMIT_SECONDS, peakRendererMiB: LIMIT_MIB } };

  // Print the table.
  const rows = [insightCase, ...publicCases];
  console.log(`\nmachine: ${machine.cpu}, ${machine.logicalCores} logical cores, ${machine.ramGiB} GiB RAM, kernel ${machine.kernel}, ${machine.chrome}`);
  console.log(`node ${machine.node}; scratch ${scratch}\n`);
  const w = [34, 5, 16, 8, 18, 18, 8, 8, 8, 11, 6];
  console.log(["case", "runs", "total s med/max", "boot s", "renderer MiB max", "all Chrome MiB max", "files", "nodes", "edges", "export MiB", "ok"].map((h, i) => pad(h, w[i])).join(" "));
  for (const c of rows) {
    const cells = [
      c.name,
      c.runs,
      `${fmt(c.totalS.median)} / ${fmt(c.totalS.max)}`,
      fmt(c.bootS.median),
      fmt(c.peakRendererMiB.max, 0),
      fmt(c.peakAllChromeMiB.max, 0),
      c.exportFiles ?? "-",
      c.meta?.nodes ?? "-",
      c.meta?.edges ?? "-",
      fmt(c.exportMiB, 2),
      c.ok ? "yes" : "NO",
    ];
    console.log(cells.map((v, i) => pad(v, w[i])).join(" "));
    if (c.error) console.log(`  error: ${c.error.code}: ${c.error.message}`);
    if (c.phasesS_medianRun) console.log(`  phases (median run, s): ${Object.entries(c.phasesS_medianRun).map(([k, v]) => `${k} ${fmt(v, 2)}`).join(", ")}`);
    if (c.logs.length) console.log(`  console: ${c.logs.slice(0, 5).join(" | ")}`);
  }
  console.log(`node exportProject (own repo): ${fmt(node.seconds, 2)} s; export ${node.meta?.nodes} nodes, ${node.meta?.edges} edges, ${node.meta?.files} files, ${fmt(node.exportMiB, 2)} MiB; process peak RSS ${fmt(node.processPeakRssMiB, 0)} MiB`);
  console.log(`  node phases (s): ${Object.entries(node.phases).map(([k, v]) => `${k} ${fmt(v, 2)}`).join(", ")}`);
  console.log(`browser vs node: nodes ${comparison.nodesDiff}, edges ${comparison.edgesDiff}, files ${comparison.filesDiff}; source files unpacked in browser ${comparison.sourceFilesBrowserUnpacked} vs tree ${comparison.sourceFilesTree}`);
  console.log(`export files only in browser: ${comparison.exportFilesOnlyInBrowser.length} (${comparison.exportFilesOnlyInBrowser.slice(0, 8).join(", ")})`);
  console.log(`export files only in node: ${comparison.exportFilesOnlyInNode.length} (${comparison.exportFilesOnlyInNode.slice(0, 8).join(", ")})`);
  console.log(`\nchecks: ${JSON.stringify(checks)}`);
  console.log(`archive requests served: ${counters.archive.length}`);

  if (outPath) {
    mkdirSync(dirname(resolve(outPath)), { recursive: true });
    writeFileSync(resolve(outPath), JSON.stringify(report, null, 2) + "\n");
    console.log(`wrote ${resolve(outPath)}`);
  }
  const failed = !insightCase.ok || publicCases.some((p) => !p.ok);
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
