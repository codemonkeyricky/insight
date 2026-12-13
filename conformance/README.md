# Conformance cases

The conformance harness (`packages/core/indexer/test/conformance.test.ts`) checks that each frontend extracts the
feature edges a case expects. It runs the real indexer on a copy of each case folder.

## Layout

```
conformance/cases/<case>/
  case.json                 the feature and the expected edges
  frontend-<id>/            a project for that frontend (its sources, plus package.json and tsconfig.json for TS)
```

A case may have several `frontend-<id>/` folders. A case with none is not run.

## case.json

```json
{"feature":"structure.extends","expect":[{"kind":"structure.extends","from":"m.Admin","to":"m.User","attrs":{"order":0}}]}
```

- `feature` is the feature id (a kind root such as `structure.extends` or `calls.call`). Only edges of exactly this
  kind are compared.
- `expect` lists the edges. Each has `kind`, `from`, `to` and `attrs`. Ids are normalised (see below).

## Normalisation

- An id with `#` becomes `stem + "." + after#`, where `stem` is the file's basename without its extension.
  `src/m.ts#Admin.save` becomes `m.Admin.save`.
- An id without `#` becomes its `stem`. `src/a.ts` becomes `a`.
- An unresolved target becomes `"?" + text`.
- A candidate set becomes its first candidate, normalised.

## Comparison

- The actual and expected edges are compared as sets on `kind|from|to`. They must hold the same keys.
- For each expected edge, some actual edge with the same key must have attrs that contain every expected attr
  (`toMatchObject` semantics). Extra attrs are allowed.
- Each frontend folder must be covered by the run (`files > 0` in the report), or the case fails.

## Gate

For every `packages/frontend/*/insight-plugin.json`, each capability with `level: "full"` needs at least one case with
`feature` equal to that capability and a `frontend-<id>/` folder for that plugin. Otherwise the test fails with
`full claim <id> <feature> has no conformance case`.

## Timeouts

Each case has 60 s.
