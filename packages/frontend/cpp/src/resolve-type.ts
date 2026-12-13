import type { ResolveAnswer, Resolver } from "@insight/sdk";
import { CPP_RE } from "./project.js";

/** Past this many candidates a type name says nothing useful, so the base stays unresolved. */
const MAX_CANDIDATES = 8;

/**
 * Settles a C++ base class (`structure.extends`) by its type name. The reference text is the base as written,
 * minus a leading `::` and any template arguments. Candidates are the `structure.type` nodes with that last name
 * segment. Only C++ types are candidates: a node whose file (the part of the node id before its last `#`) is not a
 * C or C++ source or header is dropped first, so a same-named TypeScript or SystemVerilog class never matches. A
 * qualified base (`geo::Base`) then keeps only the candidates whose qualified name (the part after the last `#`) is
 * the same or ends with `::geo::Base`. One candidate is inferred; two to eight are heuristic.
 */
export const typeResolver: Resolver = {
  scheme: "cpp.type",
  priority: 10,
  async resolve(ref, ctx): Promise<ResolveAnswer | null> {
    let text = ref.text.trim();
    if (text.startsWith("::")) text = text.slice(2).trim();
    const lt = text.indexOf("<");
    if (lt >= 0) text = text.slice(0, lt).trim();
    if (text === "") return null;

    const sep = text.lastIndexOf("::");
    const name = sep < 0 ? text : text.slice(sep + 2);
    if (name === "") return null;
    // Only C++ types. findNodes spans every language, and a TypeScript or SystemVerilog class must never be a C++ base.
    let candidates = (ctx.findNodes?.({ kind: "structure.type", name }) ?? []).filter((id) => {
      const at = id.lastIndexOf("#");
      return CPP_RE.test(at < 0 ? id : id.slice(0, at));
    });
    if (text.includes("::")) {
      candidates = candidates.filter((id) => {
        const qname = id.slice(id.lastIndexOf("#") + 1);
        return qname === text || qname.endsWith(`::${text}`);
      });
    }

    if (candidates.length === 0 || candidates.length > MAX_CANDIDATES) return null;
    if (candidates.length === 1) return { targets: candidates, confidence: "inferred", note: "unique type with this name" };
    return { targets: candidates, confidence: "heuristic", note: `${candidates.length} types with this name` };
  },
};

export default typeResolver;
