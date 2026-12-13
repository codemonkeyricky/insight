// The Types tab: the type hierarchy of the project (extends, implements), drawn as a tree from the base types down to the types
// that derive from them. The tree comes from the type-hierarchy lens's pure builder, run over the project's IR document. External
// base types (a library class, say) appear too, marked as external.
import { useEffect, useMemo, useState } from "react";
import { buildTypeHierarchy, type HierarchyTreeNode, type TypeHierarchy } from "@insight/lens-type-hierarchy/hierarchy";
import { api } from "../../api";

interface Loaded {
  key: string;
  hierarchy?: TypeHierarchy;
  error?: string;
}

export function TypesView({ id }: { id: string }) {
  const [loaded, setLoaded] = useState<Loaded>();

  useEffect(() => {
    let cancelled = false;
    // The builder runs in the chain before the handlers, so a throw from it reaches the error handler too.
    api
      .getSymbolModel(id)
      .then((model) => buildTypeHierarchy(model.doc))
      .then(
        (hierarchy) => {
          if (!cancelled) setLoaded({ key: id, hierarchy });
        },
        (e: unknown) => {
          if (!cancelled) setLoaded({ key: id, error: e instanceof Error ? e.message : String(e) });
        },
      );
    return () => {
      cancelled = true;
    };
  }, [id]);

  const current = loaded?.key === id ? loaded : undefined;
  const hierarchy = current?.hierarchy;
  const error = current?.error;
  const summary = useMemo(() => {
    if (hierarchy === undefined) return undefined;
    const m = hierarchy.metrics;
    return `${m.types} types, ${m.extends} extends, ${m.implements} implements, ${m.external} external`;
  }, [hierarchy]);

  if (error !== undefined) return <p className="error" role="alert">{error}</p>;
  if (hierarchy === undefined || summary === undefined) return <p className="muted small">Loading types</p>;

  return (
    <section className="types-view" data-testid="types-view">
      <h2>Type hierarchy</h2>
      <p className="muted small">{summary}</p>
      {hierarchy.roots.length === 0 ? (
        <p className="muted small">No type relations found in this project.</p>
      ) : (
        <ul className="types-tree">
          {hierarchy.roots.map((node) => (
            <TypeNode key={node.id} node={node} hierarchy={hierarchy} />
          ))}
        </ul>
      )}
    </section>
  );
}

function TypeNode({ node, hierarchy }: { node: HierarchyTreeNode; hierarchy: TypeHierarchy }) {
  const t = hierarchy.types[node.id];
  const name = t?.name ?? node.id;
  const external = t?.external === true;
  const where = t?.file !== undefined ? `${t.file}:${t.line}` : undefined;
  return (
    <li data-type-id={node.id} className={external ? "types-external" : undefined}>
      <span className="types-name">{name}</span>{" "}
      <span className="types-kind badge">{t?.typeKind ?? "unknown"}</span>
      {where !== undefined && <span className="types-where muted small"> {where}</span>}
      {node.repeat === true && <span className="types-repeat muted small"> (shown above)</span>}
      {node.children.length > 0 && (
        <ul className="types-tree">
          {node.children.map((child) => (
            <TypeNode key={child.id} node={child} hierarchy={hierarchy} />
          ))}
        </ul>
      )}
    </li>
  );
}
