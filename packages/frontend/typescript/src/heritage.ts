import ts from "typescript";
import type { Decl, Project } from "./extract.js";
import { propName } from "./dispatch.js";

/** One entry of a class's or interface's heritage clauses: an `extends` or `implements` type, in source order. */
export interface Heritage {
  kind: "extends" | "implements";
  /** The entry's position within its own clause kind, so the first `implements` type is 0. */
  order: number;
  /** The indexed class or interface it names, when the project declares one. */
  target?: Decl;
  /** The source text of the named type. */
  text: string;
  /** The heritage entry node, for its span. */
  node: ts.ExpressionWithTypeArguments;
}

/** A method of a class that overrides a method of a base class. */
export interface Override {
  method: Decl;
  base: Decl;
}

/** The symbol an alias names, or the alias itself when it does not resolve. */
function aliased(checker: ts.TypeChecker, sym: ts.Symbol | undefined): ts.Symbol | undefined {
  if (!sym || !(sym.flags & ts.SymbolFlags.Alias)) return sym;
  try {
    return checker.getAliasedSymbol(sym);
  } catch {
    return sym;
  }
}

/** The indexed declaration of a class or interface node, or of the source it was built from. */
function declOf(project: Project, node: ts.Node): Decl | undefined {
  return project.decls.get(node) ?? project.sourceOf(node);
}

/** The class or interface a heritage entry names, when the project declares it. */
function typeNamed(project: Project, expr: ts.Expression): Decl | undefined {
  const checker = project.checker;
  const sym = aliased(checker, checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expr) ? expr.name : expr));
  const node = sym?.declarations?.find((d) => ts.isClassDeclaration(d) || ts.isInterfaceDeclaration(d));
  return node && declOf(project, node);
}

/**
 * The `extends` and `implements` entries of a class or interface, in source order. An interface's `extends` entries are
 * `extends`. Non-class and non-interface declarations have none.
 */
export function heritageOf(project: Project, decl: Decl): Heritage[] {
  const node = decl.node;
  if (!ts.isClassDeclaration(node) && !ts.isInterfaceDeclaration(node)) return [];
  const out: Heritage[] = [];
  for (const clause of node.heritageClauses ?? []) {
    const kind = clause.token === ts.SyntaxKind.ImplementsKeyword ? "implements" : "extends";
    clause.types.forEach((type, order) => {
      out.push({ kind, order, target: typeNamed(project, type.expression), text: type.expression.getText(), node: type });
    });
  }
  return out;
}

/**
 * The first member named `name` in the nearest base class that declares one, walking the extends chain with a cycle
 * guard. Undefined when that member is not a method, or no base declares the name.
 */
function baseMethod(project: Project, cls: Decl, name: string): Decl | undefined {
  const seen = new Set<ts.Node>([cls.node]);
  let current = cls;
  for (;;) {
    const parent = heritageOf(project, current).find((h) => h.kind === "extends" && h.target !== undefined && ts.isClassDeclaration(h.target.node));
    if (parent?.target === undefined || seen.has(parent.target.node)) return undefined;
    seen.add(parent.target.node);
    current = parent.target;
    const cls2 = current.node as ts.ClassDeclaration;
    const member = cls2.members.find((m) => m.name !== undefined && propName(m.name) === name);
    if (member !== undefined) return ts.isMethodDeclaration(member) ? declOf(project, member) : undefined;
  }
}

/**
 * The methods of a class that override a base class method: each method whose name the nearest base declaring it also
 * declares as a method. Empty for anything but a class.
 */
export function overridesOf(project: Project, decl: Decl): Override[] {
  const node = decl.node;
  if (!ts.isClassDeclaration(node)) return [];
  const out: Override[] = [];
  for (const member of node.members) {
    if (!ts.isMethodDeclaration(member) || member.name === undefined) continue;
    const method = declOf(project, member);
    if (method === undefined) continue;
    const base = baseMethod(project, decl, propName(member.name));
    if (base !== undefined) out.push({ method, base });
  }
  return out;
}

/** Whether a class declaration has the `abstract` modifier. */
export function isAbstractClass(node: ts.Node): boolean {
  return ts.isClassDeclaration(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword) ?? false);
}
