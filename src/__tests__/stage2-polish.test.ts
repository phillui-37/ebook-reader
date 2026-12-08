import test from "node:test";
import assert from "node:assert/strict";
import { parseEpubCfiSpineIndex } from "../epub-cfi.ts";
import { mockInvoke } from "../mock.ts";
import { BookPaginationModel, groupWorksBySeries, resolvePairedImageSpread } from "../pagination.ts";
import { inferProviderFromUrl } from "../presets.ts";
import type { BootstrapState, WorkSummary } from "../types.ts";

test("book pagination includes image sections and remains continuous", () => {
  const model = new BookPaginationModel([
    { index: 0, charCount: 0, isImageOnly: true },
    ...[1, 2, 3, 4].map((index) => ({ index, charCount: 0, isImageOnly: true })),
    { index: 5, charCount: 2600, isImageOnly: false },
    { index: 6, charCount: 1200, isImageOnly: false },
  ]);
  assert.equal(model.pagesForItem(0), 1);
  assert.equal(model.getBookPageRange(0, 1, 1).bookStartPage, 1);
  assert.equal(model.getBookPageRange(2, 1, 2).bookStartPage, 3);
  assert.equal(model.getBookPageRange(2, 1, 2).bookEndPage, 4);
  assert.equal(model.getBookPageRange(5, 1, 1).bookStartPage, 6);

  model.recordMeasuredPages(5, 8);
  assert.equal(model.pagesForItem(5), 8);
  const preceding = model.getBookPageRange(5, 8, 1).bookEndPage;
  assert.equal(model.getBookPageRange(6, 1, 1).bookStartPage, preceding + 1);
  assert.equal(model.getBookPageRange(6, 1, 1).bookTotalPages, 17);

  model.resetMeasurements();
  assert.equal(model.measuredPages.size, 0);
});

test("paired image spreads pair page-spread-right with page-spread-left", () => {
  const spine = [
    { index: 0, isImageOnly: true, spreadProperty: "page-spread-left" },
    { index: 1, isImageOnly: true, spreadProperty: "page-spread-left" },
    { index: 2, isImageOnly: true, spreadProperty: "page-spread-right" },
    { index: 3, isImageOnly: true, spreadProperty: "page-spread-left" },
    { index: 4, isImageOnly: true, spreadProperty: "page-spread-right" },
    { index: 5, isImageOnly: false, spreadProperty: null },
  ];
  assert.deepEqual(resolvePairedImageSpread(spine, 0, true), [0]);
  assert.deepEqual(resolvePairedImageSpread(spine, 2, true), [2, 3]);
  assert.deepEqual(resolvePairedImageSpread(spine, 3, true), [2, 3]);
  assert.deepEqual(resolvePairedImageSpread(spine, 4, true), [4]);
  assert.deepEqual(resolvePairedImageSpread(spine, 2, false), [2]);
});

test("series grouping naturally sorts numeric volumes", () => {
  const works = [10, 3, 1, 2].map((volumeNumber) => ({
    workId: String(volumeNumber),
    title: `Saga ${volumeNumber}`,
    author: "Author",
    status: "unread" as const,
    editions: [],
    seriesName: "Saga",
    volumeNumber: String(volumeNumber),
  })) as WorkSummary[];
  const grouped = groupWorksBySeries(works);
  assert.equal(grouped.length, 1);
  assert.deepEqual(
    grouped[0]!.works.map((work) => work.volumeNumber),
    ["1", "2", "3", "10"],
  );
});

test("linovelib mirror resolves to bilinovel and CFI spine index parses cleanly", () => {
  assert.equal(inferProviderFromUrl("https://tw.linovelib.com/novel/2600/100948.html"), "bilinovel");
  assert.equal(parseEpubCfiSpineIndex("epubcfi(/6/16!/4/4/2/2/2[toc-001]/1:0)"), 7);
  assert.equal(parseEpubCfiSpineIndex("invalid"), null);
});

test("mock update_work_details trims metadata, updates optional status, clears blank optional fields, and rejects invalid input", async () => {
  const boot = (await mockInvoke("get_bootstrap_state", undefined)) as BootstrapState;
  const original = boot.works[0]!;

  try {
    const updated = (await mockInvoke("update_work_details", {
      workId: original.workId,
      title: "  修訂書名  ",
      author: "  修訂作者  ",
      seriesName: "  測試系列  ",
      volumeNumber: " 2 ",
      status: "read",
    })) as WorkSummary[];
    const match = updated.find((work) => work.workId === original.workId)!;
    assert.equal(match.title, "修訂書名");
    assert.equal(match.author, "修訂作者");
    assert.equal(match.seriesName, "測試系列");
    assert.equal(match.volumeNumber, "2");
    assert.equal(match.status, "read");

    await assert.rejects(
      mockInvoke("update_work_details", {
        workId: original.workId,
        title: "   ",
        author: "",
        seriesName: "",
        volumeNumber: "",
      }),
      /blank/i,
    );
    await assert.rejects(
      mockInvoke("update_work_details", {
        workId: "missing-work-id",
        title: "Valid",
        author: "",
        seriesName: "",
        volumeNumber: "",
      }),
      /找不到作品/,
    );
    await assert.rejects(
      mockInvoke("update_work_details", {
        workId: original.workId,
        title: "Valid",
        author: "",
        seriesName: "",
        volumeNumber: "",
        status: "invalid-status",
      }),
      /Invalid enum value/,
    );

    const cleared = (await mockInvoke("update_work_details", {
      workId: original.workId,
      title: "修訂書名",
      author: " ",
      seriesName: " ",
      volumeNumber: " ",
    })) as WorkSummary[];
    const afterClear = cleared.find((work) => work.workId === original.workId)!;
    assert.equal(afterClear.author, "");
    assert.equal(afterClear.seriesName, null);
    assert.equal(afterClear.volumeNumber, null);
    assert.equal(afterClear.status, "read");
  } finally {
    await mockInvoke("update_work_details", {
      workId: original.workId,
      title: original.title,
      author: original.author,
      seriesName: original.seriesName ?? "",
      volumeNumber: original.volumeNumber ?? "",
      status: original.status,
    });
  }
});
