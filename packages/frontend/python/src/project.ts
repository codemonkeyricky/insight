import type { Def, FileFacts, Ref } from "@insight/query";
import { c3 } from "./mro.js";

export type Binding = { kind: "def"; id: string } | { kind: "module"; module: string } | { kind: "from"; module: string; name: string };
export interface PyModule { name: string; file: string; isInit: boolean; facts: FileFacts; bindings: Map<string, Binding>; stars: string[] }
export interface PyType { id: string; file: string; qname: string; bases: Ref[]; protocol: boolean; abstract: boolean; methods: Map<string, string> }
export interface PyProject { modules: Map<string, PyModule>; byFile: Map<string, PyModule>; types: Map<string, PyType>; defs: Map<string, Def & { id: string; file: string }> }

/** Base texts that name `Protocol`: `Protocol`, `typing.Protocol`, `typing_extensions.Protocol`, optionally subscripted. */
export const PROTOCOL_RE = /^(typing(_extensions)?\.)?Protocol(\[|$)/;
const VENDOR_SEGMENTS = new Set([".venv", "venv", "site-packages", "__pycache__"]);

/** True when a path lies in an installed-package or cache tree, which is never indexed. */
export function isVendored(file: string): boolean {
  return file.split("/").some((s) => VENDOR_SEGMENTS.has(s));
}

/** Dotted module name of a project-relative file: `src/` is a search root, `a/__init__.py` is `a`. */
export function moduleName(file: string): string {
  return file
    .replace(/^src\//, "")
    .replace(/\.py$/, "")
    .replace(/\/__init__$/, "")
    .replace(/\//g, ".");
}

/** Resolves a relative import spec (`.x`, `..pkg`) against the module's package. Absolute specs are returned as they are. */
export function resolveRelative(m: PyModule, spec: string): string {
  const match = /^(\.*)(.*)$/.exec(spec);
  const dots = match?.[1] ?? "";
  const rest = match?.[2] ?? "";
  const n = dots.length;
  if (n === 0) return spec;
  const parts = m.name.split(".");
  const pkg = m.isInit ? parts : parts.slice(0, -1);
  const base = pkg.slice(0, Math.max(0, pkg.length - (n - 1)));
  return [...base, ...(rest ? rest.split(".") : [])].join(".");
}

function part(r: Ref, key: string): string | undefined {
  return r.parts[key];
}

function buildBindings(m: PyModule): { bindings: Map<string, Binding>; stars: string[] } {
  const bindings = new Map<string, Binding>();
  const stars: string[] = [];
  for (const d of m.facts.defs) {
    if (d.parent !== undefined) continue;
    bindings.set(d.name, { kind: "def", id: `${m.file}#${d.qname}` });
  }
  for (const r of m.facts.refs) {
    if (r.name === "ref.import") {
      const module = part(r, "module");
      if (module === undefined) continue;
      const alias = part(r, "alias");
      if (alias !== undefined) {
        bindings.set(alias, { kind: "module", module });
      } else {
        const first = module.split(".")[0] ?? module;
        bindings.set(first, { kind: "module", module: first });
      }
    } else if (r.name === "ref.from") {
      const module = part(r, "module");
      const name = part(r, "name");
      if (module === undefined || name === undefined) continue;
      const resolved = resolveRelative(m, module);
      if (name === "*") {
        stars.push(resolved);
        continue;
      }
      const alias = part(r, "alias") ?? name;
      bindings.set(alias, { kind: "from", module: resolved, name });
    }
  }
  return { bindings, stars };
}

/** Builds the project model for the given files. `facts` holds one entry per file in `files`. */
export function buildProject(facts: FileFacts[], files: string[]): PyProject {
  const want = new Set(files);
  const modules = new Map<string, PyModule>();
  const byFile = new Map<string, PyModule>();
  for (const f of facts) {
    if (!want.has(f.file) || isVendored(f.file)) continue;
    const base = f.file.split("/").pop() ?? f.file;
    const m: PyModule = { name: moduleName(f.file), file: f.file, isInit: base === "__init__.py", facts: f, bindings: new Map(), stars: [] };
    modules.set(m.name, m);
    byFile.set(m.file, m);
  }
  for (const m of byFile.values()) {
    const { bindings, stars } = buildBindings(m);
    m.bindings = bindings;
    m.stars = stars;
  }

  const defs = new Map<string, Def & { id: string; file: string }>();
  for (const m of byFile.values()) {
    for (const d of m.facts.defs) {
      const id = `${m.file}#${d.qname}`;
      defs.set(id, { ...d, id, file: m.file });
    }
  }

  const types = new Map<string, PyType>();
  for (const d of defs.values()) {
    if (d.kind !== "type") continue;
    const m = byFile.get(d.file);
    if (!m) continue;
    const bases = m.facts.refs.filter((r) => r.name === "ref.base" && r.owner === d.qname);
    const baseTexts = bases.map((r) => r.text);
    const methods = new Map<string, string>();
    for (const f of m.facts.defs) {
      if (f.kind === "function" && f.parent === d.qname) methods.set(f.name, `${d.file}#${f.qname}`);
    }
    types.set(d.id, {
      id: d.id,
      file: d.file,
      qname: d.qname,
      bases,
      protocol: baseTexts.some((t) => PROTOCOL_RE.test(t)),
      abstract: baseTexts.some((t) => t === "ABC" || t === "abc.ABC"),
      methods,
    });
  }

  return { modules, byFile, types, defs };
}

export type Resolved = { kind: "def"; id: string } | { kind: "module"; module: string };

/** Resolves a bare name in a module, following `from` bindings (up to 5 hops) and star imports. */
export function resolveName(p: PyProject, m: PyModule, name: string, hops = 0): Resolved | undefined {
  if (hops > 5) return undefined;
  const b = m.bindings.get(name);
  if (b) {
    if (b.kind === "def") return { kind: "def", id: b.id };
    if (b.kind === "module") return { kind: "module", module: b.module };
    const target = p.modules.get(b.module);
    if (target) {
      const r = resolveName(p, target, b.name, hops + 1);
      if (r) return r;
    }
    const sub = `${b.module}.${b.name}`;
    if (p.modules.has(sub)) return { kind: "module", module: sub };
    return undefined;
  }
  for (const s of m.stars) {
    const target = p.modules.get(s);
    if (!target) continue;
    const r = resolveName(p, target, name, hops + 1);
    if (r) return r;
  }
  return undefined;
}

/** The first type in the MRO of `typeId` whose own methods include `name`. */
export function findMethod(p: PyProject, typeId: string, name: string, skipSelf = false): string | undefined {
  const order = mroOf(p, typeId);
  for (const t of skipSelf ? order.slice(1) : order) {
    const id = p.types.get(t)?.methods.get(name);
    if (id !== undefined) return id;
  }
  return undefined;
}

/** Resolves a dotted name such as `mod.Cls.meth` from a module. */
export function resolveDotted(p: PyProject, m: PyModule, text: string): Resolved | undefined {
  const segs = text.split(".");
  let cur: Resolved | undefined = resolveName(p, m, segs[0] ?? "");
  for (const seg of segs.slice(1)) {
    if (!cur) return undefined;
    if (cur.kind === "module") {
      const sub = `${cur.module}.${seg}`;
      if (p.modules.has(sub)) {
        cur = { kind: "module", module: sub };
        continue;
      }
      const target = p.modules.get(cur.module);
      if (target) {
        cur = resolveName(p, target, seg);
        continue;
      }
      return undefined;
    }
    if (!p.types.has(cur.id)) return undefined;
    const id = findMethod(p, cur.id, seg);
    if (id === undefined) return undefined;
    cur = { kind: "def", id };
  }
  return cur;
}

/** Types whose bases are being resolved. A base that refers back to its own type gets no bases instead of recursing. */
const basing = new Set<string>();

/** Resolved ids of a type's bases, in declaration order. Unresolved and non-type bases are dropped. */
export function basesOf(p: PyProject, typeId: string): string[] {
  const t = p.types.get(typeId);
  const m = t ? p.byFile.get(t.file) : undefined;
  if (!t || !m || basing.has(typeId)) return [];
  basing.add(typeId);
  try {
    const out: string[] = [];
    for (const r of t.bases) {
      const id = resolveBase(p, m, r.text);
      if (id !== undefined) out.push(id);
    }
    return out;
  } finally {
    basing.delete(typeId);
  }
}

/** The id of the type a base expression names, or undefined. */
export function resolveBase(p: PyProject, m: PyModule, text: string): string | undefined {
  const r = resolveDotted(p, m, text.replace(/\[.*\]$/, ""));
  if (r?.kind === "def" && p.types.has(r.id)) return r.id;
  return undefined;
}

/** C3 MRO of a type, starting with the type itself. Falls back to a left-to-right depth-first order when C3 fails. */
export function mroOf(p: PyProject, typeId: string): string[] {
  const c3Order = c3(typeId, (c) => basesOf(p, c));
  if (c3Order !== undefined) return c3Order;
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (c: string): void => {
    if (seen.has(c)) return;
    seen.add(c);
    out.push(c);
    for (const b of basesOf(p, c)) visit(b);
  };
  visit(typeId);
  return out;
}
