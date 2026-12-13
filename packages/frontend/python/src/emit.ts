import type { IRRecord, Provenance } from "@insight/ir";
import type { IRBatch } from "@insight/sdk";
import type { Def, Ref } from "@insight/query";
import { findMethod, isVendored, PROTOCOL_RE, resolveBase, resolveDotted, resolveName, resolveRelative, type PyModule, type PyProject } from "./project.js";

const FRONTEND = "frontend-python";

type Confidence = "exact" | "inferred";

function provenance(confidence: Confidence): Provenance {
  return { frontend: FRONTEND, confidence };
}

/** `exact` for a target in the same file or an unresolved target; `inferred` for a target in another file. */
function confidenceOf(file: string, target: string | undefined): Confidence {
  if (target === undefined || target === file || target.startsWith(`${file}#`)) return "exact";
  return "inferred";
}

/** Emits the IR batch for one project file. Nodes come first, then edges in reference order, then overrides. */
export function emitFile(p: PyProject, file: string): IRBatch {
  const m = p.byFile.get(file);
  if (!m || isVendored(file)) return { file, records: [] };
  const mod: PyModule = m;
  const facts = mod.facts;
  const records: IRRecord[] = [];

  const defByQname = new Map<string, Def>();
  for (const d of facts.defs) defByQname.set(d.qname, d);

  // Nodes, one per def.
  for (const d of facts.defs) {
    const id = `${file}#${d.qname}`;
    const parent = d.parent !== undefined ? `${file}#${d.parent}` : file;
    if (d.kind === "type") {
      const t = p.types.get(id);
      const attrs: Record<string, unknown> = { name: d.name, typeKind: t?.protocol ? "protocol" : "class" };
      if (t?.abstract) attrs.abstract = true;
      records.push({ node: { id, facet: "structure", kind: "structure.type", parent, span: d.span, attrs, provenance: provenance("exact") } });
    } else {
      const attrs = { name: d.name, qualifiedName: `${m.name}.${d.qname}` };
      records.push({ node: { id, facet: "structure", kind: "structure.function", parent, span: d.span, attrs, provenance: provenance("exact") } });
    }
  }

  // The nearest type on a def's parent chain, the def itself included.
  const owningClass = (owner: string | undefined): string | undefined => {
    let cur = owner;
    while (cur !== undefined) {
      const d = defByQname.get(cur);
      if (!d) return undefined;
      if (d.kind === "type") return cur;
      cur = d.parent;
    }
    return undefined;
  };

  // Edges in reference order.
  const counters = new Map<string, number>();
  const nextOrder = (key: string): number => {
    const n = counters.get(key) ?? 0;
    counters.set(key, n + 1);
    return n;
  };
  const importTargets = new Set<string>();

  for (const r of facts.refs) {
    if (r.name === "ref.base") {
      emitBase(r);
    } else if (r.name === "ref.import" || r.name === "ref.from") {
      emitImport(r);
    } else if (r.name === "ref.call") {
      emitCall(r);
    }
  }

  // Overrides: each method points to the first same-named method along its class's MRO.
  for (const d of facts.defs) {
    if (d.kind !== "type") continue;
    const typeId = `${file}#${d.qname}`;
    const t = p.types.get(typeId);
    if (!t) continue;
    for (const [name, methodId] of t.methods) {
      const base = findMethod(p, typeId, name, true);
      const span = p.defs.get(methodId)?.span;
      if (base === undefined || span === undefined) continue;
      records.push({
        edge: { from: methodId, to: base, facet: "structure", kind: "structure.overrides", attrs: {}, span, provenance: provenance(confidenceOf(file, base)) },
      });
    }
  }

  return { file, records };

  function emitBase(r: Ref): void {
    if (r.owner === undefined) return;
    const text = r.text;
    if (text === "object" || PROTOCOL_RE.test(text) || text.startsWith("Generic[") || text.startsWith("typing.Generic[")) return;
    const from = `${file}#${r.owner}`;
    const targetId = resolveBase(p, mod, text);
    const kind = targetId !== undefined && p.types.get(targetId)?.protocol ? "structure.implements" : "structure.extends";
    const order = nextOrder(`${from}|${kind}`);
    const to = targetId ?? { unresolved: { scheme: "py.type", text } };
    records.push({
      edge: { from, to, facet: "structure", kind, attrs: { order, declared: "explicit" }, span: r.span, provenance: provenance(confidenceOf(file, targetId)) },
    });
  }

  function emitImport(r: Ref): void {
    const moduleText = r.parts["module"];
    if (moduleText === undefined) return;
    let target: string | undefined;
    if (r.name === "ref.import") {
      target = p.modules.get(moduleText)?.file;
    } else {
      const name = r.parts["name"];
      if (name === undefined) return;
      const base = resolveRelative(mod, moduleText);
      const sub = name === "*" ? undefined : p.modules.get(`${base}.${name}`);
      target = sub !== undefined ? sub.file : p.modules.get(base)?.file;
    }
    if (target === file) return;
    const key = target ?? `?${moduleText}`;
    if (importTargets.has(key)) return;
    importTargets.add(key);
    records.push({
      edge: {
        from: file,
        to: target ?? { unresolved: { scheme: "py.module", text: moduleText } },
        facet: "packaging",
        kind: "packaging.import",
        attrs: { specifier: moduleText },
        span: r.span,
        provenance: provenance(confidenceOf(file, target)),
      },
    });
  }

  function emitCall(r: Ref): void {
    const raw = r.parts["callee"];
    if (raw === undefined) return;
    const callee = raw.replace(/\s+/g, " ").slice(0, 120);
    const owner = r.owner;
    const from = owner !== undefined ? `${file}#${owner}` : file;
    const cls = owningClass(owner);
    const clsId = cls !== undefined ? `${file}#${cls}` : undefined;
    const target = resolveCallee(callee, owner, clsId);
    records.push({
      edge: {
        from,
        to: target ?? { unresolved: { scheme: "py.call", text: callee } },
        facet: "calls",
        kind: "calls.call",
        attrs: { callee },
        span: r.span,
        provenance: provenance(confidenceOf(file, target)),
      },
    });
  }

  /** The def id a callee text resolves to, or undefined. A class resolves to its `__init__`. */
  function resolveCallee(callee: string, owner: string | undefined, clsId: string | undefined): string | undefined {
    let res: string | undefined;
    const self = /^(self|cls)\.(\w+)$/.exec(callee);
    const sup = /^super\(\)\.(\w+)$/.exec(callee);
    if (/^[A-Za-z_]\w*$/.test(callee)) {
      const local = facts.defs.filter((d) => d.parent === owner && d.name === callee).pop();
      if (local) res = `${file}#${local.qname}`;
      else {
        const r = resolveName(p, mod, callee);
        if (r?.kind === "def") res = r.id;
      }
    } else if (self) {
      if (clsId !== undefined) res = findMethod(p, clsId, self[2] ?? "");
    } else if (sup) {
      if (clsId !== undefined) res = findMethod(p, clsId, sup[1] ?? "", true);
    } else if (/^[\w.]+$/.test(callee)) {
      const r = resolveDotted(p, mod, callee);
      if (r?.kind === "def") res = r.id;
    }
    if (res !== undefined && p.types.has(res)) res = findMethod(p, res, "__init__");
    return res;
  }
}
