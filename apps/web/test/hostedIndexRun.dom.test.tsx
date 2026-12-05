// @vitest-environment jsdom
// The hosted index page as a visitor sees it, against the in-browser run: an unsaved commit is indexed here with its progress and
// then opens; a saved one opens with no worker; a failure says why and Try again starts a new run; a page that was left does not
// open the index when its run finishes later.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostedIndexPage } from "../src/pages/HostedIndex";
import { FakeWorker, SHA, doneFor, errorFor, resetFakes, seedIndex, useFakeWorkers } from "./indexFakes";

beforeEach(() => {
  useFakeWorkers();
  window.location.hash = "#/";
});

afterEach(async () => {
  cleanup();
  await resetFakes();
});

describe("hosted index page", () => {
  it("indexes an unsaved commit in this browser, shows its progress, then opens it", async () => {
    render(<HostedIndexPage owner="o" repo="r" sha={SHA} />);
    await waitFor(() => expect(FakeWorker.made.length).toBe(1));
    expect(await screen.findByRole("progressbar", { name: "Indexing progress" })).toBeTruthy();
    await act(async () => doneFor(FakeWorker.made[0]!, { sha: SHA }));
    await waitFor(() => expect(window.location.hash).not.toBe("#/"));
  });

  it("opens a saved index without indexing it again", async () => {
    await seedIndex({ owner: "o", repo: "r", sha: SHA });
    render(<HostedIndexPage owner="o" repo="r" sha={SHA} />);
    await waitFor(() => expect(window.location.hash).not.toBe("#/"));
    expect(FakeWorker.made.length).toBe(0);
  });

  it("says why an index failed, and Try again starts a new run", async () => {
    render(<HostedIndexPage owner="o" repo="r" sha={SHA} />);
    await waitFor(() => expect(FakeWorker.made.length).toBe(1));
    await act(async () => errorFor(FakeWorker.made[0]!, "rate_limited", "limit", 600));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Resets in about 10 min");
    await act(async () => {
      screen.getByRole("button", { name: "Try again" }).click();
    });
    await waitFor(() => expect(FakeWorker.made.length).toBe(2));
  });

  it("does not open the index after the page was left", async () => {
    const { unmount } = render(<HostedIndexPage owner="o" repo="r" sha={SHA} />);
    await waitFor(() => expect(FakeWorker.made.length).toBe(1));
    unmount();
    await act(async () => {
      doneFor(FakeWorker.made[0]!, { sha: SHA });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(window.location.hash).toBe("#/");
  });
});
