export class Base {
  run() {}
}
export interface I {}
export interface J extends I {}
export class A extends Base implements J {
  run() {}
}
export class E extends Error {}
