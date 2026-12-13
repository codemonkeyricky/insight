// Compile-time checks for feature views. Run with:
//   pnpm --filter @insight/sdk exec tsc --noEmit --strict --skipLibCheck --module nodenext --moduleResolution nodenext test/features.types.ts
// Every @ts-expect-error line must be an error that the compiler reports; an unused directive fails the check.
import { defineLens, type FeatureView } from "../src/index.js";

// A declared literal feature id is accepted.
defineLens({
  id: "declared",
  needs: ["structure.function"],
  uses: ["sync.lock-acquire"],
  run(view) {
    view.rows("structure.function");
    view.rows("sync.lock-acquire");
    return Promise.resolve({ findings: [], views: [], metrics: {} });
  },
});

// An undeclared literal feature id is a compile error.
defineLens({
  id: "undeclared",
  needs: ["structure.function"],
  run(view) {
    // @ts-expect-error "sync.lock-acquire" is neither in needs nor in uses
    view.rows("sync.lock-acquire");
    view.rows("structure.function");
    return Promise.resolve({ findings: [], views: [], metrics: {} });
  },
});

// A feature declared only in uses is also accepted, and nothing outside needs and uses is.
defineLens({
  id: "uses-only",
  needs: [],
  uses: ["calls.call"],
  run(view) {
    view.rows("calls.call");
    // @ts-expect-error "data.read" is not declared
    view.rows("data.read");
    return Promise.resolve({ findings: [], views: [], metrics: {} });
  },
});

// A FeatureView over a single literal feature rejects other ids.
declare const single: FeatureView<"flow.branch">;
single.rows("flow.branch");
// @ts-expect-error only "flow.branch" is declared
single.rows("flow.return");
