import type { CapabilityLevel, LensCoverage } from "@insight/sdk";

/** A frontend as coverageFor sees it: its matched files, the facets it provides and its declared capabilities. */
export interface CoverageFrontend {
  id: string;
  files: readonly string[];
  provides: readonly string[];
  capabilities?: Record<string, { level: CapabilityLevel; note?: string }>;
}

/**
 * Coverage rows for a lens: one per frontend with at least one file, for each feature in needs ∪ uses.
 * Declared capabilities are copied. An undeclared feature is "partial" (note "capability not declared")
 * when the frontend provides the feature's facet, otherwise "none". Returns undefined when the lens has no needs.
 */
export function coverageFor(
  lens: { needs?: readonly string[]; uses?: readonly string[] },
  frontends: CoverageFrontend[],
): LensCoverage[] | undefined {
  if (lens.needs === undefined) return undefined;
  const features = [...new Set([...lens.needs, ...(lens.uses ?? [])])];
  const rows: LensCoverage[] = [];
  for (const fe of frontends) {
    if (fe.files.length === 0) continue;
    for (const feature of features) {
      const declared = fe.capabilities?.[feature];
      if (declared !== undefined) {
        rows.push(
          declared.note !== undefined
            ? { frontend: fe.id, feature, level: declared.level, note: declared.note }
            : { frontend: fe.id, feature, level: declared.level },
        );
        continue;
      }
      const facet = feature.split(".")[0] ?? feature;
      if (fe.provides.includes(facet)) {
        rows.push({ frontend: fe.id, feature, level: "partial", note: "capability not declared" });
      } else {
        rows.push({ frontend: fe.id, feature, level: "none" });
      }
    }
  }
  return rows;
}

/** A feature a lens needs or uses that a frontend has but does not extract, or a required facet a code frontend does not analyse. */
export interface NotAnalysed {
  feature: string;
  frontend: string;
}

/**
 * The required facets a code frontend does not analyse, for a lens that ran. A code frontend has files and provides
 * "calls" (build and manifest frontends are not code). A facet X is a gap for code frontend F only when F does not
 * provide X AND at least one other code frontend with files in the same project provides X. Facets provided only by
 * non-code frontends (for example x-schema) are never gaps. Only `requires` counts, never `optional`.
 * Each gap reads "<facet> not analysed" for that frontend.
 */
export function requiredFacetGaps(requires: readonly string[], frontends: readonly CoverageFrontend[]): NotAnalysed[] {
  const code = frontends.filter((fe) => fe.files.length > 0 && fe.provides.includes("calls"));
  const out: NotAnalysed[] = [];
  for (const fe of code) {
    for (const facet of requires) {
      if (fe.provides.includes(facet)) continue;
      if (code.some((other) => other.provides.includes(facet))) {
        out.push({ feature: `${facet} not analysed`, frontend: fe.id });
      }
    }
  }
  return sortNotAnalysed(out);
}

/**
 * The features a lens needs or uses that a frontend has but does not extract (level "none"), merged with the
 * required-facet gaps of the lens: never a clean result (design §4.2). Duplicates are removed and the list is sorted.
 */
export function notAnalysedOf(
  coverage: readonly LensCoverage[] | undefined,
  facetGaps: readonly NotAnalysed[] = [],
): NotAnalysed[] {
  const seen = new Map<string, NotAnalysed>();
  for (const c of coverage ?? []) {
    if (c.level === "none") seen.set(`${c.feature}\0${c.frontend}`, { feature: c.feature, frontend: c.frontend });
  }
  for (const g of facetGaps) seen.set(`${g.feature}\0${g.frontend}`, { feature: g.feature, frontend: g.frontend });
  return sortNotAnalysed([...seen.values()]);
}

function sortNotAnalysed(rows: NotAnalysed[]): NotAnalysed[] {
  const seen = new Map<string, NotAnalysed>();
  for (const r of rows) seen.set(`${r.feature}\0${r.frontend}`, r);
  return [...seen.values()].sort((a, b) => a.feature.localeCompare(b.feature) || a.frontend.localeCompare(b.frontend));
}
