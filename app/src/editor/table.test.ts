import { describe, expect, it } from "vitest";
import {
  addColumn,
  addRow,
  cellRange,
  clampRange,
  cleanCell,
  clearRange,
  gridToHtml,
  gridToTsv,
  parseClipboardGrid,
  parseHtmlTable,
  parseMarkdownGrid,
  parseRow,
  parseTable,
  parseTsv,
  pasteGrid,
  serializeTable,
  sliceRange,
} from "./table";

describe("markdown tables", () => {
  it("parses rows with escaped pipes and code", () => {
    expect(parseRow("| a | b \\| c | `x|y` |")).toEqual(["a", "b \\| c", "`x|y`"]);
    expect(parseRow("a|b")).toEqual(["a", "b"]);
  });

  it("round-trips a table, keeping alignment", () => {
    const src = "| Name | Qty | Note |\n|:--|--:|:-:|\n| apple | 3 | ok |\n| kiwi | 12 |";
    const m = parseTable(src);
    expect(m.align).toEqual(["left", "right", "center"]);
    expect(m.rows[1]).toEqual(["kiwi", "12", ""]);
    const out = serializeTable(m);
    expect(out).toBe(
      "| Name  | Qty | Note |\n| :---- | --: | :--: |\n| apple |   3 |  ok  |\n| kiwi  |  12 |      |",
    );
    expect(parseTable(out)).toEqual(m);
  });

  it("adds rows and columns", () => {
    const m = addColumn(addRow(parseTable("| a |\n| --- |")));
    expect(serializeTable(m)).toBe("| a   |     |\n| --- | --- |\n|     |     |");
  });

  it("escapes pipes and newlines typed into a cell", () => {
    expect(cleanCell("a|b\nc")).toBe("a\\|b<br>c");
    expect(cleanCell("a\\|b")).toBe("a\\|b");
  });
});

describe("table cell ranges, copy and paste", () => {
  const src = "| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | x \\| y | 6 |";
  const m = parseTable(src);

  it("normalises and clamps ranges", () => {
    expect(cellRange({ r: 1, c: 2 }, { r: -1, c: 0 })).toEqual({ r0: -1, c0: 0, r1: 1, c1: 2 });
    expect(clampRange(m, { r0: -1, c0: 1, r1: 9, c1: 9 })).toEqual({ r0: -1, c0: 1, r1: 1, c1: 2 });
  });

  it("slices a range including the header", () => {
    expect(sliceRange(m, cellRange({ r: -1, c: 1 }, { r: 1, c: 2 }))).toEqual([
      ["B", "C"],
      ["2", "3"],
      ["x \\| y", "6"],
    ]);
  });

  it("clears a range", () => {
    const out = clearRange(m, cellRange({ r: 0, c: 0 }, { r: 1, c: 1 }));
    expect(out.rows).toEqual([["", "", "3"], ["", "", "6"]]);
    expect(out.header).toEqual(["A", "B", "C"]);
  });

  it("copies as TSV and HTML with pipes unescaped and line breaks kept", () => {
    const grid = [["a", "x \\| y"], ["l1<br>l2", 'say "hi"']];
    expect(gridToTsv(grid)).toBe('a\tx | y\n"l1\nl2"\t"say ""hi"""');
    expect(gridToHtml(grid)).toBe(
      "<table><tbody><tr><td>a</td><td>x | y</td></tr><tr><td>l1<br>l2</td><td>say &quot;hi&quot;</td></tr></tbody></table>",
    );
  });

  it("round-trips TSV", () => {
    const grid = [["a", "b|c"], ["l1\nl2", 'q"q'], ["", "end"]];
    expect(parseTsv(gridToTsv(grid))).toEqual(grid);
    expect(parseTsv("a\tb\r\nc\td\r\n")).toEqual([["a", "b"], ["c", "d"]]);
    expect(parseTsv('"unterminated\tb')).toEqual([['"unterminated', "b"]]);
  });

  it("parses spreadsheet / web HTML tables", () => {
    const html =
      '<google-sheets-html-origin><style>td{}</style><table><tbody><tr><td colspan="2">wide</td><td>&lt;b&gt; &amp;</td></tr>' +
      "<tr><th>one<br>two</th><td><p>p1</p><p>p2</p></td><td>\n  spaced   out\n</td></tr></tbody></table>";
    expect(parseHtmlTable(html)).toEqual([
      ["wide", "", "<b> &"],
      ["one\ntwo", "p1\np2", "spaced out"],
    ]);
    expect(parseHtmlTable("<p>no table</p>")).toBeNull();
  });

  it("recognises markdown tables", () => {
    expect(parseMarkdownGrid("| h1 | h2 |\n|---|:-:|\n| a | b \\| c |")).toEqual([["h1", "h2"], ["a", "b \\| c"]]);
    expect(parseMarkdownGrid("a | b\nc | d")).toBeNull();
  });

  it("picks the best clipboard format", () => {
    expect(parseClipboardGrid({ cells: JSON.stringify([["**a**", "b \\| c"]]), text: "ignored" })).toEqual([["**a**", "b \\| c"]]);
    expect(parseClipboardGrid({ cells: "{bad", text: "a\tb" })).toEqual([["a", "b"]]);
    expect(parseClipboardGrid({ text: "| a | b |\n| - | - |\n| 1 | 2 |" })).toEqual([["a", "b"], ["1", "2"]]);
    expect(parseClipboardGrid({ text: "x\ty\n1\t2", html: "<table><tr><td>z</td></tr></table>" })).toEqual([["x", "y"], ["1", "2"]]);
    expect(parseClipboardGrid({ text: "x y", html: "<table><tr><td>x</td><td>y</td></tr></table>" })).toEqual([["x", "y"]]);
    // Plain text is a normal in-cell paste, unless several cells are selected.
    expect(parseClipboardGrid({ text: "line one\nline two" })).toBeNull();
    expect(parseClipboardGrid({ text: "just text", html: "<table><tr><td>just text</td></tr></table>" })).toBeNull();
    expect(parseClipboardGrid({ text: "line one\nline two" }, true)).toEqual([["line one"], ["line two"]]);
    expect(parseClipboardGrid({})).toBeNull();
  });

  it("pastes a grid from the anchor, growing rows and columns, escaping pipes", () => {
    const { model, range } = pasteGrid(m, { r: 1, c: 2 }, [["p|q", "new"], ["l1\nl2", ""], ["z", "w"]]);
    expect(range).toEqual({ r0: 1, c0: 2, r1: 3, c1: 3 });
    expect(model.header).toEqual(["A", "B", "C", ""]);
    expect(model.align).toHaveLength(4);
    expect(model.rows).toEqual([
      ["1", "2", "3", ""],
      ["4", "x \\| y", "p\\|q", "new"],
      ["", "", "l1<br>l2", ""],
      ["", "", "z", "w"],
    ]);
    const out = serializeTable(model);
    expect(parseTable(out)).toEqual(model);
  });

  it("pastes over the header and fills a selection with a single value", () => {
    expect(pasteGrid(m, { r: -1, c: 0 }, [["H1", "H2"]]).model.header).toEqual(["H1", "H2", "C"]);
    const { model, range } = pasteGrid(m, { r: 0, c: 0 }, [["0"]], cellRange({ r: 0, c: 1 }, { r: 1, c: 2 }));
    expect(range).toEqual({ r0: 0, c0: 1, r1: 1, c1: 2 });
    expect(model.rows).toEqual([["1", "0", "0"], ["4", "0", "0"]]);
    expect(pasteGrid(m, { r: 0, c: 0 }, []).model).toBe(m);
  });

  it("copy then paste into another table keeps the markdown", () => {
    const grid = sliceRange(m, cellRange({ r: 0, c: 0 }, { r: 1, c: 1 }));
    const back = parseClipboardGrid({ cells: JSON.stringify(grid), text: gridToTsv(grid) })!;
    const target = parseTable("| x |\n| - |");
    const { model } = pasteGrid(target, { r: 0, c: 0 }, back);
    expect(serializeTable(model)).toBe("| x   |        |\n| --- | ------ |\n| 1   | 2      |\n| 4   | x \\| y |");
    // The TSV alone (pasted from another app) gives the same table.
    expect(pasteGrid(target, { r: 0, c: 0 }, parseClipboardGrid({ text: gridToTsv(grid) })!).model).toEqual(model);
  });
});
