import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createMarkdownRenderer } from "../shared/ui-markdown.js";
import { createInitialViewState, renderApp } from "../shared/ui-view.js";
import { bootPane } from "./ui-harness.js";
import { hostileProviders, inspectHtml, makeConfig, makeRun, parseHtml, textOf, XSS } from "./ui-fixtures.js";

const md = createMarkdownRenderer(new JSDOM("").window);

const HOSTILE: Record<string, string> = {
  "js link": "[click](javascript:app.callServerTool({name:'app_save_keys'}))",
  "js link mixed case + entity": "[x](JaVaScRiPt&#58;alert(1)) [y](&#106;avascript:alert(1))",
  "data link": "[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
  "img onerror": "<img src=x onerror=alert(1)>",
  "md image": "![chart](https://evil.example/x.png)",
  "img in fence": "```html\n<img src=x onerror=alert(1)>\n```",
  "html table cell": "| a | b |\n|---|---|\n| <script>alert(1)</script> | <svg onload=alert(1)> |",
  "attr breakout": '" onmouseover="alert(1)',
  "single quote breakout": "' onmouseover='alert(1)",
  "unterminated fence": "```\n<iframe src=javascript:alert(1)>",
  "heading html": "## <img src=x onerror=1>",
  "html block": "<div onclick=alert(1)><form action=x><input name=a></form><style>*{}</style></div>",
  "autolink js": "<javascript:alert(1)>",
  "reference link": "[a][r]\n\n[r]: javascript:alert(1)",
  "details": "a<br>b <details open ontoggle=alert(1)><summary>x</summary>y</details>",
  "svg": '<svg><a xlink:href="javascript:alert(1)"><text>x</text></a></svg>',
  "math": "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>",
  "class spoof": '<span class="toast pill danger">fake</span>',
  everything: XSS,
};

test("ui markdown: hostile markdown yields no unexpected tags, handlers, or non-http(s) URLs", () => {
  for (const [name, src] of Object.entries(HOSTILE)) {
    for (const [mode, out] of [["block", md.markdown(src)], ["inline", md.inline(src)]] as const) {
      const report = inspectHtml(out);
      assert.deepEqual(report.unexpectedTags, [], `${name} (${mode}) tags: ${out}`);
      assert.deepEqual(report.eventHandlerAttrs, [], `${name} (${mode}) handlers: ${out}`);
      assert.deepEqual(report.badUrls, [], `${name} (${mode}) urls: ${out}`);
      const classes = Array.from(parseHtml(out).querySelectorAll("[class]")).flatMap((el) =>
        (el.getAttribute("class") ?? "").split(/\s+/)
      );
      assert.ok(classes.every((c) => c.startsWith("md-")), `${name} (${mode}) model-chosen class survived: ${classes}`);
    }
  }
  // Raw HTML is shown as literal text, not silently dropped.
  assert.match(textOf(md.markdown("<img src=x onerror=alert(1)>")), /<img src=x onerror=alert\(1\)>/);
  assert.match(textOf(md.markdown("![chart](https://evil.example/x.png)")), /\[image: chart\]/);
});

test("ui markdown: GFM fidelity — tables, nested/ordered lists, fences in lists, links, quotes, stars", () => {
  const table = parseHtml(md.markdown("| Metric | Q3 | Q4 |\n|---|---:|---:|\n| ARR | $1.2M | $1.5M |"));
  assert.equal(table.querySelectorAll("table tr").length, 2);
  assert.equal(table.querySelector("td:last-child")?.getAttribute("class"), "md-align-right");

  const nested = parseHtml(md.markdown("- Risks\n  - Churn in **EMEA**\n  - FX\n- Mitigations"));
  assert.equal(nested.querySelectorAll("ul ul li").length, 2);
  assert.equal(nested.querySelector("ul ul strong")?.textContent, "EMEA");

  const ordered = parseHtml(md.markdown("3. Third step\n   continuation line\n4. Fourth"));
  assert.equal(ordered.querySelector("ol")?.getAttribute("start"), "3");
  assert.equal(ordered.querySelectorAll("ol > li").length, 2);

  const fenceInList = parseHtml(md.markdown("1. Run:\n   ```bash\n   npm test\n   ```\n2. Done"));
  assert.equal(fenceInList.querySelector("ol li pre code")?.textContent?.trim(), "npm test");
  assert.equal(fenceInList.querySelectorAll("ol > li").length, 2);

  const link = parseHtml(md.markdown("See [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110) for details."));
  const a = link.querySelector("a")!;
  assert.equal(a.getAttribute("href"), "https://www.rfc-editor.org/rfc/rfc9110");
  assert.equal(a.textContent, "RFC 9110");
  assert.match(a.getAttribute("rel") ?? "", /noopener/);

  assert.ok(parseHtml(md.markdown("> Contested: the churn figure is wrong")).querySelector("blockquote"));
  assert.equal(parseHtml(md.markdown("Revenue = price * qty * 12 months")).querySelector("em"), null);
  assert.equal(textOf(md.markdown("Revenue = price * qty * 12 months")).trim(), "Revenue = price * qty * 12 months");
  assert.ok(parseHtml(md.markdown("~~removed~~")).querySelector("del"));
  assert.match(textOf(md.markdown("- [x] done\n- [ ] todo")), /☑ done.*☐ todo/);
  assert.equal(parseHtml(md.markdown("```ts\nconst x = a * b * c;\n```")).querySelector("pre code")?.textContent, "const x = a * b * c;\n");
});

test("ui markdown: whole pane with real renderer stays safe on every tab and pending text has no underscores", () => {
  const st = createInitialViewState();
  st.loaded = true;
  st.activeRun = makeRun();
  st.providers = hostileProviders;
  st.config = makeConfig();
  st.dotEnvPath = XSS;
  st.canMessage = true;
  st.toast = XSS;
  for (const tab of ["overview", "claims", "candidates", "settings"] as const) {
    st.tab = tab;
    const report = inspectHtml(renderApp(st, Date.now(), md));
    assert.deepEqual(report, { unexpectedTags: [], eventHandlerAttrs: [], badUrls: [] }, tab);
  }
  const run = makeRun(null);
  run.rounds[0].candidates[0].response = "";
  run.rounds[0].candidates[0].error = undefined;
  run.rounds[0].candidates[0].status = "running";
  st.activeRun = run;
  st.tab = "candidates";
  st.selectedCandidateLabel = "Candidate A";
  const text = textOf(renderApp(st, Date.now(), md));
  assert.match(text, /Pending response…/);
  assert.doesNotMatch(text, /_Pending/);
});

test("ui markdown (wired): clicking a response link goes through host openLink, never the iframe", async () => {
  const run = makeRun(null);
  run.rounds[0].candidates[0].response = "See [docs](https://example.com/docs) and [bad](javascript:alert(1)).";
  const pane = await bootPane({ initialState: { activeRun: run, runs: [], providers: [] } });
  await pane.click('[data-tab="candidates"]');
  const anchors = pane.root.querySelectorAll(".md-body a");
  assert.equal(anchors.length, 1, "only the http(s) link is a link");
  const ev = new pane.window.MouseEvent("click", { bubbles: true, cancelable: true });
  anchors[0].dispatchEvent(ev);
  await pane.settle();
  assert.equal(ev.defaultPrevented, true, "iframe navigation prevented");
  assert.deepEqual(pane.host.links, ["https://example.com/docs"]);
});
