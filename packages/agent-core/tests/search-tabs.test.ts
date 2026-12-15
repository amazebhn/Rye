import { describe, expect, test } from "bun:test";
import { composeDraft, composeKeyAction, findQuery, rememberedTab, searchTabs, tabForKey, tabKeyAction } from "../../../apps/web/src/components/shell/searchTabs";

const tabs = searchTabs({ notes: true });
const field = (value: string, start: number | null = value.length, end: number | null = start) => ({ value, selectionStart: start, selectionEnd: end });

describe("search dialog type tabs", () => {
  test("All first, then each kind; Notes only where notes can be opened", () => {
    expect(tabs.map((t) => t.id)).toEqual(["all", "chats", "notes", "tasks", "boards", "agents"]);
    expect(searchTabs({ notes: false }).map((t) => t.id)).toEqual(["all", "chats", "tasks", "boards", "agents"]);
  });

  test("an empty field: the arrows always change the type, stopping at the ends", () => {
    expect(tabForKey(tabs, "all", { key: "ArrowRight" }, field(""))).toBe("chats");
    expect(tabForKey(tabs, "chats", { key: "ArrowLeft" }, field(""))).toBe("all");
    expect(tabForKey(tabs, "all", { key: "ArrowLeft" }, field(""))).toBeNull();
    expect(tabForKey(tabs, "agents", { key: "ArrowRight" }, field(""))).toBeNull();
  });

  test("with text, only at that edge of it and with nothing selected", () => {
    expect(tabForKey(tabs, "chats", { key: "ArrowRight" }, field("invoice"))).toBe("notes");
    expect(tabForKey(tabs, "chats", { key: "ArrowLeft" }, field("invoice", 0))).toBe("all");
    // The caret in the middle, or at the other edge: the field's own arrow.
    expect(tabForKey(tabs, "chats", { key: "ArrowRight" }, field("invoice", 3))).toBeNull();
    expect(tabForKey(tabs, "chats", { key: "ArrowLeft" }, field("invoice"))).toBeNull();
    expect(tabForKey(tabs, "chats", { key: "ArrowRight" }, field("invoice", 0))).toBeNull();
    // A selection reaching the edge collapses first, as a field does.
    expect(tabForKey(tabs, "chats", { key: "ArrowRight" }, field("invoice", 2, 7))).toBeNull();
    expect(tabForKey(tabs, "chats", { key: "ArrowLeft" }, field("invoice", 0, 7))).toBeNull();
  });

  test("modifiers, compositions and other keys are left to the field", () => {
    for (const mod of ["shiftKey", "altKey", "metaKey", "ctrlKey", "isComposing"] as const) {
      expect(tabForKey(tabs, "all", { key: "ArrowRight", [mod]: true }, field(""))).toBeNull();
    }
    expect(tabForKey(tabs, "all", { key: "ArrowDown" }, field(""))).toBeNull();
    expect(tabForKey(tabs, "all", { key: "l" }, field(""))).toBeNull();
    expect(tabForKey(tabs, "all", { key: "ArrowRight" }, field("x", null))).toBeNull();
  });

  test("the remembered tab is used only when it is offered", () => {
    expect(rememberedTab(tabs, "tasks")).toBe("tasks");
    expect(rememberedTab(searchTabs({ notes: false }), "notes")).toBe("all");
    expect(rememberedTab(tabs, null)).toBe("all");
    expect(rememberedTab(tabs, "nonsense")).toBe("all");
  });

  test("Tab alone composes; Shift+Tab stays; Tab with ⌘, Ctrl or ⌥ is left to the browser", () => {
    expect(tabKeyAction({ key: "Tab" })).toBe("compose");
    expect(tabKeyAction({ key: "Tab", shiftKey: true })).toBe("stay");
    for (const mod of ["metaKey", "ctrlKey", "altKey"] as const) {
      expect(tabKeyAction({ key: "Tab", [mod]: true })).toBeNull();
      expect(tabKeyAction({ key: "Tab", shiftKey: true, [mod]: true })).toBeNull();
    }
    // An IME composition's Tab is the composition's.
    expect(tabKeyAction({ key: "Tab", isComposing: true })).toBeNull();
    for (const key of ["Enter", "ArrowRight", "Escape", "t"]) expect(tabKeyAction({ key })).toBeNull();
  });

  test("in the composer, Escape and Shift+Tab from the message field go back to the search", () => {
    expect(composeKeyAction({ key: "Escape" }, { inField: true })).toBe("back");
    expect(composeKeyAction({ key: "Escape" }, { inField: false })).toBe("back");
    expect(composeKeyAction({ key: "Tab", shiftKey: true }, { inField: true })).toBe("back");
    // From a button, Shift+Tab steps back through the dialog; plain Tab is always the composer's.
    expect(composeKeyAction({ key: "Tab", shiftKey: true }, { inField: false })).toBeNull();
    expect(composeKeyAction({ key: "Tab" }, { inField: true })).toBeNull();
    // A menu that took the key (the "/" list's Escape), an IME composition, a modifier: not back.
    expect(composeKeyAction({ key: "Escape" }, { inField: true, taken: true })).toBeNull();
    expect(composeKeyAction({ key: "Escape", isComposing: true }, { inField: true })).toBeNull();
    for (const mod of ["metaKey", "ctrlKey", "altKey"] as const) {
      expect(composeKeyAction({ key: "Tab", shiftKey: true, [mod]: true }, { inField: true })).toBeNull();
    }
    for (const key of ["Enter", "ArrowLeft", "ArrowUp", "a"]) expect(composeKeyAction({ key }, { inField: true })).toBeNull();
  });

  test("Tab carries the query in, but never over what was written in the composer", () => {
    expect(composeDraft("invoice", "", null)).toBe("invoice");
    // Still what an earlier Tab carried: the new query replaces it.
    expect(composeDraft("invoice march", "invoice", "invoice")).toBe("invoice march");
    // Written on since: kept.
    expect(composeDraft("refund", "invoice from march, please summarise", "invoice")).toBe("invoice from march, please summarise");
    expect(composeDraft("", "draft", null)).toBe("draft");
  });

  test("a result opens its find bar on the query without a phrase's quotes", () => {
    expect(findQuery("invoice")).toBe("invoice");
    expect(findQuery('  "wire fee"  ')).toBe("wire fee");
    expect(findQuery('"late" invoice')).toBe("late invoice");
    expect(findQuery('""')).toBe("");
  });
});
