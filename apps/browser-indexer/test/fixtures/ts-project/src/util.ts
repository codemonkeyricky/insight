export function add(a: number, b: number): number {
  return a + b;
}

export class Counter {
  constructor(public value: number) {}
  bump(): void {
    this.value += 1;
  }
}

export async function later(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}
