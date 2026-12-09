// Update a doc inspector: the note (vault file picker, or a path template such as a daily note), what to do with
// it (append, prepend, replace all, replace a section, insert below a heading), the heading (typed or picked from
// the note), the content as markdown (with the reference menu), the spacing and what happens when the note or the
// heading is missing. After a run it shows the note it updated with an Open action.
import type { EditorView } from "@codemirror/view";
import { useEffect, useRef, useState } from "react";
import type { Edge } from "@xyflow/react";
import { Icon } from "../components/Icon";
import { MarkdownBlock } from "../components/MarkdownBlock";
import { api } from "../lib/api";
import type { WfStep } from "../lib/workflowTypes";
import { type MenuItem, useApp } from "../store";
import { type RefItem, ValueInput, keyboardMenu, useReferences } from "./ConditionEditor";
import type { FlowNode } from "./flow";
import {
  ACTIONS, type HeadingMissing, type Spacing, type UpdateDocData, headingLabel, headingsOf, isHeadingAction,
  isTemplatePath, updateDocError, updateDocOf,
} from "./updatedoc";
import { VaultFilePicker } from "./VaultFilePicker";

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

export function UpdateDocEditor({ nodeId, data, onChange, nodes, edges, step }: {
  nodeId: string;
  data: Data;
  onChange: (patch: Data) => void;
  nodes: FlowNode[];
  edges: Edge[];
  step?: WfStep;
}) {
  const v = updateDocOf(data);
  const set = (p: Partial<UpdateDocData>) => onChange({ ...v, ...p });
  const refs = useReferences(nodeId, nodes, edges);
  const vaults = useApp((s) => s.vaults);
  const vault = vaults.find((x) => x.id === v.vault_id);
  const action = ACTIONS.find((a) => a.id === v.action) ?? ACTIONS[0];
  const needsHeading = isHeadingAction(v.action);

  // The note can be picked (a fixed file) or typed as a template (e.g. Daily/{{date}}.md).
  const [typed, setTyped] = useState(() => isTemplatePath(v.path));
  useEffect(() => setTyped(isTemplatePath(updateDocOf(data).path)), [nodeId]); // eslint-disable-line react-hooks/exhaustive-deps

  // The headings of a picked note, for the heading menu.
  const [heads, setHeads] = useState<{ level: number; text: string }[] | null>(null);
  const canRead = !!v.vault_id && !!v.path && !isTemplatePath(v.path) && vault?.exists !== false;
  const loadHeadings = () => {
    if (!canRead) return Promise.resolve([] as { level: number; text: string }[]);
    return api.readFile(v.vault_id, v.path).then((f) => headingsOf(f.content ?? "")).catch(() => []);
  };
  useEffect(() => setHeads(null), [v.vault_id, v.path]);
  const pickHeading = (e: React.MouseEvent<HTMLButtonElement>) => {
    const target = e.currentTarget;
    const show = (list: { level: number; text: string }[]) => {
      const items: MenuItem[] = [{
        label: canRead ? `Headings in ${v.path.split("/").pop()}`
          : isTemplatePath(v.path) ? "Headings are listed for a picked note, not a path template" : "Pick a note first",
        disabled: true,
      }];
      const current = headingLabel(v.heading).toLowerCase();
      for (const h of list.slice(0, 200)) {
        const spec = `${"#".repeat(h.level)} ${h.text}`;
        const isCurrent = !!current && current === spec.toLowerCase();
        items.push({ label: `${"\u2003".repeat(Math.max(0, h.level - 1))}${spec}`, icon: isCurrent ? "check" : "title", action: () => set({ heading: spec }) });
      }
      if (canRead && !list.length) items.push({ label: "This note has no headings yet", disabled: true });
      const r = target.getBoundingClientRect();
      useApp.getState().showMenu({ clientX: r.left, clientY: r.bottom + 4 }, items);
      if (e.detail === 0) window.setTimeout(() => keyboardMenu(target), 0);
    };
    if (heads) return show(heads);
    loadHeadings().then((list) => {
      setHeads(list);
      show(list);
    });
  };

  // The content editor: references go in at the caret (at the end until the user placed it).
  const view = useRef<EditorView | null>(null);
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

  // Arrow keys move through the actions (a radio group: one tab stop).
  const onActionKey = (e: React.KeyboardEvent) => {
    const dir = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const i = ACTIONS.findIndex((a) => a.id === v.action);
    const next = ACTIONS[(i + dir + ACTIONS.length) % ACTIONS.length].id;
    const group = e.currentTarget as HTMLElement;
    set({ action: next });
    window.setTimeout(() => group.querySelector<HTMLButtonElement>(`[data-action="${next}"]`)?.focus(), 0);
  };

  const error = updateDocError(v);
  const updated = step?.status === "done" && typeof step.path === "string" && step.path ? step.path : null;
  const updatedVault = (step?.vault_id as string | undefined) || v.vault_id;
  const open = () => {
    if (updated && updatedVault) useApp.getState().navigate({ module: "vault", vaultId: updatedVault, file: updated });
  };

  return (
    <div className="wf-writedoc wf-updatedoc" data-node={nodeId}>
      <div className="wf-field">
        <div className="wf-writedoc-label">
          <span className="field-label" id={`${nodeId}-note`}>Note</span>
          <button type="button" className="btn btn-small" onClick={() => setTyped(!typed)}
            title={typed ? "Pick an existing note in a vault" : "Type the path, with references such as {{date}} (e.g. a daily note)"}>
            <Icon name={typed ? "search" : "data_object"} size={16} /> {typed ? "Pick a note" : "Path template"}
          </button>
        </div>
        {typed ? (
          <>
            <select className="select" value={v.vault_id} aria-label="Vault" onChange={(e) => set({ vault_id: e.target.value })}>
              <option value="">Choose a vault…</option>
              {vaults.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
            <ValueInput value={v.path} onChange={(path) => set({ path })} refs={refs} placeholder="Daily/{{date}}.md" label="Note path" />
            <span className="muted tiny">Vault-relative path; references are filled in when the step runs. Without an extension the note gets .md.</span>
          </>
        ) : (
          <>
            <VaultFilePicker id={`${nodeId}-note-input`} label="Note to update"
              value={v.vault_id && v.path ? { vault_id: v.vault_id, path: v.path } : null}
              onChange={(f) => set({ vault_id: f?.vault_id ?? "", path: f?.path ?? "" })} />
            <span className="muted tiny">Only notes inside your vaults. Type part of a name or folder; ↑ ↓ and Enter to pick.</span>
          </>
        )}
        {vault?.exists === false && <span className="wf-field-error small"><Icon name="error" size={14} /> This vault's folder is missing.</span>}
      </div>

      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-action`}>Action</span>
        <div className="segmented small wf-updatedoc-actions" role="radiogroup" aria-labelledby={`${nodeId}-action`} onKeyDown={onActionKey}>
          {ACTIONS.map((a) => (
            <button key={a.id} type="button" role="radio" data-action={a.id} aria-checked={v.action === a.id} tabIndex={v.action === a.id ? 0 : -1}
              className={v.action === a.id ? "active" : ""} title={a.hint} onClick={() => set({ action: a.id })}>
              <Icon name={a.icon} size={16} /> <span>{a.label}</span>
            </button>
          ))}
        </div>
        <span className="muted tiny">{action.hint}</span>
      </div>

      {needsHeading && (
        <div className="wf-field">
          <span className="field-label">Heading</span>
          <div className="wf-updatedoc-heading">
            <ValueInput value={v.heading} onChange={(heading) => set({ heading })} refs={refs} placeholder="## Log" label="Heading" />
            <button type="button" className="icon-button" aria-haspopup="menu" title="Pick a heading in the note" aria-label="Pick a heading"
              onMouseDown={(e) => e.preventDefault()} onClick={pickHeading}>
              <Icon name="format_list_bulleted" size={18} />
            </button>
          </div>
          <span className="muted tiny">
            {parseLevelHint(v.heading)}
          </span>
          <label className="wf-field">
            <span className="field-label">If the heading is missing</span>
            <select className="select" value={v.if_heading_missing} onChange={(e) => set({ if_heading_missing: e.target.value as HeadingMissing })}>
              <option value="add">Add it at the end of the note</option>
              <option value="fail">Stop the run</option>
            </select>
          </label>
        </div>
      )}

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
      </div>

      {v.action !== "replace_all" && (
        <label className="wf-field">
          <span className="field-label">Spacing</span>
          <select className="select" value={v.spacing} onChange={(e) => set({ spacing: e.target.value as Spacing })}>
            <option value="paragraph">Blank line around the content</option>
            <option value="line">Line break only (add to a list)</option>
          </select>
        </label>
      )}

      <div className="wf-sched-mode wf-agg-switch">
        <span className="field-label">Missing note</span>
        <span className="spacer" />
        <button type="button" className="switch-row" role="switch" aria-checked={v.create_if_missing}
          title="When the note doesn't exist: create it, or stop the run" onClick={() => set({ create_if_missing: !v.create_if_missing })}>
          <span className={`toggle small${v.create_if_missing ? " on" : ""}`}><span /></span>
          Create it
        </button>
      </div>
      <span className="muted tiny">
        {v.create_if_missing
          ? needsHeading ? "A missing note is created with the heading and the content." : "A missing note is created with the content."
          : "A missing note stops the run; nothing is written."}{" "}
        The step's output is the path it updated.
      </span>

      {error && (v.vault_id || v.path) && (
        <span className="wf-field-error small" role="alert"><Icon name="error" size={14} /> {error}</span>
      )}
      {updated && (
        <div className="wf-writedoc-last">
          <Icon name="task" size={16} />
          <span className="wf-writedoc-path" title={updated}>{updated}</span>
          <button type="button" className="btn btn-small" onClick={open} title="Open the note in its vault">
            <Icon name="open_in_new" size={16} /> Open
          </button>
        </div>
      )}
    </div>
  );
}

function parseLevelHint(heading: string): string {
  const label = headingLabel(heading);
  if (!label) return "Type it as in the note (“## Log”) to match that level only, or just the text to match any level.";
  return /^#/.test(label) ? `Matches the heading “${label}” (that level only).` : `Matches a “${label}” heading of any level.`;
}
