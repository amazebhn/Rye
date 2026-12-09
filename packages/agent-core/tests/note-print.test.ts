// What a note prints as (apps/web/src/components/notes/noteForPrint.ts): its Markdown without front matter, with
// Obsidian's wikilinks and highlights made into elements, and code left exactly as written.
import { describe, expect, test } from "bun:test";
import {
  printableNote,
  remarkNoteSyntax,
  splitNoteInline,
  wikiLinkText,
  type MdNode,
} from "../../../apps/web/src/components/notes/noteForPrint";

describe("printableNote", () => {
  test("drops the front matter and the line break after it", () => {
    expect(printableNote("---\ntitle: Q1\ntags: [a]\n---\n# Heading\nText")).toBe("# Heading\nText");
  });
  test("leaves a note without front matter alone", () => {
    expect(printableNote("# Heading\n\n---\nafter a rule")).toBe("# Heading\n\n---\nafter a rule");
  });
  test("an opening --- never closed is a rule, not front matter", () => {
    expect(printableNote("---\nnot closed\ntext")).toBe("---\nnot closed\ntext");
  });
});

describe("wikiLinkText", () => {
  test("reads as the shown text, else the note and heading", () => {
    expect(wikiLinkText("Finance")).toBe("Finance");
    expect(wikiLinkText("Finance#Budget")).toBe("Finance › Budget");
    expect(wikiLinkText("Finance#Budget|the budget")).toBe("the budget");
    expect(wikiLinkText("folder/Note")).toBe("folder/Note");
  });
});

describe("splitNoteInline", () => {
  test("plain text stays one node", () => {
    expect(splitNoteInline("nothing special [here]")).toEqual([{ type: "text", value: "nothing special [here]" }]);
  });
  test("wikilinks, embeds and highlights become their own nodes, in order", () => {
    const nodes = splitNoteInline("See [[Finance|money]], ![[chart.png]] and ==this== now");
    expect(nodes.map((n) => n.type)).toEqual(["text", "noteLink", "text", "noteLink", "text", "noteHighlight", "text"]);
    expect(nodes[1].children?.[0].value).toBe("money");
    expect(nodes[1].data?.hProperties?.className).toEqual(["note-print-link"]);
    expect(nodes[3].data?.hProperties?.className).toEqual(["note-print-embed"]);
    expect(nodes[5].data?.hName).toBe("mark");
    expect(nodes[5].children?.[0].value).toBe("this");
    expect(nodes[6].value).toBe(" now");
  });
});

describe("remarkNoteSyntax", () => {
  const tree = (): MdNode => ({
    type: "root",
    children: [
      { type: "paragraph", children: [{ type: "text", value: "a [[Note]] b" }, { type: "inlineCode", value: "[[kept]]" }] },
      { type: "code", value: "==kept== [[kept]]" },
      { type: "link", children: [{ type: "text", value: "[[in a link]]" }] },
    ],
  });
  test("rewrites prose and never code or a link's text", () => {
    const root = tree();
    remarkNoteSyntax()(root);
    const [para, code, link] = root.children!;
    expect(para.children!.map((n) => n.type)).toEqual(["text", "noteLink", "text", "inlineCode"]);
    expect(para.children![3].value).toBe("[[kept]]");
    expect(code.value).toBe("==kept== [[kept]]");
    expect(link.children).toEqual([{ type: "text", value: "[[in a link]]" }]);
  });
});
