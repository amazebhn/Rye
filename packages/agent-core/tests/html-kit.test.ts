import { describe, expect, test } from "bun:test";
import { expandHtmlKit, REPORT_CSS, themeScript, usesHtmlKit } from "../src/artifacts/html-kit.js";
import { artifactTools, WRITE_ARTIFACT_TOOL_NAME } from "../src/tools/artifacts.js";
import { guideTools, readGuide } from "../src/tools/guides.js";

// A stand-in for the library, with the "$&" a string replacement would mangle.
const lib = () => `window.Chart=function(){/* "$&" $1 */};`;
const expand = (html: string) => expandHtmlKit(html, { chartJs: lib });

describe("the report kit for HTML files", () => {
  test("the stylesheet tag becomes an inline style, whatever its attribute order or quotes", () => {
    for (const tag of [
      `<link rel="stylesheet" href="rye:report.css">`,
      `<link href='rye:report.css' rel='stylesheet' />`,
      `<LINK REL="stylesheet" HREF="rye:report.css">`,
    ]) {
      const out = expand(`<html><head>${tag}</head><body><h1>x</h1></body></html>`);
      expect(out).not.toContain("rye:report.css");
      expect(out).toContain(`<style data-rye="report.css">`);
      expect(out).toContain("--c8:");
    }
  });

  test("the chart tag becomes the library and its defaults, text intact", () => {
    const out = expand(`<head><script src="rye:chart.js"></script></head>`);
    expect(out).toContain(`<script data-rye="chart.js">${lib()}</script>`);
    expect(out).toContain(`data-rye="chart-defaults"`);
    expect(out).not.toContain("rye:chart.js");
  });

  test("Chart.js from a CDN is swapped too, since the sandbox would block it", () => {
    for (const src of [
      "https://cdn.jsdelivr.net/npm/chart.js",
      "https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js",
      "https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js",
      "https://unpkg.com/chart.js@4",
      "https://cdn.jsdelivr.net/npm/chart.js@2.9.4/dist/Chart.min.js",
    ]) {
      const out = expand(`<script src="${src}"></script><script>new Chart(c, {})</script>`);
      expect(out).not.toContain(src);
      expect(out).toContain(`data-rye="chart.js"`);
      expect(out).toContain("new Chart(c, {})");
    }
  });

  test("other scripts and stylesheets are left alone", () => {
    const html =
      `<link rel="stylesheet" href="https://example.com/a.css"><script src="https://cdn.example.com/d3.min.js"></script>` +
      `<script src="https://cdn.jsdelivr.net/npm/chartjs-plugin-datalabels"></script><script src="https://cdn.example.com/echarts.min.js"></script>` +
      `<script>const chart = "chart.js";</script>`;
    expect(expand(html)).toBe(html);
    expect(usesHtmlKit(html)).toBe(false);
  });

  test("each part goes in once, where its first tag was", () => {
    const out = expand(
      `<link rel="stylesheet" href="rye:report.css"><link rel="stylesheet" href="rye:report.css">` +
        `<script src="rye:chart.js"></script><p>mid</p><script src="https://cdn.jsdelivr.net/npm/chart.js"></script>`,
    );
    expect(out.split(`data-rye="report.css"`).length - 1).toBe(1);
    expect(out.split(`data-rye="chart.js"`).length - 1).toBe(1);
    expect(out.indexOf(`data-rye="chart.js"`)).toBeLessThan(out.indexOf("<p>mid</p>"));
  });

  test("a page without the kit is returned as it is, and usesHtmlKit says which pages have it", () => {
    const plain = `<!doctype html><html><body><h1>Hello</h1></body></html>`;
    expect(expand(plain)).toBe(plain);
    expect(usesHtmlKit(plain)).toBe(false);
    expect(usesHtmlKit(`<script src="rye:chart.js"></script>`)).toBe(true);
    // The regular expressions are global; asking twice must give the same answer.
    expect(usesHtmlKit(`<link rel="stylesheet" href="rye:report.css">`)).toBe(true);
    expect(usesHtmlKit(`<link rel="stylesheet" href="rye:report.css">`)).toBe(true);
  });

  test("the real library is found, has no closing script tag in it and loses its source-map line", () => {
    const out = expandHtmlKit(`<script src="rye:chart.js"></script>`);
    expect(out).toContain("Chart.js v4");
    expect(out.length).toBeGreaterThan(150_000);
    expect(out).not.toContain("sourceMappingURL");
    expect(out.match(/<\/script>/g)?.length).toBe(2);
  });

  test("the stylesheet has both themes, and a theme only comes from 'light' or 'dark'", () => {
    expect(REPORT_CSS).toContain(`:root[data-theme="dark"]`);
    expect(REPORT_CSS).toContain("prefers-color-scheme:dark");
    expect(themeScript("dark")).toContain(`"data-theme","dark"`);
    expect(themeScript("light")).toContain(`"data-theme","light"`);
    expect(themeScript(undefined)).toBe("");
    expect(themeScript(`dark");alert(1);//`)).toBe("");
  });

  test("the file tool's description is short and points at the guide; a page without the kit gets a nudge", () => {
    // The guide was a thousand tokens in this description, paid on every call with the file tools loaded.
    const tool = artifactTools.find((t) => t.name === WRITE_ARTIFACT_TOOL_NAME)!;
    expect(tool.description).toContain(`guide_tool("html-report")`);
    expect(tool.description).not.toContain(".kpi-label");
    expect(JSON.stringify(tool).length).toBeLessThan(2_000);
    expect(readGuide({ name: "nope" })).toContain("Guides: html-report");
    expect(guideTools[0].description).toContain("html-report");
  });

  test("the guide names the tags and classes the kit actually has", () => {
    const description = readGuide({ name: "html-report" });
    // Its own skeleton page is built on the kit.
    expect(usesHtmlKit(description)).toBe(true);
    expect(description).toContain(`href="rye:report.css"`);
    expect(description).toContain(`src="rye:chart.js"`);
    expect(description).toContain(`<i data-icon="trending-up"></i>`);
    for (const cls of [".lede", ".grid", ".card", ".kpis", ".kpi-label", ".kpi-value", ".kpi-delta", ".badge", ".callout", ".chart"]) {
      expect(description).toContain(cls);
      expect(REPORT_CSS).toContain(cls);
    }
    for (const v of ["--bg", "--surface", "--border", "--fg", "--muted", "--accent", "--good", "--warn", "--bad", "--c1", "--c8"]) {
      expect(description).toContain(v);
      expect(REPORT_CSS).toContain(`${v}:`);
    }
  });

  test("the look stays a document: no big corner radius, no stripe down a callout's side, no shadows", () => {
    // The user called rounded cards and a coloured stripe on a rounded callout an "AI smell".
    const radii = [...REPORT_CSS.matchAll(/border-radius:(\d+)px/g)].map((m) => Number(m[1]));
    expect(Math.max(...radii)).toBeLessThanOrEqual(6);
    expect(REPORT_CSS).not.toContain("border-left:3px");
    expect(REPORT_CSS).not.toContain("box-shadow");
    expect(REPORT_CSS).not.toContain("gradient");
    const chart = /\.chart\{[^}]*\}/.exec(REPORT_CSS)![0];
    expect(chart).not.toContain("border");
  });

  test("paper gets the light colours whatever the screen's theme, and the charts are redrawn for it", () => {
    const print = REPORT_CSS.slice(REPORT_CSS.indexOf("@media print"));
    expect(print).toContain(`:root[data-theme="dark"]`);
    expect(print).toContain("--fg:#37352f");
    expect(print).not.toContain("--fg:#e8e6e0");
    expect(print).toContain("break-inside:avoid");
    expect(print).toContain("@page");
    const out = expand(`<script src="rye:chart.js"></script>`);
    expect(out).toContain(`"beforeprint"`);
    expect(out).toContain(`"afterprint"`);
  });

  test("an icon tag becomes an inline drawing at the text's size, keeping its class", () => {
    const icon = (name: string) => (name === "trending-up" ? `<path d="M16 7h6v6"/>` : null);
    const out = expandHtmlKit(`<p><i data-icon="trending-up" class="good"></i> Up</p><i class='x' data-lucide='trending-up'></i>`, { icon });
    expect(out).not.toContain("<i ");
    expect(out.match(/<svg /g)?.length).toBe(2);
    expect(out).toContain(`class="icon good"`);
    expect(out).toContain(`class="icon x"`);
    expect(out).toContain(`width="1em" height="1em"`);
    expect(out).toContain(`stroke="currentColor"`);
    expect(out).toContain(`<path d="M16 7h6v6"/>`);
  });

  test("an unknown icon becomes nothing, and other <i> tags are left alone", () => {
    const icon = () => null;
    expect(expandHtmlKit(`a<i data-icon="no-such-thing"></i>b`, { icon })).toBe("ab");
    const plain = `<i>emphasis</i><i class="fa fa-x"></i><i data-icon="../../etc/passwd"></i>`;
    expect(expandHtmlKit(plain, { icon })).toBe(plain);
  });

  test("real icons are found by name in the installed set", () => {
    const out = expandHtmlKit(`<i data-icon="trending-up"></i><i data-icon="triangle-alert"></i><i data-icon="definitely-not-an-icon"></i>`);
    expect(out.match(/<svg /g)?.length).toBe(2);
    expect(out).toContain("<path");
    expect(out).not.toContain("@license");
    expect(usesHtmlKit(`<i data-icon="check"></i>`)).toBe(true);
  });
});
