# Language packs

A language pack is a frontend that reads source files and emits IR. A pack that parses with tree-sitter has two
parts: a query engine in `packages/core/query` (`@insight/query`), and the pack's own `.scm` query files under
`packages/frontend/<name>/data/queries/`. The Python pack, `packages/frontend/python`, is the first pack built this way.

## Layout

```
packages/core/query/              @insight/query: loadPack, extractFacts, nesting, qnames, order
packages/frontend/python/
  data/queries/structure.scm      defs and extends/implements/overrides captures
  data/queries/imports.scm        import captures
  data/queries/calls.scm          call captures
  src/index.ts                    the frontend entry: detect, extract
  src/project.ts                  project model (buildProject)
  src/mro.ts                      C3 method resolution order
  src/emit.ts                     emitFile(project, file) to IR
  test/fixtures/basic/            a small package used by frontend.test.ts
```

The browser bundle (`apps/browser-indexer/build.mjs`) mounts every `data/queries/*.scm` file and the grammar wasm
(`tree-sitter-python.wasm`) under `dist/worker`. The hosted build (`scripts/build-vercel-hosted.mjs`) copies the same
files into the function.

## Capture convention

The query engine (`@insight/query`) runs each `.scm` query and reads its captures by name:

- A capture `def.type` or `def.function` marks a definition node. `def.<k>.name` gives that definition's name text.
- A capture `ref.X` (exactly two segments) is an anchor. Each one becomes its own reference.
- A capture `ref.X.p` (three segments) sets `parts[p]` on the reference to its text.
- Any other capture is ignored.

Containment uses `startIndex` and `endIndex`. A definition's parent is the innermost other definition that contains it.
A reference's owner is the innermost definition that contains it. Qualified names stay unique: a repeated qname gets
`@<row+1>`, and the first one keeps the plain name. `order` is the index of a reference within the group that shares
its `name` and its anchor's parent.

## Conformance gate

The conformance suite is in `conformance/` at the repo root (see `conformance/README.md`). Each case folder under
`conformance/cases/<case>/` holds a `case.json` and one `frontend-<id>/` folder per frontend that is checked.
`packages/core/indexer/test/conformance.test.ts` runs each folder through the full index and compares the feature
edges it emits with the expected ones, matching on `kind|from|to` with the expected attributes.

The gate: for every frontend `insight-plugin.json` capability whose `level` is `full`, at least one case must
exercise that feature and have a `frontend-<id>/` folder. Otherwise the test fails with
`full claim <id> <feature> has no conformance case`. Only `full` claims are gated. `partial` and `none` claims are
not.

## Pack size

`node scripts/pack-size.mjs` prints the size of each frontend, plus `query` for the engine. Each value counts non-blank,
non-comment lines. Columns: `ts` is `src/**/*.ts`, `scm` is `data/queries/*.scm`, and `data json` is `data/**/*.json`.
The table is read from the working tree when the script runs.

| frontend | ts | scm | data json |
| --- | ---: | ---: | ---: |
| bazel | 944 | 0 | 0 |
| cmake | 0 | 0 | 0 |
| cpp | 2864 | 0 | 72 |
| jsonschema | 599 | 0 | 97 |
| python | 468 | 11 | 0 |
| systemverilog | 1641 | 0 | 31 |
| typescript | 5829 | 0 | 86 |
| query | 192 | 0 | 0 |

The hosted function bundle size is checked by the phase 3 verification, not by this script.
