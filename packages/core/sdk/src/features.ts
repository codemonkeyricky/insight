import type { IRFinding, IRNode, IREdge, KindRegistry, NodeId } from "@insight/ir";
import { IRView, type NodeQuery } from "./irview.js";
import type { LensResult, LensContext } from "./types.js";

/** Thrown when a lens reads a feature (a root kind or a facet) it did not declare in needs or uses. */
export class UndeclaredFeatureError extends Error {
  readonly feature: string;
  readonly lensId: string;

  constructor(feature: string, lensId: string) {
    super(`undeclared feature ${feature} read by lens ${lensId}`);
    this.name = "UndeclaredFeatureError";
    this.feature = feature;
    this.lensId = lensId;
  }
}

/** The root kind of a kind: the last entry of its ancestors, or the kind itself when it extends nothing. */
export function featureOf(registry: KindRegistry, kind: string): string {
  const ancestors = registry.ancestors(kind);
  return ancestors[ancestors.length - 1] ?? kind;
}

export interface RestrictedIRInput {
  nodes: IRNode[];
  edges: IREdge[];
  findings?: IRFinding[];
  registry: KindRegistry;
  /** Root kinds the lens declared (needs and uses). */
  allowedKinds: readonly string[];
  /** Facets the lens declared. */
  allowedFacets: readonly string[];
  lensId: string;
}

/**
 * An IRView that only answers for the features a lens declared. A query that names an undeclared root
 * kind or facet throws UndeclaredFeatureError. A query without a filter returns only the declared kinds.
 */
export class RestrictedIRView extends IRView {
  readonly lensId: string;
  private readonly declaredKinds: ReadonlySet<string>;
  private readonly declaredFacets: ReadonlySet<string>;
  private readonly rootCache = new Map<string, string>();

  constructor(input: RestrictedIRInput) {
    super(input);
    this.lensId = input.lensId;
    this.declaredKinds = new Set(input.allowedKinds);
    this.declaredFacets = new Set(input.allowedFacets);
  }

  override nodes(query: NodeQuery = {}): IRNode[] {
    this.checkQuery(query);
    return super.nodes(query).filter((n) => this.isDeclaredKind(n.kind));
  }

  override edges(query: NodeQuery = {}): IREdge[] {
    this.checkQuery(query);
    return super.edges(query).filter((e) => this.isDeclaredKind(e.kind));
  }

  override out(id: NodeId, query: NodeQuery = {}): IREdge[] {
    this.checkQuery(query);
    return super.out(id, query).filter((e) => this.isDeclaredKind(e.kind));
  }

  override in(id: NodeId, query: NodeQuery = {}): IREdge[] {
    this.checkQuery(query);
    return super.in(id, query).filter((e) => this.isDeclaredKind(e.kind));
  }

  override children(id: NodeId, query: NodeQuery = {}): IRNode[] {
    this.checkQuery(query);
    return super.children(id, query).filter((n) => this.isDeclaredKind(n.kind));
  }

  /** The records of one declared feature's table: its nodes and edges, subkinds included. */
  rows<F extends string>(feature: F): (IRNode | IREdge)[] {
    this.assertDeclaredKind(feature);
    return [...this.nodes({ kind: feature }), ...this.edges({ kind: feature })];
  }

  private checkQuery(query: NodeQuery): void {
    if (query.kind !== undefined) this.assertDeclaredKind(query.kind);
    if (query.facet !== undefined && !this.declaredFacets.has(query.facet)) {
      throw new UndeclaredFeatureError(query.facet, this.lensId);
    }
  }

  private assertDeclaredKind(kind: string): void {
    const root = this.rootOf(kind);
    if (!this.declaredKinds.has(root)) throw new UndeclaredFeatureError(root, this.lensId);
  }

  private isDeclaredKind(kind: string): boolean {
    return this.declaredKinds.has(this.rootOf(kind));
  }

  private rootOf(kind: string): string {
    const cached = this.rootCache.get(kind);
    if (cached !== undefined) return cached;
    const root = featureOf(this.registry, kind);
    this.rootCache.set(kind, root);
    return root;
  }
}

/** What a lens may read. Its view is typed by K, the feature ids it declared. */
export interface FeatureView<K extends string = string> {
  rows<F extends K>(feature: F): (IRNode | IREdge)[];
}

export interface FeatureLensDefinition<N extends string, U extends string = never> {
  id: string;
  needs: readonly N[];
  uses?: readonly U[];
  run(view: FeatureView<N | U>, ctx: LensContext): Promise<LensResult>;
}

/**
 * Declares a lens with its features. Reading a feature that is not in needs or uses is a compile error
 * (for a literal id), and a runtime UndeclaredFeatureError through RestrictedIRView.
 */
export function defineLens<const N extends string, const U extends string = never>(
  lens: FeatureLensDefinition<N, U>,
): FeatureLensDefinition<N, U> {
  return lens;
}
