// A resizable markdown field that looks and edits exactly like a note: the same CodeMirror live
// preview, keyboard behaviour (lists, formatting shortcuts) and styles as the document editor.
import type { Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { useMemo } from "react";
import { listKeymap } from "../editor/lists";
import { livePreview } from "../editor/livePreview";
import { baseExtensions, languageFor, markdownKeymap, placeholder, wrapOnType } from "../editor/setup";
import { bridge } from "../lib/bridge";
import { LinkResolver } from "../lib/links";
import { renderMarkdown } from "../markdown/render";
import { useApp } from "../store";
import { CMEditor } from "../views/CMEditor";

const NO_LINKS = new LinkResolver([]);

export function MarkdownBlock({ value, docKey, onChange, placeholder: hint, minHeight = 120, onView }: {
  value: string;
  /** Identifies the text: when it changes the editor reloads ``value``. */
  docKey: string;
  onChange: (text: string) => void;
  placeholder?: string;
  minHeight?: number;
  /** The CodeMirror view (null when it goes away), e.g. to insert text at the caret. */
  onView?: (view: EditorView | null) => void;
}) {
  const settings = useApp((s) => s.settings);
  const extensions = useMemo<Extension[]>(
    () => [
      ...baseExtensions({ lineNumbers: false, folding: false, spellcheck: settings.spellcheck, wrap: true }),
      languageFor("markdown"),
      listKeymap,
      markdownKeymap,
      wrapOnType,
      placeholder(hint ?? "Write in Markdown…"),
      livePreview({
        resolver: () => NO_LINKS,
        path: () => "",
        imageUrl: () => "",
        openLink: () => undefined,
        openTag: () => undefined,
        openExternal: (url) => bridge.openExternal(url),
        render: (md) => renderMarkdown(md, { resolver: NO_LINKS, path: "" }).html,
        propertiesMode: () => "source",
        drawingSvg: () => Promise.reject(new Error("Drawings are not available here")),
        menu: (e, items) => useApp.getState().showMenu(e, items),
      }),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [docKey],
  );
  return (
    <div className={`markdown-block mode-live${settings.documentsAlwaysLight ? " doc-light" : ""}`} style={{ minHeight }}>
      <CMEditor doc={value} docKey={docKey} extensions={extensions} onChange={onChange} onView={onView} />
    </div>
  );
}
