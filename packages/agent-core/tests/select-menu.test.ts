import { describe, expect, test } from "bun:test";
import {
  filterOptions,
  firstMatch,
  hasFindField,
  selectRows,
  triggerText,
  typeAheadIndex,
  type SelectOption,
} from "../../../apps/web/src/components/shared/selectOptions";

// Time zones as Settings → Profile lists them: the city under its region, the full name on the trigger.
const zone = (z: string): SelectOption => {
  const slash = z.indexOf("/");
  return { value: z, label: z.slice(slash + 1).replace(/_/g, " "), triggerLabel: z.replace(/_/g, " "), group: z.slice(0, slash), keywords: z };
};
const zones: SelectOption[] = [
  { value: "", label: "Automatic (Europe/London)" },
  ...["America/Los_Angeles", "America/New_York", "America/Newfoundland" /* not canonical, but a good near miss */, "Asia/Tokyo", "Europe/Berlin", "Europe/London", "Europe/Paris", "Pacific/Auckland"].map(zone),
];
const values = (o: SelectOption[]) => o.map((x) => x.value);

describe("the find field", () => {
  test("only past ten options", () => {
    expect(hasFindField(10)).toBe(false);
    expect(hasFindField(11)).toBe(true);
    expect(hasFindField(4, 3)).toBe(true);
  });

  test("an empty query keeps every option in order", () => {
    expect(values(filterOptions(zones, ""))).toEqual(values(zones));
    expect(values(filterOptions(zones, "   "))).toEqual(values(zones));
  });

  test("matches the label, the trigger's text, the group and the keywords, case aside", () => {
    expect(values(filterOptions(zones, "TOKYO"))).toEqual(["Asia/Tokyo"]);
    // "Automatic (Europe/London)" names Europe too.
    expect(values(filterOptions(zones, "europe"))).toEqual(["", "Europe/Berlin", "Europe/London", "Europe/Paris"]);
    expect(values(filterOptions(zones, "america/new"))).toEqual(["America/New_York", "America/Newfoundland"]);
  });

  test("an underscore is a space, and every word must match", () => {
    expect(values(filterOptions(zones, "new york"))).toEqual(["America/New_York"]);
    expect(values(filterOptions(zones, "new_york"))).toEqual(["America/New_York"]);
    expect(values(filterOptions(zones, "los angeles"))).toEqual(["America/Los_Angeles"]);
    expect(values(filterOptions(zones, "tokyo paris"))).toEqual([]);
  });

  test("options with a word starting with the query come before ones that merely contain it", () => {
    // Both start a word with "lon", so the list's order holds.
    expect(values(filterOptions(zones, "lon"))).toEqual(["", "Europe/London"]);
    const list: SelectOption[] = [
      { value: "a", label: "Salmon" },
      { value: "b", label: "Monday" },
      { value: "c", label: "Lemon tart" },
    ];
    expect(values(filterOptions(list, "mon"))).toEqual(["b", "a", "c"]);
  });

  test("Enter picks the first option kept that isn't disabled", () => {
    const list: SelectOption[] = [
      { value: "a", label: "Alpha", disabled: true, reason: "Not installed" },
      { value: "b", label: "Alphabet" },
    ];
    expect(firstMatch(filterOptions(list, "alp"))?.value).toBe("b");
    expect(firstMatch(filterOptions(list, "zzz"))).toBeNull();
  });
});

describe("type-ahead", () => {
  const voices = ["Heart", "Bella", "Nicole", "Bianca", "Brian", "Sarah"].map((label) => ({ label }));

  test("a letter jumps to the next option starting with it, wrapping", () => {
    expect(typeAheadIndex(voices, "b", -1)).toBe(1);
    expect(typeAheadIndex(voices, "b", 1)).toBe(3);
    expect(typeAheadIndex(voices, "b", 4)).toBe(1);
    expect(typeAheadIndex(voices, "S", 0)).toBe(5);
  });

  test("the same letter typed again steps through those options", () => {
    expect(typeAheadIndex(voices, "bb", 1)).toBe(3);
    expect(typeAheadIndex(voices, "bbb", 3)).toBe(4);
  });

  test("more letters narrow from where it is, staying on a row that still matches", () => {
    expect(typeAheadIndex(voices, "bi", 1)).toBe(3);
    expect(typeAheadIndex(voices, "bri", 3)).toBe(4);
    expect(typeAheadIndex(voices, "bia", 3)).toBe(3);
  });

  test("skips disabled options; nothing found is -1", () => {
    const list = [{ label: "Bella", disabled: true }, { label: "Bianca" }];
    expect(typeAheadIndex(list, "b", -1)).toBe(1);
    expect(typeAheadIndex(list, "z", -1)).toBe(-1);
    expect(typeAheadIndex([], "a", -1)).toBe(-1);
    expect(typeAheadIndex(list, "", 0)).toBe(-1);
  });
});

describe("rows", () => {
  test("a heading where the group changes, a rule before a separated option", () => {
    const rows = selectRows([
      { value: "", label: "Auto" },
      { value: "a", label: "A", group: "Copilot" },
      { value: "b", label: "B", group: "Copilot" },
      { value: "c", label: "C", group: "Ollama" },
      { value: "x", label: "Other model…", separated: true },
    ]);
    expect(rows.map((r) => (r.kind === "option" ? r.option.value : r.kind === "heading" ? `# ${r.label}` : "---"))).toEqual([
      "",
      "# Copilot",
      "a",
      "b",
      "# Ollama",
      "c",
      "---",
      "x",
    ]);
  });

  test("no rule before a separated option that comes first", () => {
    expect(selectRows([{ value: "x", label: "Other", separated: true }]).map((r) => r.kind)).toEqual(["option"]);
  });

  test("the trigger's text", () => {
    expect(triggerText(zones, "Europe/London")).toBe("Europe/London");
    expect(triggerText(zones, "")).toBe("Automatic (Europe/London)");
    // A value none of the options has (a zone saved on another computer) shows as itself.
    expect(triggerText(zones, "Mars/Olympus")).toBe("Mars/Olympus");
  });
});
