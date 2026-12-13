/**
 * C3 linearisation. Returns the method resolution order of `cls` (starting with `cls` itself),
 * or undefined when the bases are inconsistent or the hierarchy has a cycle.
 */
export function c3(cls: string, basesOf: (c: string) => string[]): string[] | undefined {
  const memo = new Map<string, string[] | undefined>();
  const visiting = new Set<string>();

  const linearise = (c: string): string[] | undefined => {
    if (memo.has(c)) return memo.get(c);
    if (visiting.has(c)) return undefined;
    visiting.add(c);
    const bases = basesOf(c);
    const lists: string[][] = [];
    let ok = true;
    for (const b of bases) {
      const lb = linearise(b);
      if (lb === undefined) {
        ok = false;
        break;
      }
      lists.push([...lb]);
    }
    let out: string[] | undefined;
    if (ok) {
      lists.push([...bases]);
      const merged = merge(lists);
      out = merged === undefined ? undefined : [c, ...merged];
    }
    visiting.delete(c);
    memo.set(c, out);
    return out;
  };

  return linearise(cls);
}

/** Repeatedly takes the first head that appears in no other list's tail. */
function merge(lists: string[][]): string[] | undefined {
  const out: string[] = [];
  let work = lists.filter((l) => l.length > 0);
  while (work.length > 0) {
    let head: string | undefined;
    for (const l of work) {
      const cand = l[0];
      if (cand !== undefined && !work.some((other) => other.indexOf(cand) > 0)) {
        head = cand;
        break;
      }
    }
    if (head === undefined) return undefined;
    out.push(head);
    work = work.map((l) => (l[0] === head ? l.slice(1) : l)).filter((l) => l.length > 0);
  }
  return out;
}
