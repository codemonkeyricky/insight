import type { ExtractContext, Frontend, IRBatch, ProjectRoot } from "@insight/sdk";

/** Stub. Detection and extraction are added by later tasks. */
export const frontend: Frontend = {
  id: "frontend-python",
  version: "0.1.0",
  provides: ["calls", "packaging", "structure"],

  async detect(_root: ProjectRoot) {
    return null;
  },

  async *extract(ctx: ExtractContext): AsyncIterable<IRBatch> {
    for (const file of ctx.files) yield { file, records: [] };
  },
};

export default frontend;
