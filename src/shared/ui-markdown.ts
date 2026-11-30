/**
 * Markdown -> safe HTML for the side pane: marked (GFM) followed by DOMPurify with a
 * tight allowlist. Model-, workspace- and error-derived text all flows through here.
 *
 * Safety layers:
 *  1. marked renders raw HTML tokens as escaped text (never passthrough), images as a
 *     text placeholder, and links only when the URL is http(s).
 *  2. DOMPurify then enforces a tag/attribute allowlist (no img, iframe, svg, form,
 *     style, data-/aria- attributes) and restricts href to http(s).
 * Clicks on the surviving links are intercepted by main.ts and opened through the
 * host's openLink API, never by navigating the iframe.
 *
 * DOMPurify needs a DOM: pass the browser `window`, or a jsdom window under node:test.
 */
import createDOMPurify from "dompurify";
import { Marked, type Tokens } from "marked";
import { esc, type ViewDeps } from "./ui-view.js";

export const MD_ALLOWED_TAGS = [
  "p", "br", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "pre", "code", "strong", "em", "del",
  "blockquote", "table", "thead", "tbody", "tr", "th", "td", "hr", "a", "span",
];
export const MD_ALLOWED_ATTR = ["href", "title", "start", "class"];
const SAFE_URL = /^https?:\/\//i;
/** Only our own placeholder classes survive; model-chosen classes could mimic pane chrome. */
const SAFE_CLASSES = new Set(["md-image", "md-raw-html", "md-task", "md-align-left", "md-align-right", "md-align-center"]);

function buildMarked(): Marked {
  const marked = new Marked({ gfm: true, breaks: false, async: false });
  marked.use({
    renderer: {
      html(token: Tokens.HTML | Tokens.Tag): string {
        // Show raw HTML the model wrote as literal text instead of interpreting it.
        const text = esc(token.text);
        return "block" in token && token.block ? `<p class="md-raw-html">${text}</p>` : text;
      },
      image(token: Tokens.Image): string {
        const label = token.text || token.href || "image";
        return `<span class="md-image">[image: ${esc(label)}]</span>`;
      },
      link(this: { parser: { parseInline: (t: Tokens.Generic[]) => string } }, token: Tokens.Link): string {
        const inner = this.parser.parseInline(token.tokens as Tokens.Generic[]);
        const href = String(token.href ?? "").trim();
        if (!SAFE_URL.test(href)) return inner;
        const title = token.title ? ` title="${esc(token.title)}"` : "";
        return `<a href="${esc(href)}"${title}>${inner}</a>`;
      },
      tablecell(
        this: { parser: { parseInline: (t: Tokens.Generic[]) => string } },
        token: Tokens.TableCell
      ): string {
        const tag = token.header ? "th" : "td";
        const cls = token.align ? ` class="md-align-${token.align}"` : "";
        return `<${tag}${cls}>${this.parser.parseInline(token.tokens as Tokens.Generic[])}</${tag}>\n`;
      },
      checkbox(token: Tokens.Checkbox): string {
        return `<span class="md-task">${token.checked ? "☑" : "☐"} </span>`;
      },
    },
  });
  return marked;
}

type Purifier = ReturnType<typeof createDOMPurify>;

function buildPurifier(win: unknown): Purifier {
  const purify = createDOMPurify(win as never);
  purify.addHook("afterSanitizeAttributes", (node: Element) => {
    if (node.hasAttribute?.("class")) {
      const kept = (node.getAttribute("class") ?? "").split(/\s+/).filter((c) => SAFE_CLASSES.has(c));
      if (kept.length) node.setAttribute("class", kept.join(" "));
      else node.removeAttribute("class");
    }
    if (node.tagName === "A") {
      const href = node.getAttribute("href") ?? "";
      if (!SAFE_URL.test(href)) node.removeAttribute("href");
      else node.setAttribute("rel", "noopener noreferrer nofollow");
    }
  });
  return purify;
}

const PURIFY_CONFIG = {
  ALLOWED_TAGS: MD_ALLOWED_TAGS,
  ALLOWED_ATTR: MD_ALLOWED_ATTR,
  ALLOWED_URI_REGEXP: SAFE_URL,
  // Without this, the strict URI regexp is also applied to ol[start] values.
  ADD_URI_SAFE_ATTR: ["start"],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  ALLOW_UNKNOWN_PROTOCOLS: false,
  KEEP_CONTENT: true,
  RETURN_TRUSTED_TYPE: false,
};

/** Builds the markdown deps for renderApp, bound to a DOM window for DOMPurify. */
export function createMarkdownRenderer(win: unknown): ViewDeps {
  const marked = buildMarked();
  const purify = buildPurifier(win);
  const clean = (html: string) => String(purify.sanitize(html, PURIFY_CONFIG));
  return {
    markdown: (md: string) => clean(marked.parse(String(md ?? "")) as string),
    inline: (md: string) => clean(marked.parseInline(String(md ?? "")) as string),
  };
}
