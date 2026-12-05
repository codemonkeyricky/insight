import { add, Counter } from "./util";

export function main(): number {
  const c = new Counter(2);
  return add(c.value, 3);
}
