export function notAnalysedLines(lenses: readonly { title: string; notAnalysed?: readonly { feature: string; frontend: string }[] }[] | undefined): string[] {
  const out = new Set<string>();
  for (const l of lenses ?? []) for (const n of l.notAnalysed ?? []) out.add(`${l.title}: ${n.feature} not analysed for ${n.frontend}`);
  return [...out].sort();
}
