/**
 * Boots the real src/ui/main.ts inside jsdom against a scripted fake MCP host, so
 * tests can drive the side pane's event wiring (clicks, typing) end to end.
 * main.ts is bundled on the fly with esbuild; "@modelcontextprotocol/ext-apps" is
 * swapped for FAKE_EXT_APPS below. Not a test file itself.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const FAKE_EXT_APPS = `
const H = () => globalThis.__host;
export class App {
  constructor() { H().app = this; }
  async connect() { if (H().connectError) throw new Error(H().connectError); }
  getHostContext() { return {}; }
  getHostCapabilities() { return H().caps; }
  async callServerTool(req) {
    H().calls.push(req);
    const h = H().handlers[req.name];
    if (!h) return { content: [{ type: "text", text: "ok" }], structuredContent: {} };
    return await h(req.arguments ?? {});
  }
  async sendMessage(m) { H().sent.push(m); return {}; }
  async updateModelContext(m) { H().context.push(m); return {}; }
  async openLink(p) { H().links.push(p.url); return {}; }
  async request() { return {}; }
}
export const applyDocumentTheme = () => {};
export const applyHostStyleVariables = () => {};
`;

export type ToolHandler = (args: Record<string, unknown>) => unknown;

export interface FakeHost {
  app: Record<string, unknown> & {
    ontoolresult?: (r: unknown) => void;
    ontoolinput?: (r: unknown) => void;
    ontoolcancelled?: (r: unknown) => void;
  };
  calls: Array<{ name: string; arguments?: Record<string, unknown> }>;
  handlers: Record<string, ToolHandler>;
  sent: Array<{ role: string; content: Array<{ type: string; text: string }> }>;
  context: unknown[];
  links: string[];
  caps: Record<string, unknown>;
  connectError?: string;
  clipboard: string[];
  intervals: Array<() => void>;
}

let bundleCache: string | null = null;
let bootCount = 0;

async function bundleMain(): Promise<string> {
  if (bundleCache) return bundleCache;
  const result = await build({
    entryPoints: [path.join(REPO_ROOT, "src/ui/main.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    logLevel: "silent",
    plugins: [
      {
        name: "fake-ext-apps",
        setup(b) {
          b.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({ path: "fake", namespace: "fake" }));
          b.onLoad({ filter: /.*/, namespace: "fake" }, () => ({ contents: FAKE_EXT_APPS, loader: "js" }));
        },
      },
    ],
  });
  bundleCache = result.outputFiles[0].text;
  return bundleCache;
}

export interface Pane {
  host: FakeHost;
  window: JSDOM["window"];
  document: Document;
  root: HTMLElement;
  /** Let pending promises and zero-delay timers settle. */
  settle: (rounds?: number) => Promise<void>;
  click: (selector: string) => Promise<void>;
  type: (selector: string, value: string) => Promise<void>;
  check: (selector: string, checked: boolean) => Promise<void>;
  select: (selector: string, value: string) => Promise<void>;
  q: <T extends Element = HTMLElement>(selector: string) => T | null;
  /** Fire every captured setInterval callback once (pane ticker + poller), then settle. */
  tickIntervals: () => Promise<void>;
  text: () => string;
}

/**
 * Boots a fresh pane. `initialState` is returned by app_get_state; extra handlers override.
 */
export async function bootPane(opts: {
  initialState?: Record<string, unknown>;
  handlers?: Record<string, ToolHandler>;
  caps?: Record<string, unknown>;
  connectError?: string;
}): Promise<Pane> {
  const code = await bundleMain();
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`, {
    url: "https://pane.invalid/",
    pretendToBeVisual: true,
  });
  const w = dom.window;
  const host: FakeHost = {
    app: {},
    calls: [],
    handlers: {
      app_get_state: () => ({ content: [{ type: "text", text: "ok" }], structuredContent: opts.initialState ?? {} }),
      ...(opts.handlers ?? {}),
    },
    sent: [],
    context: [],
    links: [],
    caps: opts.caps ?? { message: {}, openLinks: {} },
    connectError: opts.connectError,
    clipboard: [],
    intervals: [],
  };
  const g = globalThis as Record<string, unknown>;
  g.__host = host;
  const domGlobals = [
    "window", "document", "HTMLElement", "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement",
    "HTMLButtonElement", "HTMLAnchorElement", "Element", "Node", "NodeFilter", "DocumentFragment", "DOMParser",
    "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "CSS", "getComputedStyle", "requestAnimationFrame",
    "cancelAnimationFrame", "HTMLTemplateElement", "NamedNodeMap", "Text", "Comment", "HTMLFormElement",
  ];
  for (const k of domGlobals) {
    const v = (w as unknown as Record<string, unknown>)[k];
    Object.defineProperty(g, k, { value: typeof v === "function" && k !== "CSS" && /^[a-z]/.test(k) ? (v as Function).bind(w) : v, configurable: true, writable: true });
  }
  if (!(w as unknown as { CSS?: unknown }).CSS) g.CSS = { escape: (s: string) => s.replace(/["\\]/g, "\\$&") };
  Object.defineProperty(g, "navigator", {
    value: { clipboard: { writeText: async (t: string) => void host.clipboard.push(t) }, userAgent: "node" },
    configurable: true,
    writable: true,
  });
  w.scrollTo = () => {};
  // Background pollers/tickers are captured instead of scheduled so tests stay deterministic.
  g.setInterval = ((fn: () => void) => {
    host.intervals.push(fn);
    return 0;
  }) as unknown as typeof setInterval;

  bootCount += 1;
  await import(`data:text/javascript;base64,${Buffer.from(code + `\n//boot-${bootCount}`).toString("base64")}`);

  const settle = async (rounds = 6) => {
    for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
  };
  await settle();
  const document = w.document;
  const root = document.getElementById("root")!;
  const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector(sel) as T | null;
  const pane: Pane = {
    host,
    window: w,
    document,
    root,
    settle,
    q,
    text: () => (root.textContent ?? "").replace(/\s+/g, " "),
    tickIntervals: async () => {
      for (const fn of [...host.intervals]) {
        try {
          fn();
        } catch {
          // jsdom-internal timers may also be captured; ignore them
        }
      }
      await settle();
    },
    click: async (sel) => {
      const el = q(sel);
      if (!el) throw new Error(`click: no element for ${sel}`);
      (el as HTMLElement).dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true }));
      await settle();
    },
    type: async (sel, value) => {
      const el = q<HTMLInputElement>(sel);
      if (!el) throw new Error(`type: no element for ${sel}`);
      el.value = value;
      el.dispatchEvent(new w.Event("input", { bubbles: true }));
      await settle();
    },
    check: async (sel, checked) => {
      const el = q<HTMLInputElement>(sel);
      if (!el) throw new Error(`check: no element for ${sel}`);
      el.checked = checked;
      el.dispatchEvent(new w.Event("change", { bubbles: true }));
      await settle();
    },
    select: async (sel, value) => {
      const el = q<HTMLSelectElement>(sel);
      if (!el) throw new Error(`select: no element for ${sel}`);
      el.value = value;
      el.dispatchEvent(new w.Event("change", { bubbles: true }));
      await settle();
    },
  };
  return pane;
}
