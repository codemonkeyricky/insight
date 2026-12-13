// @vitest-environment jsdom
// The Types tab: the tree and counts from the type-hierarchy builder, and the error nesting of a failed load.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { ApiError } from "../src/apiError";
import { IndexRequestError } from "../src/hostedApi";
import { TypesView } from "../src/components/views/TypesView";

const { getSymbolModel } = vi.hoisted(() => ({ getSymbolModel: vi.fn() }));
vi.mock("../src/api", () => ({ api: { getSymbolModel } }));

const P = { frontend: "test", confidence: "exact" as const };
const FILE = "src/shapes.ts";

/** A project: Circle and Square extend Shape; Shape implements Drawable (in the project) and extends Error (external). */
function model() {
  const type = (id: string, name: string, line: number) => ({
    id,
    facet: "structure",
    kind: "structure.type",
    parent: FILE,
    span: { file: FILE, start: [line, 0] as [number, number], end: [line + 2, 1] as [number, number] },
    attrs: { name, typeKind: "class" },
    provenance: P,
  });
  const doc = {
    nodes: [
      { id: FILE, facet: "structure", kind: "structure.file", attrs: { path: FILE }, provenance: P },
      type(`${FILE}#Shape`, "Shape", 1),
      type(`${FILE}#Circle`, "Circle", 6),
      type(`${FILE}#Square`, "Square", 12),
      type(`${FILE}#Drawable`, "Drawable", 18),
    ],
    edges: [
      { from: `${FILE}#Circle`, to: `${FILE}#Shape`, facet: "structure", kind: "structure.extends", attrs: { order: 0, declared: "explicit" }, provenance: P },
      { from: `${FILE}#Square`, to: `${FILE}#Shape`, facet: "structure", kind: "structure.extends", attrs: { order: 0, declared: "explicit" }, provenance: P },
      { from: `${FILE}#Shape`, to: `${FILE}#Drawable`, facet: "structure", kind: "structure.implements", attrs: { order: 0, declared: "explicit" }, provenance: P },
      {
        from: `${FILE}#Shape`,
        to: { unresolved: { scheme: "ts.type", text: "Error" } },
        facet: "structure",
        kind: "structure.extends",
        attrs: { order: 1, declared: "explicit" },
        provenance: P,
      },
    ],
    findings: [],
  };
  return { doc } as unknown as Awaited<ReturnType<typeof getSymbolModel>>;
}

afterEach(() => {
  cleanup();
  getSymbolModel.mockReset();
});

describe("Types tab", () => {
  it("draws the tree from the base types down, with the counts and external bases marked", async () => {
    getSymbolModel.mockResolvedValue(model());
    const { container } = render(<TypesView id="p" />);
    const view = await screen.findByTestId("types-view");
    expect(within(view).getByRole("heading", { name: "Type hierarchy" })).toBeTruthy();
    // Four project types (Shape, Circle, Square, Drawable), one external (Error), three extends (two into Shape, Shape into Error), one implements.
    expect(within(view).getByText("4 types, 3 extends, 1 implements, 1 external")).toBeTruthy();

    const tree = container.querySelector("ul.types-tree") as HTMLElement;
    // The roots are the types that are linked to and link to nothing: Drawable and the external Error.
    const rootIds = Array.from(tree.children).map((li) => li.getAttribute("data-type-id"));
    expect(rootIds).toEqual([`${FILE}#Drawable`, "ext:ts.type:Error"]);

    const shape = container.querySelector(`li[data-type-id="${FILE}#Shape"]`) as HTMLElement;
    expect(shape.parentElement?.parentElement?.getAttribute("data-type-id")).toBe(`${FILE}#Drawable`);
    const shapeChildren = Array.from(shape.querySelectorAll(":scope > ul > li")).map((li) => li.getAttribute("data-type-id"));
    expect(shapeChildren).toEqual([`${FILE}#Circle`, `${FILE}#Square`]);

    const error = container.querySelector('li[data-type-id="ext:ts.type:Error"]') as HTMLElement;
    expect(error.classList.contains("types-external")).toBe(true);
    expect(error.querySelector(".types-kind")?.textContent).toBe("external");
    expect(within(shape).getByText("Shape")).toBeTruthy();
    expect(shape.querySelector(".types-where")?.textContent).toContain(`${FILE}:2`);
  });

  it("shows the empty state when no type links to another", async () => {
    getSymbolModel.mockResolvedValue({ doc: { nodes: [], edges: [], findings: [] } });
    render(<TypesView id="p" />);
    expect(await screen.findByText("No type relations found in this project.")).toBeTruthy();
    expect(screen.getByText("0 types, 0 extends, 0 implements, 0 external")).toBeTruthy();
  });

  it("an index request error keeps its nesting, IndexRequestError to ApiError to Error, and its message shows", async () => {
    const err = new IndexRequestError(503, "index_failed", "the index is busy");
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toBeInstanceOf(Error);
    getSymbolModel.mockRejectedValue(err);
    render(<TypesView id="p" />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("the index is busy");
    await waitFor(() => expect(screen.queryByTestId("types-view")).toBeNull());
  });

  it("a throw while building the hierarchy, after the model loads, shows the error and not Loading", async () => {
    // The request resolves; the builder then reads the document's nodes, and that read throws.
    const doc = {
      get nodes(): never {
        throw new Error("the document has no nodes");
      },
      edges: [],
    };
    getSymbolModel.mockResolvedValue({ doc });
    render(<TypesView id="p" />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("the document has no nodes");
    expect(screen.queryByText("Loading types")).toBeNull();
    expect(screen.queryByTestId("types-view")).toBeNull();
  });
});
