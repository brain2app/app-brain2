// Write a doc inspector: vault, folder (pick an existing one or type a template), file name (template with the
// reference menu), what to do when the note exists, and the content as markdown (with the reference menu). Shows
// where the note will go and, after a run, the note it wrote with an Open action.
import type { EditorView } from "@codemirror/view";
import { useEffect, useRef, useState } from "react";
import type { Edge } from "@xyflow/react";
import { Icon } from "../components/Icon";
import { MarkdownBlock } from "../components/MarkdownBlock";
import { api } from "../lib/api";
import type { WfStep } from "../lib/workflowTypes";
import { type MenuItem, useApp } from "../store";
import { type RefItem, ValueInput, keyboardMenu, useReferences } from "./ConditionEditor";
import { insertAt } from "./conditions";
import type { FlowNode } from "./flow";
import {
  IF_EXISTS_OPTIONS, type IfExists, type WriteDocData, foldersOf, ifExistsOptions, isLegacy, targetPreview, writeDocError,
  writeDocOf, writeDocPatch,
} from "./writedoc";

type Data = Record<string, unknown>;
type Refs = { section: string; items: RefItem[] }[];

/** Opens a menu under the button; from the keyboard the focus goes into it. */
function openMenu(e: React.MouseEvent<HTMLButtonElement>, items: MenuItem[]) {
  const r = e.currentTarget.getBoundingClientRect();
  const opener = e.currentTarget;
  useApp.getState().showMenu({ clientX: r.left, clientY: r.bottom + 4 }, items);
  if (e.detail === 0) window.setTimeout(() => keyboardMenu(opener), 0);
}

function refItems(refs: Refs, insert: (text: string) => void): MenuItem[] {
  const items: MenuItem[] = [];
  for (const sec of refs) {
    if (!sec.items.length) continue;
    if (items.length) items.push({ separator: true });
    items.push({ label: sec.section, disabled: true });
    for (const it of sec.items) items.push({ label: it.label, icon: it.icon, action: () => insert(it.value) });
  }
  return items;
}

export function WriteDocEditor({ nodeId, data, onChange, nodes, edges, step }: {
  nodeId: string;
  data: Data;
  onChange: (patch: Data) => void;
  nodes: FlowNode[];
  edges: Edge[];
  step?: WfStep;
}) {
  const v = writeDocOf(data);
  const legacy = isLegacy(data);
  const set = (p: Partial<WriteDocData>) => onChange(writeDocPatch({ ...v, ...p }));
  const refs = useReferences(nodeId, nodes, edges);
  const vaults = useApp((s) => s.vaults);
  const vault = vaults.find((x) => x.id === v.vault_id);

  // The vault's folders, for the folder menu (reloaded when the vault changes).
  const [folders, setFolders] = useState<string[] | null>(null);
  useEffect(() => {
    setFolders(null);
    if (!v.vault_id || !vault || vault.exists === false) return;
    let alive = true;
    api.tree(v.vault_id).then((t) => alive && setFolders(foldersOf(t))).catch(() => alive && setFolders([""]));
    return () => {
      alive = false;
    };
  }, [v.vault_id, vault]);

  const folderInput = useRef<HTMLInputElement>(null);
  const folderSel = useRef<{ start: number | null; end: number | null }>({ start: null, end: null });
  const rememberFolder = () => {
    const el = folderInput.current;
    if (el) folderSel.current = { start: el.selectionStart, end: el.selectionEnd };
  };
  const insertFolder = (text: string) => {
    const { value, caret } = insertAt(v.folder, text, folderSel.current.start, folderSel.current.end);
    set({ folder: value });
    folderSel.current = { start: caret, end: caret };
    window.setTimeout(() => {
      folderInput.current?.focus();
      folderInput.current?.setSelectionRange(caret, caret);
    }, 0);
  };
  const pickFolder = (e: React.MouseEvent<HTMLButtonElement>) => {
    const list = folders ?? [""];
    const items: MenuItem[] = [{ label: vault ? `Folders in ${vault.name}` : "Pick a vault first", disabled: true }];
    if (vault) {
      for (const f of list.slice(0, 300)) {
        items.push({ label: f || "Vault root", icon: f ? "folder" : "inventory_2", action: () => set({ folder: f }) });
      }
      if (folders === null) items.push({ label: "Loading…", disabled: true });
    }
    openMenu(e, items);
  };

  // The content editor: references go in at the caret.
  const view = useRef<EditorView | null>(null);
  // The caret was placed by the user (click or key in the editor); until then references go at the end. Focus alone
  // doesn't count: the editor may take focus with its caret at the start.
  const touched = useRef(false);
  useEffect(() => {
    touched.current = false;
  }, [nodeId]);
  const insertContent = (text: string) => {
    const ed = view.current;
    if (!ed) return set({ content: v.content + text });
    const end = ed.state.doc.length;
    const { from, to } = touched.current ? ed.state.selection.main : { from: end, to: end };
    ed.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length } });
    ed.focus();
  };

  // Append stays offered for a node that started as an older append node (stored as older_append once edited), so
  // moving through the choices with the arrow keys never loses it.
  const options = ifExistsOptions(v);
  const current = options.find((o) => o.id === v.if_exists) ?? IF_EXISTS_OPTIONS[0];
  const onModeKey = (e: React.KeyboardEvent) => {
    const dir = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const i = options.findIndex((o) => o.id === v.if_exists);
    const next = options[(i + dir + options.length) % options.length].id;
    const group = e.currentTarget as HTMLElement;
    set({ if_exists: next });
    window.setTimeout(() => group.querySelector<HTMLButtonElement>(`[data-mode="${next}"]`)?.focus(), 0);
  };

  const error = writeDocError(v);
  const written = step?.status === "done" && typeof step.path === "string" && step.path ? step.path : null;
  const writtenVault = (step?.vault_id as string | undefined) || v.vault_id;
  const open = () => {
    if (written && writtenVault) useApp.getState().navigate({ module: "vault", vaultId: writtenVault, file: written });
  };

  return (
    <div className="wf-writedoc" data-node={nodeId}>
      {legacy && (
        <p className="muted tiny wf-writedoc-note">
          <Icon name="history" size={14} /> Made before the new Write a doc: it keeps working as it did. Changing a setting saves it in the new form.
        </p>
      )}
      <label className="wf-field">
        <span className="field-label">Vault</span>
        <select className="select" value={v.vault_id} onChange={(e) => set({ vault_id: e.target.value })}>
          <option value="">Choose a vault…</option>
          {vaults.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
        </select>
        {!vaults.length && <span className="muted tiny">No vaults yet: add one from Vaults in the sidebar.</span>}
        {vault?.exists === false && <span className="wf-field-error small"><Icon name="error" size={14} /> This vault's folder is missing.</span>}
      </label>
      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-folder`}>Folder</span>
        <div className="wf-cond-value">
          <input ref={folderInput} className="input" value={v.folder} placeholder="Vault root" aria-labelledby={`${nodeId}-folder`}
            onChange={(e) => (set({ folder: e.target.value }), rememberFolder())} onSelect={rememberFolder} onKeyUp={rememberFolder}
            onClick={rememberFolder} onBlur={rememberFolder} />
          <button type="button" className="icon-button" aria-haspopup="menu" title="Pick a folder of the vault" aria-label="Pick a folder"
            onMouseDown={(e) => e.preventDefault()} onClick={pickFolder}>
            <Icon name="folder_open" size={18} />
          </button>
          <button type="button" className="icon-button" aria-haspopup="menu" title="Insert a reference (date, input, an earlier node…)"
            aria-label="Insert a reference into Folder" onMouseDown={(e) => e.preventDefault()} onClick={(e) => openMenu(e, refItems(refs, insertFolder))}>
            <Icon name="data_object" size={18} />
          </button>
        </div>
        <span className="muted tiny">Missing folders are created. Empty = the vault root.</span>
      </div>
      <div className="wf-field">
        <span className="field-label">File name</span>
        <ValueInput value={v.name} onChange={(name) => set({ name })} refs={refs} placeholder="Workflow output {{date}}" label="File name" />
        <span className="muted tiny wf-writedoc-target" title={targetPreview(v)}>
          <Icon name="description" size={14} /> {vault ? `${vault.name} / ` : ""}{targetPreview(v)}
        </span>
      </div>
      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-exists`}>If the note exists</span>
        <div className={`segmented small wf-writedoc-modes${options.length > 3 ? " is-four" : ""}`} role="radiogroup" aria-labelledby={`${nodeId}-exists`} onKeyDown={onModeKey}>
          {options.map((o) => (
            <button key={o.id} type="button" role="radio" data-mode={o.id} aria-checked={v.if_exists === o.id} tabIndex={v.if_exists === o.id ? 0 : -1}
              className={v.if_exists === o.id ? "active" : ""} onClick={() => set({ if_exists: o.id as IfExists })}>
              <Icon name={o.icon} size={16} /> {o.label}
            </button>
          ))}
        </div>
        <span className="muted tiny">{current.hint}</span>
      </div>
      <div className="wf-field">
        <div className="wf-writedoc-label">
          <span className="field-label">Content</span>
          <button type="button" className="icon-button" aria-haspopup="menu" title="Insert a reference (input, an earlier node, a variable…)"
            aria-label="Insert a reference into Content" onMouseDown={(e) => e.preventDefault()} onClick={(e) => openMenu(e, refItems(refs, insertContent))}>
            <Icon name="data_object" size={18} />
          </button>
        </div>
        <div onPointerDownCapture={() => (touched.current = true)}
          onKeyDownCapture={(e) => { if (e.key !== "Tab" && e.key !== "Escape") touched.current = true; }}>
        <MarkdownBlock docKey={`${nodeId}:content`} value={v.content} onChange={(content) => set({ content })}
          onView={(ed) => (view.current = ed)} placeholder="What goes in the note: {{input}} is the previous node's result" />
        </div>
        <span className="muted tiny">
          {v.if_exists === "append" ? "The step's output is the text it added." : "The step's output is the path it wrote, so later steps can use it."}
        </span>
      </div>
      {error && v.vault_id && (
        <span className="wf-field-error small" role="alert"><Icon name="error" size={14} /> {error}</span>
      )}
      {written && (
        <div className="wf-writedoc-last">
          <Icon name="task" size={16} />
          <span className="wf-writedoc-path" title={written}>{written}</span>
          <button type="button" className="btn btn-small" onClick={open} title="Open the note in its vault">
            <Icon name="open_in_new" size={16} /> Open
          </button>
        </div>
      )}
    </div>
  );
}
