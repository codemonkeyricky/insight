export interface Shape {
  area(): number;
}

export abstract class Base implements Shape {
  abstract area(): number;
  describe(): string {
    return `shape with area ${this.area()}`;
  }
}

export class Circle extends Base {
  constructor(private readonly r: number) {
    super();
  }
  area(): number {
    return Math.PI * this.r * this.r;
  }
  describe(): string {
    return `circle with area ${this.area()}`;
  }
}

export class Square extends Base {
  constructor(private readonly s: number) {
    super();
  }
  area(): number {
    return this.s * this.s;
  }
}
