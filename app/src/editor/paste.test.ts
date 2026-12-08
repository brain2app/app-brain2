import { describe, expect, it } from "vitest";
import { htmlToMarkdown, isRichHtml, plainToMarkdown } from "./paste";

describe("rich paste -> markdown", () => {
  it("keeps nested lists, bold, links", () => {
    const html = `<ul><li><b>Bold</b> item</li><li>Second<ul><li>child with <a href="https://x.dev">link</a></li></ul></li></ul><ol start="3"><li>three</li><li>four</li></ol>`;
    expect(htmlToMarkdown(html)).toBe(
      "- **Bold** item\n- Second\n  - child with [link](https://x.dev)\n\n3. three\n4. four",
    );
  });
  it("rebuilds Slack's flattened nested lists", () => {
    const html =
      `<meta charset="utf-8"><ul data-stringify-type="bulleted-list"><li data-stringify-indent="0" data-stringify-border="0">Top</li></ul>` +
      `<ul data-stringify-type="bulleted-list"><li data-stringify-indent="1" data-stringify-border="0">Nested <code>x</code></li></ul>` +
      `<ul data-stringify-type="bulleted-list"><li data-stringify-indent="0" data-stringify-border="0">Back</li></ul>`;
    expect(htmlToMarkdown(html)).toBe("- Top\n    - Nested `x`\n- Back");
  });
  it("ignores the Google Docs bold wrapper and reads styled spans", () => {
    const html = `<b style="font-weight:normal;" id="docs-internal-guid-1"><p><span style="font-weight:700">Strong</span> and <span style="font-style:italic">soft</span></p></b>`;
    expect(htmlToMarkdown(html)).toBe("**Strong** and *soft*");
  });
  it("task lists, headings and tables", () => {
    expect(htmlToMarkdown(`<h2>Title</h2><ul><li><input type="checkbox" checked> done</li><li><input type="checkbox"> todo</li></ul>`)).toBe(
      "## Title\n\n- [x] done\n- [ ] todo",
    );
    expect(htmlToMarkdown(`<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>`)).toContain("| A | B |");
  });
  it("only converts HTML that carries formatting", () => {
    expect(isRichHtml(`<div><span style="color:#333">plain code</span></div>`)).toBe(false);
    expect(isRichHtml(`<ul><li>x</li></ul>`)).toBe(true);
  });
});

describe("plain paste", () => {
  it("turns unicode bullets into markdown lists and keeps markdown", () => {
    expect(plainToMarkdown("• one\r\n    ◦ two\n◦ three\n**bold** stays\n- dash")).toBe(
      "- one\n    - two\n    - three\n**bold** stays\n- dash",
    );
  });
});
