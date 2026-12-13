import { isRefName, isRepoName } from "./hostedRepo";

// The built-in tab ids live in a dependency-free module (see builtinTabs.ts); re-exported here for the router's callers.
import { BUILTIN_TABS } from "./builtinTabs.ts";

export { BUILTIN_TABS };

export type Route =
  | { name: "projects" }
  | {
      name: "workspace";
      id: string;
      /** The tab: flow, symbols, system, pipeline, packages or types. Any other id is an old view and redirects (see redirectFor). */
      tab: string;
      /** What the tabs show: "" for the whole project, otherwise a folder or file path. */
      scope: string;
      line?: number;
      /** The function open in the flow tab (its IR id). */
      fn?: string;
      /** The function whose caller chain the Caller chain section shows; kept while the reader walks up the chain. Written as `trace=`. */
      trace?: string;
      /** The flow tab with the findings layer on, drawing only the findings of this kind (`kind=`). */
      kind?: string;
      /** The Symbols tab's chain of exported functions, one id per `chain=` value. */
      chain?: string[];
      base?: string;
      head?: string;
    }
  /** A hosted repository: its latest index (no sha), or the index at one commit. Only the hosted build opens it. */
  | { name: "hosted"; owner: string; repo: string; sha?: string; ref?: string }
  | { name: "unknown" };

export interface ViewOptions {
  scope?: string;
  line?: number;
  fn?: string;
  /** The function whose caller chain the Caller chain section shows; kept while the reader walks up the chain. Written as `trace=`. */
  trace?: string;
  /** The findings layer of the flow tab, for one kind of finding. Written as `kind=`. */
  kind?: string;
  /** The Symbols tab's chain of exported functions, one id per `chain=` value (repeated, so an id may hold a comma). */
  chain?: string[];
  base?: string;
  head?: string;
}

/**
 * Parses a hash route. The canonical form is
 * #/projects/<id>/view/<tab>?scope=<folder or file>&line=<n>&fn=<function>.
 * A project with no view opens Flow. Older links still parse (.../lenses/<lens>, .../compare, .../review,
 * .../files/<path>?line=<n>) and then redirect (see redirectFor). A `mode` or `full` parameter is ignored.
 */
export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#/, "");
  const at = raw.indexOf("?");
  const path = at === -1 ? raw : raw.slice(0, at);
  const query = new URLSearchParams(at === -1 ? "" : raw.slice(at + 1));
  const parts = path.split("/").filter((p) => p.length > 0).map((p) => decodeURIComponent(p));
  if (parts.length === 0 || (parts[0] === "projects" && parts.length === 1)) return { name: "projects" };
  if (parts[0] === "gh") return parseHostedRoute(parts);
  if (parts[0] !== "projects") return { name: "unknown" };
  const id = parts[1] as string;
  const lineOf = () => {
    const n = Number(query.get("line"));
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const opt = <K extends string>(key: K, value: string | null | undefined) => (value ? ({ [key]: value } as Record<K, string>) : {});

  if (parts.length === 2) return { name: "workspace", id, tab: "flow", scope: "" };
  if (parts[2] === "view" && parts.length <= 4) {
    const line = lineOf();
    return {
      name: "workspace",
      id,
      tab: parts[3] ?? "flow",
      scope: query.get("scope") ?? "",
      ...(line ? { line } : {}),
      ...opt("fn", query.get("fn")),
      ...opt("trace", query.get("trace")),
      ...opt("kind", query.get("kind")),
      ...(query.getAll("chain").some((c) => c.length > 0) ? { chain: query.getAll("chain").filter((c) => c.length > 0) } : {}),
      ...opt("base", query.get("base")),
      ...opt("head", query.get("head")),
    };
  }
  if (parts[2] === "lenses" && parts.length === 4) return { name: "workspace", id, tab: parts[3] as string, scope: "" };
  if (parts[2] === "compare" && parts.length === 3) {
    return { name: "workspace", id, tab: "compare", scope: "", ...opt("base", query.get("base")), ...opt("head", query.get("head")) };
  }
  if (parts[2] === "review" && parts.length === 3) return { name: "workspace", id, tab: "review", scope: "" };
  if (parts[2] === "files") {
    const file = parts.slice(3).join("/");
    const line = lineOf();
    return { name: "workspace", id, tab: "source", scope: file, ...(file && line ? { line } : {}) };
  }
  return { name: "unknown" };
}

/**
 * #/gh/<owner>/<repo>, #/gh/<owner>/<repo>@<sha> (40 hex) or #/gh/<owner>/<repo>@<ref>: the latest index of a branch or tag.
 * A ref with a slash is written `@build%2Fx`; a raw slash (`@build/x`) is read as part of the ref too, since nothing else
 * follows the repository in this route. Names are read in lowercase, as the storage holds them; a ref keeps its case.
 */
function parseHostedRoute(parts: string[]): Route {
  if (parts.length < 3) return { name: "unknown" };
  const owner = (parts[1] ?? "").toLowerCase();
  const last = parts.slice(2).join("/");
  const at = last.indexOf("@");
  if (at === -1 && parts.length !== 3) return { name: "unknown" };
  const repo = (at === -1 ? last : last.slice(0, at)).toLowerCase();
  if (!isRepoName(owner, repo)) return { name: "unknown" };
  if (at === -1) return { name: "hosted", owner, repo };
  const tail = last.slice(at + 1);
  if (/^[0-9a-f]{40}$/i.test(tail)) return { name: "hosted", owner, repo, sha: tail.toLowerCase() };
  if (tail === "" || !isRefName(tail)) return { name: "unknown" };
  return { name: "hosted", owner, repo, ref: tail };
}

const enc = encodeURIComponent;

/** A link to one view of a project. The scope, line and function ride in the query. */
export function hrefView(id: string, tab: string, opts: ViewOptions = {}): string {
  const params = new URLSearchParams();
  if (opts.scope) params.set("scope", opts.scope);
  if (opts.line) params.set("line", String(opts.line));
  if (opts.fn) params.set("fn", opts.fn);
  if (opts.trace) params.set("trace", opts.trace);
  if (opts.kind) params.set("kind", opts.kind);
  for (const c of opts.chain ?? []) params.append("chain", c);
  if (opts.base) params.set("base", opts.base);
  if (opts.head) params.set("head", opts.head);
  const qs = params.toString();
  return `#/projects/${enc(id)}/view/${enc(tab)}${qs ? `?${qs}` : ""}`;
}

/**
 * Where a route must be sent instead of shown, or undefined when it is shown as it is. The tab bar has six tabs (Flow,
 * Symbols, System, Pipeline, Packages, Types). Any other tab is an old view: Arch went to Packages, which is its package view, and every
 * other retired view (Overview, Compare, Triage, Source, Findings and each lens) goes to Flow. The scope, line, function, trace and
 * findings kind ride along, so a link to a file's line still opens that file in the code pane. The base and head of a compare
 * link, and the `full` parameter, are dropped: Flow ignores them.
 */
export function redirectFor(route: Route): string | undefined {
  if (route.name !== "workspace") return undefined;
  if ((BUILTIN_TABS as readonly string[]).includes(route.tab)) return undefined;
  const tab = route.tab === "arch" ? "packages" : "flow";
  return hrefView(route.id, tab, {
    scope: route.scope,
    ...(route.line ? { line: route.line } : {}),
    ...(route.fn ? { fn: route.fn } : {}),
    ...(route.trace ? { trace: route.trace } : {}),
    ...(route.kind ? { kind: route.kind } : {}),
  });
}

export const hrefProject = (id: string) => `#/projects/${enc(id)}`;

/**
 * A link to a file, optionally at a line (1-based). It opens the file in the code pane on the given tab, which is the flow
 * tab unless a page (such as Packages) passes its own, so the link keeps that tab. The file is the scope, as it was for the old
 * Source tab, and the line opens the code pane there.
 */
export const hrefFile = (id: string, path?: string, line?: number, tab = "flow") =>
  hrefView(id, tab, { ...(path ? { scope: path } : {}), ...(path && line ? { line } : {}) });

/** A link to the flow chart of a file, optionally opened on one function. */
export const hrefFlow = (id: string, path: string, fn?: string) => hrefView(id, "flow", { scope: path, ...(fn ? { fn } : {}) });

/** True when `path` is `scope` itself or lies under it. The empty scope holds everything. */
export const inScope = (path: string, scope: string) => scope === "" || path === scope || path.startsWith(`${scope}/`);
