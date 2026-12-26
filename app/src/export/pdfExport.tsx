// Export a note to PDF, like Obsidian's "Export to PDF": the rendered note (not the markdown
// source), with a live preview and options. The desktop app prints it with Chromium
// (printToPDF); the browser build falls back to the system print dialog.
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { Icon } from "../components/Icon";
import { Modal } from "../components/Modal";
import { api } from "../lib/api";
import { flushSaves } from "../lib/editorRegistry";
import { displayName } from "../lib/links";
import { SKIN_DEFS } from "../lib/skins";
import { currentDocumentTheme, documentTheme, type DocumentTheme } from "../lib/theme";
import { DEFAULT_SETTINGS } from "../lib/types";
import { renderDefaults, renderMarkdown } from "../markdown/render";
import { reportError, useApp, useWorkspace } from "../store";
import { hydrateEmbeds } from "../views/ReadingView";

export type PageSize = "A3" | "A4" | "A5" | "Legal" | "Letter" | "Tabloid";
export type Margin = "none" | "small" | "default" | "large";

/**
 * How the note looks on paper: the theme notes are shown in now, another theme, plain
 * Markdown styling (light page, default fonts) or plain text without any formatting.
 */
export type PdfStyle = "current" | "theme" | "markdown" | "text";

export interface PdfOptions {
  style: PdfStyle;
  theme: string; // style "theme": skin id or "custom:<id>"
  dark: boolean; // style "theme": its dark colors
  includeTitle: boolean;
  includeProperties: boolean;
  pageSize: PageSize;
  landscape: boolean;
  margin: Margin;
  scale: number; // percent, 50–100 (Obsidian's "Downscale percent")
  fontSize: number; // px
  pageNumbers: boolean;
  outline: boolean; // PDF bookmarks from the headings
}

/** Page margins in inches (top/bottom are page margins, left/right are padding so the theme color fills the page). */
export const MARGINS: Record<Margin, number> = { none: 0, small: 0.4, default: 0.75, large: 1 };

const STORAGE_KEY = "brain2.pdfExport";

function defaults(): PdfOptions {
  const fontSize = useApp.getState().settings.fontSize || 16;
  const base: PdfOptions = {
    style: "current", theme: DEFAULT_SETTINGS.skin, dark: false, includeTitle: true, includeProperties: false, pageSize: "A4", landscape: false,
    margin: "default", scale: 100, fontSize, pageNumbers: false, outline: true,
  };
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as Partial<PdfOptions> & { useTheme?: boolean };
    delete saved.useTheme; // replaced by "style" (the old default left the theme out)
    const o = { ...base, ...saved };
    if (!["current", "theme", "markdown", "text"].includes(o.style)) o.style = "current";
    return o;
  } catch {
    return base;
  }
}

// ---------------------------------------------------------------------------- document
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** The app's stylesheets, by reference (file/http links resolve through <base>) or inlined. */
function appStyles(): string {
  const out: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    const owner = sheet.ownerNode as HTMLElement | null;
    if (owner?.closest?.("[data-no-export]")) continue;
    if (sheet.href) out.push(`<link rel="stylesheet" href="${esc(sheet.href)}">`);
    else if (owner?.textContent) out.push(`<style>${owner.textContent}</style>`);
  }
  return out.join("\n");
}

/** The theme the page is printed in; null = plain (light default skin, white paper). */
export function pdfTheme(o: PdfOptions): DocumentTheme | null {
  const s = useApp.getState().settings;
  if (o.style === "current") return currentDocumentTheme(s);
  if (o.style === "theme") return documentTheme(s, themeChoices(s.customThemes).some((t) => t.id === o.theme) ? o.theme : s.skin, o.dark);
  return null;
}

/** Built-in skins, then the user's own themes. */
export function themeChoices(custom: { id: string; name: string }[]): { id: string; name: string }[] {
  return [...SKIN_DEFS.map((d) => ({ id: d.id as string, name: d.name })), ...custom.map((t) => ({ id: `custom:${t.id}`, name: t.name }))];
}

/** The rendered note as plain text: no markup, lists keep a bullet or number, tasks a box. */
export function plainText(html: string): string {
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;left:-10000px;top:0;width:800px;white-space:normal";
  host.innerHTML = html;
  host.querySelectorAll("input[type=checkbox]").forEach((c) => c.replaceWith((c as HTMLInputElement).checked ? "[x] " : "[ ] "));
  host.querySelectorAll("li").forEach((li) => {
    if (/^\s*\[[ x]\] /.test(li.textContent ?? "")) return;
    const list = li.parentElement;
    const mark = list?.tagName === "OL" ? `${Array.from(list.children).indexOf(li) + Number(list.getAttribute("start") || 1)}. ` : "• ";
    li.prepend(mark);
  });
  host.querySelectorAll("img").forEach((i) => i.replaceWith(i.alt ? `[${i.alt}]` : ""));
  host.querySelectorAll(".callout-icon, .copy-code-button, .code-lang, .heading-collapse-indicator, svg").forEach((e) => e.remove());
  document.body.appendChild(host);
  try {
    return host.innerText.replace(/\n{3,}/g, "\n\n").trim();
  } finally {
    host.remove();
  }
}

/** Render the note to HTML with embeds (images, transclusions, drawings) resolved. */
async function renderBody(vaultId: string, path: string, includeProperties: boolean): Promise<string> {
  await flushSaves(); // export what the editor shows, including unsaved typing
  const file = await api.readFile(vaultId, path);
  const prev = renderDefaults.properties;
  renderDefaults.properties = includeProperties ? "visible" : "hidden";
  let html: string;
  try {
    html = renderMarkdown(file.content ?? "", { resolver: useWorkspace.getState().resolver, path }).html;
  } finally {
    renderDefaults.properties = prev;
  }
  const host = document.createElement("div");
  host.className = "markdown-rendered";
  host.style.cssText = "position:fixed;left:-10000px;top:0;width:800px";
  host.innerHTML = html;
  document.body.appendChild(host);
  try {
    await hydrateEmbeds(host, vaultId, path, 0);
    // Folded callouts are printed open; task checkboxes can't be clicked on paper anyway.
    host.querySelectorAll(".callout.is-collapsed").forEach((c) => c.classList.remove("is-collapsed"));
    host.querySelectorAll("iframe, script, object, embed").forEach((f) => f.remove());
    return host.innerHTML;
  } finally {
    host.remove();
  }
}

export function exportDocument(body: string, title: string, o: PdfOptions): string {
  // A theme: its skin, color scheme and custom variables. Plain: the default light skin on white paper.
  const theme = pdfTheme(o);
  const attrs = Object.entries(theme?.attrs ?? { "data-theme": "light", "data-skin": String(DEFAULT_SETTINGS.skin) })
    .map(([k, v]) => `${k}="${esc(v)}"`).join(" ");
  const vars = Object.entries(theme?.vars ?? {}).map(([k, v]) => `${k}: ${v};`).join(" ");
  const side = MARGINS[o.margin]; // left/right
  const bg = theme?.bg ?? "#ffffff";
  const ink = theme?.faint ?? "#888888";
  const text = o.style === "text";
  return `<!doctype html>
<html ${attrs} style="${esc(vars)}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'">
<base href="${esc(location.href)}">
<title>${esc(title)}</title>
${appStyles()}
<style>
  html, body { height: auto !important; min-height: 100%; overflow: visible !important; margin: 0; padding: 0;
    background: ${bg} !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  ${theme ? "" : `:root { --bg-primary: #ffffff !important; --h1-size: 1.9em !important; --h2-size: 1.55em !important;
    --h3-size: 1.3em !important; --h4-size: 1.15em !important; --h5-size: 1.05em !important; --h6-size: 1em !important; }`}
  /* The page box itself carries the background, so margins are painted too (no white bands). */
  @page { size: ${o.pageSize} ${o.landscape ? "landscape" : "portrait"}; margin: ${pageMargin(o)}in 0; background: ${bg};
    ${o.pageNumbers ? `@bottom-center { content: counter(page) " / " counter(pages); color: ${ink}; font: 9px system-ui, sans-serif; }` : ""} }
  :root { --font-text-size: ${o.fontSize}px; }
  .pdf-page { padding: 0 ${side}in; }
  .pdf-title { margin: 0 0 0.6em; }
  .markdown-rendered { max-width: none !important; }
  .markdown-rendered pre, .markdown-rendered table, .markdown-rendered img, .markdown-rendered .callout,
  .markdown-rendered blockquote, .markdown-rendered .markdown-embed { break-inside: avoid; }
  .markdown-rendered h1, .markdown-rendered h2, .markdown-rendered h3, .markdown-rendered h4 { break-after: avoid; }
  .markdown-rendered img { max-width: 100%; }
  .markdown-rendered pre { white-space: pre-wrap; }
  .flash { animation: none !important; }
  .pdf-text { font: var(--font-text-size) / 1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: #111111;
    white-space: pre-wrap; overflow-wrap: break-word; margin: 0; }
</style>
</head>
<body>
${text
    ? `<div class="pdf-page"><p class="pdf-text">${esc(`${o.includeTitle ? `${title}\n\n` : ""}${plainText(body)}`)}</p></div>`
    : `<div class="pdf-page markdown-rendered">
${o.includeTitle ? `<h1 class="pdf-title">${esc(title)}</h1>` : ""}
${body}
</div>`}
</body>
</html>`;
}

/** Top/bottom page margin; page numbers need room even with "None". */
function pageMargin(o: PdfOptions) {
  const m = MARGINS[o.margin];
  return o.pageNumbers ? Math.max(m, 0.4) : m;
}

/** Page size, orientation, margins and page numbers live in the document's @page rule. */
export function printOptions(o: PdfOptions) {
  return {
    preferCSSPageSize: true,
    printBackground: true,
    scale: Math.min(1, Math.max(0.5, o.scale / 100)),
    generateDocumentOutline: o.outline,
  };
}

// ---------------------------------------------------------------------------- dialog
interface PdfExportState {
  target: { vaultId: string; path: string } | null;
  open(vaultId: string, path: string): void;
  close(): void;
}

export const usePdfExport = create<PdfExportState>((set) => ({
  target: null,
  open: (vaultId, path) => set({ target: { vaultId, path } }),
  close: () => set({ target: null }),
}));

/** "Export to PDF…" for a markdown note (current note when no path is given). */
export function exportToPdf(path?: string) {
  const ws = useWorkspace.getState();
  const tab = ws.activeTab();
  const p = path ?? (tab?.type === "file" ? tab.path : undefined);
  if (!ws.vaultId || !p || !/\.(md|markdown)$/i.test(p)) {
    useApp.getState().toast("Open a Markdown note to export it");
    return;
  }
  usePdfExport.getState().open(ws.vaultId, p);
}

const SIZES: PageSize[] = ["A3", "A4", "A5", "Legal", "Letter", "Tabloid"];

export function PdfExportDialog() {
  const target = usePdfExport((s) => s.target);
  if (!target) return null;
  return <PdfExportModal key={`${target.vaultId}:${target.path}`} vaultId={target.vaultId} path={target.path} />;
}

function PdfExportModal({ vaultId, path }: { vaultId: string; path: string }) {
  const [o, setO] = useState<PdfOptions>(defaults);
  const [body, setBody] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = displayName(path);
  const themes = themeChoices(useApp((s) => s.settings.customThemes) ?? []);
  const desktop = !!window.brain2?.renderPdf;
  const urlRef = useRef<string | null>(null);
  const close = () => usePdfExport.getState().close();
  const patch = (p: Partial<PdfOptions>) => setO((cur) => ({ ...cur, ...p }));

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...o, fontSize: undefined }));
    } catch {
      /* storage unavailable */
    }
  }, [o]);

  // Rendering the note only depends on "include properties".
  useEffect(() => {
    let live = true;
    setBody(null);
    renderBody(vaultId, path, o.includeProperties)
      .then((b) => live && setBody(b))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [vaultId, path, o.includeProperties]);

  // Live preview: the real PDF, regenerated shortly after each change.
  useEffect(() => {
    if (body === null || !desktop) return;
    let live = true;
    const t = setTimeout(async () => {
      try {
        const bytes = await window.brain2!.renderPdf!(exportDocument(body, title, o), printOptions(o));
        if (!live) return;
        const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/pdf" }));
        if (urlRef.current) URL.revokeObjectURL(urlRef.current);
        urlRef.current = url;
        setPreview(url + "#toolbar=0&navpanes=0&view=FitH");
        setError(null);
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : String(e));
      }
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [body, o, title, desktop]);

  useEffect(() => () => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
  }, []);

  const doExport = async () => {
    if (body === null) return;
    setBusy(true);
    try {
      const html = exportDocument(body, title, o);
      if (desktop) {
        const bytes = await window.brain2!.renderPdf!(html, printOptions(o));
        const saved = await window.brain2!.savePdf!(bytes, `${title}.pdf`);
        if (!saved) return; // cancelled in the save dialog
        useApp.getState().toast(`Exported ${saved.split(/[\\/]/).pop()}`);
      } else {
        printInBrowser(html);
      }
      close();
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={<><Icon name="picture_as_pdf" size={20} /> Export to PDF</>}
      onClose={close}
      className="modal-pdf"
      footer={
        <>
          <button className="btn" onClick={close}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || body === null} onClick={doExport}>
            <Icon name="download" size={18} /> {busy ? "Exporting…" : "Export to PDF"}
          </button>
        </>
      }
    >
      <div className="pdf-export">
        <div className="pdf-options">
          <label className="pdf-opt">
            <span>Style</span>
            <select
              className="input"
              value={o.style === "theme" ? `theme:${o.theme}` : o.style}
              onChange={(e) => {
                const v = e.target.value;
                patch(v.startsWith("theme:") ? { style: "theme", theme: v.slice(6) } : { style: v as PdfStyle });
              }}
            >
              <option value="current">Current theme</option>
              <optgroup label="Theme">
                {themes.map((t) => <option key={t.id} value={`theme:${t.id}`}>{t.name}</option>)}
              </optgroup>
              <option value="markdown">Simple Markdown</option>
              <option value="text">Plain text</option>
            </select>
          </label>
          {o.style === "theme" && (
            <label className="pdf-opt">
              <span>Colors</span>
              <select className="input" value={o.dark ? "dark" : "light"} onChange={(e) => patch({ dark: e.target.value === "dark" })}>
                <option value="light">Light</option>
                <option value="dark">Dark</option>
              </select>
            </label>
          )}
          <label className="pdf-opt pdf-opt-check">
            <input type="checkbox" checked={o.includeTitle} onChange={(e) => patch({ includeTitle: e.target.checked })} />
            <span>Include file name as title</span>
          </label>
          <label className="pdf-opt pdf-opt-check">
            <input type="checkbox" checked={o.includeProperties} onChange={(e) => patch({ includeProperties: e.target.checked })} />
            <span>Include properties</span>
          </label>
          <label className="pdf-opt">
            <span>Page size</span>
            <select className="input" value={o.pageSize} onChange={(e) => patch({ pageSize: e.target.value as PageSize })}>
              {SIZES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
          <label className="pdf-opt pdf-opt-check">
            <input type="checkbox" checked={o.landscape} onChange={(e) => patch({ landscape: e.target.checked })} />
            <span>Landscape</span>
          </label>
          <label className="pdf-opt">
            <span>Margin</span>
            <select className="input" value={o.margin} onChange={(e) => patch({ margin: e.target.value as Margin })}>
              <option value="default">Default</option>
              <option value="none">None</option>
              <option value="small">Small</option>
              <option value="large">Large</option>
            </select>
          </label>
          <label className="pdf-opt">
            <span>Downscale <b>{o.scale}%</b></span>
            <input type="range" min={50} max={100} step={5} value={o.scale} onChange={(e) => patch({ scale: Number(e.target.value) })} />
          </label>
          <label className="pdf-opt">
            <span>Font size <b>{o.fontSize}px</b></span>
            <input type="range" min={10} max={24} step={1} value={o.fontSize} onChange={(e) => patch({ fontSize: Number(e.target.value) })} />
          </label>
          <label className="pdf-opt pdf-opt-check">
            <input type="checkbox" checked={o.pageNumbers} onChange={(e) => patch({ pageNumbers: e.target.checked })} />
            <span>Page numbers</span>
          </label>
          <label className="pdf-opt pdf-opt-check">
            <input type="checkbox" checked={o.outline} onChange={(e) => patch({ outline: e.target.checked })} />
            <span>Bookmarks from headings</span>
          </label>
        </div>
        <div className="pdf-preview">
          {error ? (
            <div className="empty small danger-text">{error}</div>
          ) : !desktop ? (
            <div className="empty small">The print dialog opens with your system's “Save as PDF”.</div>
          ) : preview ? (
            <iframe title="PDF preview" src={preview} />
          ) : (
            <div className="empty small"><Icon name="progress_activity" size={18} className="spin" /> Rendering…</div>
          )}
        </div>
      </div>
    </Modal>
  );
}

/** Browser build: print a hidden frame (the user picks "Save as PDF"). */
function printInBrowser(html: string) {
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0";
  frame.srcdoc = html;
  frame.onload = () => {
    setTimeout(() => {
      frame.contentWindow?.print();
      setTimeout(() => frame.remove(), 60_000);
    }, 300);
  };
  document.body.appendChild(frame);
}
