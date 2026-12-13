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

/** A feature a lens needs that a frontend has but does not extract. */
export interface NotAnalysed {
  feature: string;
  frontend: string;
}

/** The features a lens needs that a frontend has but does not extract (level "none"): never a clean result (design §4.2). */
export function notAnalysedOf(coverage: readonly LensCoverage[] | undefined): NotAnalysed[] {
  const seen = new Map<string, NotAnalysed>();
  for (const c of coverage ?? []) {
    if (c.level === "none") seen.set(`${c.feature}\0${c.frontend}`, { feature: c.feature, frontend: c.frontend });
  }
  return [...seen.values()].sort((a, b) => a.feature.localeCompare(b.feature) || a.frontend.localeCompare(b.frontend));
}
