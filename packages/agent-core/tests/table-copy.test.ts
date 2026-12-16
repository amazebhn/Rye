import { describe, expect, test } from "bun:test";
import {
  cellText,
  copyTableLabel,
  isTableCopyFormat,
  rowsOf,
  tableText,
  uniqueColumnNames,
} from "../../../apps/web/src/utils/tableCopy";

const columns = ["name", "note", "total"];
const rows: unknown[][] = [
  ["Ann", 'says "hi", then\nleaves', 10.5],
  ["Bob", "a|b\tc", null],
  ["=1+1", "-3", -3],
  ["@cmd", "+x", undefined],
];

describe("tableText: tab-separated", () => {
  test("quotes cells with tabs, quotes or line breaks; null is empty", () => {
    expect(tableText("tsv", columns, rows)).toBe(
      [
        "name\tnote\ttotal",
        'Ann\t"says ""hi"", then\nleaves"\t10.5',
        'Bob\t"a|b\tc"\t',
        "'=1+1\t-3\t-3",
        "'@cmd\t'+x\t",
      ].join("\n"),
    );
  });

  test("a comma or pipe alone needs no quotes", () => {
    expect(tableText("tsv", ["a"], [["x, y | z"]])).toBe("a\nx, y | z");
  });
});

describe("tableText: CSV", () => {
  test("RFC 4180: CRLF, quoted fields with commas, quotes and line breaks, quotes doubled", () => {
    expect(tableText("csv", columns, rows)).toBe(
      [
        "name,note,total",
        'Ann,"says ""hi"", then\nleaves",10.5',
        "Bob,a|b\tc,",
        "'=1+1,-3,-3",
        "'@cmd,'+x,",
        "",
      ].join("\r\n"),
    );
  });

  test("numbers, negative or not, are never marked as text", () => {
    expect(tableText("csv", ["n"], [["-1.5"], ["+2"], ["-1e3"], ["-x"]])).toBe("n\r\n-1.5\r\n+2\r\n-1e3\r\n'-x\r\n");
  });
});

describe("tableText: Markdown", () => {
  test("pipes and backslashes escaped, line breaks as <br>, null empty", () => {
    expect(tableText("markdown", columns, rows)).toBe(
      [
        "| name | note | total |",
        "| --- | --- | --- |",
        '| Ann | says "hi", then<br>leaves | 10.5 |',
        "| Bob | a\\|b\tc |  |",
        "| =1+1 | -3 | -3 |",
        "| @cmd | +x |  |",
      ].join("\n"),
    );
    expect(tableText("markdown", ["path"], [["C:\\temp"]])).toBe("| path |\n| --- |\n| C:\\\\temp |");
  });

  test("short rows are padded to the widest", () => {
    expect(tableText("markdown", ["a", "b"], [["1"]])).toBe("| a | b |\n| --- | --- |\n| 1 |  |");
  });

  test("no columns gives nothing", () => {
    expect(tableText("markdown", [], [])).toBe("");
  });
});

describe("tableText: JSON", () => {
  test("an array of objects keeping each value's type; null and undefined are null", () => {
    expect(JSON.parse(tableText("json", columns, rows))).toEqual([
      { name: "Ann", note: 'says "hi", then\nleaves', total: 10.5 },
      { name: "Bob", note: "a|b\tc", total: null },
      { name: "=1+1", note: "-3", total: -3 },
      { name: "@cmd", note: "+x", total: null },
    ]);
  });

  test("blank and repeated column names become unique keys", () => {
    expect(JSON.parse(tableText("json", ["a", "", "a"], [[1, 2, 3]]))).toEqual([{ a: 1, "Column 2": 2, "a (2)": 3 }]);
  });

  test("dates as ISO, big integers as text, objects kept", () => {
    const at = new Date("2026-12-01T10:00:00Z");
    expect(JSON.parse(tableText("json", ["at", "n", "o"], [[at, 12345678901234567890n, { k: [1] }]]))).toEqual([
      { at: "2026-12-01T10:00:00.000Z", n: "12345678901234567890", o: { k: [1] } },
    ]);
  });
});

describe("helpers", () => {
  test("cellText", () => {
    expect(cellText(null)).toBe("");
    expect(cellText(undefined)).toBe("");
    expect(cellText(0)).toBe("0");
    expect(cellText(false)).toBe("false");
    expect(cellText({ a: 1 })).toBe('{"a":1}');
    expect(cellText(new Date("2026-01-02T03:04:05Z"))).toBe("2026-01-02T03:04:05.000Z");
  });

  test("objects in cells are JSON in the text formats", () => {
    expect(tableText("csv", ["o"], [[{ a: 1, b: "x" }]])).toBe('o\r\n"{""a"":1,""b"":""x""}"\r\n');
  });

  test("rowsOf keeps the columns' order and leaves missing values undefined", () => {
    expect(rowsOf(["b", "a"], [{ a: 1, b: 2 }, { a: 3 }])).toEqual([[2, 1], [undefined, 3]]);
  });

  test("uniqueColumnNames", () => {
    expect(uniqueColumnNames(["x", " ", "x", "x"])).toEqual(["x", "Column 2", "x (2)", "x (3)"]);
  });

  test("labels and format names", () => {
    expect(copyTableLabel("tsv")).toBe("Copy as tab-separated");
    expect(copyTableLabel("csv")).toBe("Copy as CSV");
    expect(isTableCopyFormat("json")).toBe(true);
    expect(isTableCopyFormat("xlsx")).toBe(false);
    expect(isTableCopyFormat(null)).toBe(false);
  });
});
