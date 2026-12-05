import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ReindexView, indexedLine, type ReindexState } from "../src/components/HostedReindex";
import { ApiError } from "../src/apiError";
import { IndexRequestError, OTHER_ACCOUNT, refPointerUrl, readRefPointer, requestIndex } from "../src/hostedApi";
import { IndexRunError } from "../src/indexClient";
import { failureOf, hrefHosted, indexErrorText, rateLimitText, waitText } from "../src/hostedRepo";
import { FakeWorker, META, errorFor, resetFakes, seedIndex, useFakeWorkers } from "./indexFakes";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const NOW = Date.parse("2026-11-11T12:00:00Z");

function view(state: ReindexState, over: Partial<Parameters<typeof ReindexView>[0]> = {}): string {
  return renderToStaticMarkup(
    <ReindexView sha={SHA} from="main" indexedAt="2026-11-08T12:00:00Z" now={NOW} branch="main" state={state} onBranch={() => undefined} onSubmit={() => undefined} {...over} />,
  );
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await resetFakes();
});

describe("the re-index control", () => {
  it("rests on the branch field, the button and the 'Indexed <sha7> from <ref> · <age>' line", () => {
    const html = view({ kind: "idle" });
    expect(html).toContain('value="main"');
    expect(html).toContain("Re-index latest");
    expect(html).toContain("Indexed 0123456 from main · 3 days ago");
    expect(html).not.toContain("disabled");
  });

  it("says Already up to date with the short sha", () => {
    expect(view({ kind: "uptodate", sha: SHA })).toContain("Already up to date · 0123456");
  });

  it("shows the phase and a bar while running, and disables the field and the button", () => {
    const html = view({ kind: "running", status: { state: "running", phase: "analyze", done: 1, total: 4 } });
    expect(html).toContain("Analyzing the code");
    expect(html).toContain('aria-valuenow="25"');
    expect(html).toContain("Indexing</button>");
    expect(html.match(/disabled/g)?.length).toBe(2);
  });

  it("shows an error, such as the rate limit, as an alert", () => {
    const html = view({ kind: "error", message: rateLimitText("the daily indexing limit has been reached", 5400) });
    expect(html).toContain('role="alert"');
    expect(html).toContain("Resets in about 2 h");
  });

  it("leaves the field empty with a placeholder when the ref is unknown, and drops 'from'", () => {
    const html = view({ kind: "idle" }, { branch: "", from: undefined });
    expect(html).toContain('placeholder="default branch"');
    expect(html).toContain("Indexed 0123456 · 3 days ago");
  });

  it("disables the button for a branch name the server would refuse", () => {
    expect(view({ kind: "idle" }, { branch: "a b" })).toContain("disabled");
  });

  it("words the line without a time when the age is unknown", () => {
    expect(indexedLine(SHA, "dev", undefined, NOW)).toBe("Indexed 0123456 from dev");
  });
});

describe("branch helpers", () => {
  it("writes branch links with the slash encoded, and sha links as before", () => {
    expect(hrefHosted("o", "r", undefined, "build/insight-plan")).toBe("#/gh/o/r@build%2Finsight-plan");
    expect(hrefHosted("o", "r", SHA)).toBe(`#/gh/o/r@${SHA}`);
    expect(hrefHosted("o", "r")).toBe("#/gh/o/r");
  });

  it("asks the Worker for a pointer with the key's % escaped once more", () => {
    expect(refPointerUrl("https://s.test/", "o", "r", "main")).toBe("https://s.test/gh/o/r/refs/main.json");
    expect(refPointerUrl("https://s.test/", "o", "r", "build/x")).toBe("https://s.test/gh/o/r/refs/build%252Fx.json");
    expect(refPointerUrl("https://s.test/", "o", "r", "@default")).toBe("https://s.test/gh/o/r/refs/%40default.json");
  });

  it("reads a pointer from this browser's saved indexes, and answers undefined for a branch with none", async () => {
    await seedIndex({ owner: "o", repo: "r", sha: SHA, ref: "main" });
    expect(await readRefPointer("/storage/", "o", "r", "main")).toEqual({ ref: "main", sha: SHA, indexedAt: META.capturedAt });
    expect(await readRefPointer("/storage/", "o", "r", "nope")).toBeUndefined();
  });

  it("carries the wait of a 429 on the request error", async () => {
    useFakeWorkers();
    const pending = requestIndex("o/r", "main").catch((e) => e);
    errorFor(FakeWorker.made[0]!, "rate_limited", "limit", 600);
    const err = await pending;
    expect(err).toBeInstanceOf(IndexRequestError);
    expect(err.retryAfterSeconds).toBe(600);
    expect(rateLimitText("limit", err.retryAfterSeconds)).toBe("limit. Resets in about 10 min.");
    expect(waitText(30)).toBe("30 s");
  });

  it("shows a 1800 second rate-limit wait as about 30 minutes", () => {
    expect(waitText(1800)).toBe("30 min");
    expect(indexErrorText("rate_limited", "o/r", undefined, undefined, 1800)).toMatch(/ Resets in about 30 min\.$/);
    expect(rateLimitText("limit", 1800)).toBe("limit. Resets in about 30 min.");
  });

  it("says Branch not found for a missing ref, and the repo message otherwise", () => {
    expect(indexErrorText("not_found", "o/r", "ref nope was not found in o/r", "nope")).toContain("Branch not found on GitHub");
    expect(indexErrorText("not_found", "o/r", "o/r was not found on GitHub", "nope")).toContain("No public GitHub repository");
  });
});

describe("index failures", () => {
  it.each([
    ["not_found", /No public GitHub repository named o\/r\..*Insight app installed on it/],
    ["auth_required", /^o\/r is private\. Sign in with GitHub to index it\.$/],
    ["too_large", /^o\/r is too large to index in this browser\.$/],
    ["rate_limited", /^Too many GitHub requests from this browser right now\. Signed-out visitors get about 60 GitHub API calls an hour, so wait before trying again\.$/],
    ["worker_failed", /^The indexer stopped before it finished\. Try again\.$/],
    ["worker_unavailable", /^this browser cannot run the indexer \(no Web Worker\)$/],
    ["network", /Could not read the repository from GitHub/],
  ])("says what went wrong for %s", (code, pattern) => {
    const message = code === "worker_unavailable" ? "this browser cannot run the indexer (no Web Worker)" : "the worker's message";
    expect(failureOf(new IndexRunError(code, message), "o/r").text).toMatch(pattern);
  });

  it("shows the message of a code it does not know", () => {
    expect(failureOf(new IndexRunError("mystery", "Something odd happened."), "o/r")).toEqual({ code: "mystery", text: "Something odd happened." });
  });

  it("names the other account for a private index saved by someone else (403)", () => {
    const failure = failureOf(new ApiError(403, OTHER_ACCOUNT), "o/r");
    expect(failure.code).toBe("forbidden");
    expect(failure.text).toBe(OTHER_ACCOUNT);
  });

  it("carries the rate-limit wait of a run error into the text and the failure", () => {
    const failure = failureOf(new IndexRunError("rate_limited", "limit", 5400), "o/r");
    expect(failure.retryAfterSeconds).toBe(5400);
    expect(failure.text).toContain("Resets in about 2 h.");
  });
});
