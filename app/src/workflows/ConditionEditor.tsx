// IF inspector: the condition builder. Each condition is "<value> <operator> <value>"; values are templates with
// an "insert reference" menu (input, trigger, earlier nodes by name, variables, date / time). A live preview
// evaluates the conditions on the backend against the workflow's latest run.
import { useEffect, useMemo, useRef, useState } from "react";
import type { Edge } from "@xyflow/react";
import { Icon } from "../components/Icon";
import { workflowApi } from "../lib/api";
import type { ConditionPreview } from "../lib/workflowTypes";
import { type MenuItem, useApp } from "../store";
import { caseRef } from "./cases";
import { kindOf, nodeTitle } from "./catalog";
import {
  type CondOp, type Condition, type MatchMode, MAX_CONDITIONS, OPS, conditionsOf, insertAt, matchOf, newCondition, nodeRef, opInfo,
  upstreamOf, variablesIn,
} from "./conditions";
import type { FlowNode } from "./flow";
import { useWorkflows } from "./store";

type Data = Record<string, unknown>;

export interface RefItem {
  label: string;
  value: string;
  icon: string;
}

/** Keyboard use of the shared context menu: focus its first entry, arrows / Home / End move, Escape returns to the opener. */
export function keyboardMenu(opener: HTMLElement | null) {
  const menu = document.querySelector<HTMLElement>(".menu[role=menu]");
  if (!menu) return;
  const entries = () => Array.from(menu.querySelectorAll<HTMLButtonElement>(".menu-item:not(:disabled)"));
  entries()[0]?.focus();
  menu.addEventListener("keydown", (ev) => {
    const list = entries();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    const go = (i: number) => (ev.preventDefault(), list[(i + list.length) % list.length]?.focus());
    if (ev.key === "ArrowDown") go(at + 1);
    else if (ev.key === "ArrowUp") go(at - 1);
    else if (ev.key === "Home") go(0);
    else if (ev.key === "End") go(list.length - 1);
    else if (ev.key === "Tab") (ev.preventDefault(), useApp.getState().closeMenu(), opener?.focus());
    else if (ev.key === "Escape") window.setTimeout(() => opener?.focus(), 0);
  });
}

/** A template input with an "insert reference" button: the reference goes in at the caret. */
export function ValueInput({ value, onChange, refs, placeholder, label, mono }: {
  value: string;
  onChange: (v: string) => void;
  refs: { section: string; items: RefItem[] }[];
  placeholder?: string;
  label: string;
  mono?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const sel = useRef<{ start: number | null; end: number | null }>({ start: null, end: null });
  const remember = () => {
    const el = input.current;
    if (el) sel.current = { start: el.selectionStart, end: el.selectionEnd };
  };
  const insert = (text: string) => {
    const { value: next, caret } = insertAt(value, text, sel.current.start, sel.current.end);
    onChange(next);
    sel.current = { start: caret, end: caret };
    window.setTimeout(() => {
      const el = input.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(caret, caret);
    }, 0);
  };
  const button = useRef<HTMLButtonElement>(null);
  const open = (e: React.MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const items: MenuItem[] = [];
    for (const sec of refs) {
      if (!sec.items.length) continue;
      if (items.length) items.push({ separator: true });
      items.push({ label: sec.section, disabled: true });
      for (const it of sec.items) items.push({ label: it.label, icon: it.icon, action: () => insert(it.value) });
    }
    useApp.getState().showMenu({ clientX: r.left, clientY: r.bottom + 4 }, items);
    // Opened from the keyboard (Enter / Space): move the focus into the menu, arrows move between the entries.
    if (e.detail === 0) window.setTimeout(() => keyboardMenu(button.current), 0);
  };
  return (
    <div className="wf-cond-value">
      <input ref={input} className={`input${mono ? " mono" : ""}`} value={value} placeholder={placeholder} aria-label={label}
        onChange={(e) => (onChange(e.target.value), remember())} onSelect={remember} onKeyUp={remember} onClick={remember} onBlur={remember} />
      <button ref={button} type="button" className="icon-button" aria-haspopup="menu" title="Insert a reference (input, an earlier node, a variable…)" aria-label={`Insert a reference into ${label}`}
        onMouseDown={(e) => e.preventDefault()} onClick={open}>
        <Icon name="data_object" size={18} />
      </button>
    </div>
  );
}

/** The "insert reference" menu entries of a node: the run's values, earlier nodes (nearest first), the variables the
 * workflow mentions and the date / time. */
export function useReferences(nodeId: string, nodes: FlowNode[], edges: Edge[]): { section: string; items: RefItem[] }[] {
  return useMemo(() => {
    const up = upstreamOf(nodeId, nodes, edges);
    const vars = variablesIn(nodes.map((n) => n.data.config));
    return [
      { section: "This run", items: [
        { label: "Input (what reaches this node)", value: "{{input}}", icon: "input" },
        { label: "Trigger payload", value: "{{trigger}}", icon: "bolt" },
      ] },
      { section: "Earlier nodes", items: up.flatMap((n) => {
        const title = nodeTitle({ type: n.data.wtype, data: n.data.config });
        const named = typeof n.data.config.title === "string" ? (n.data.config.title as string) : undefined;
        const item = { label: title, value: nodeRef(n, named), icon: kindOf(n.data.wtype).icon };
        // A CASE node also gives the label of the case that matched.
        if (n.data.wtype === "op.case") return [item, { label: `${title}: matched case`, value: caseRef(n, named), icon: "label" }];
        // A Write a doc node also gives the path it wrote (its output too, except for older append nodes).
        if (n.data.wtype === "vault.write" || n.data.wtype === "doc.update") return [item, { label: `${title}: path written`, value: nodeRef(n, named).replace(/\}\}$/, ".path}}"), icon: "description" }];
        // A Run in terminal node also gives the command's exit code.
        if (n.data.wtype === "terminal.run" || n.data.wtype === "repo.command") return [item, { label: `${title}: exit code`, value: nodeRef(n, named).replace(/\}\}$/, ".code}}"), icon: "tag" }];
        return [item];
      }) },
      { section: "Variables", items: vars.map((v) => ({ label: v, value: `{{var.${v}}}`, icon: "variables" })) },
      { section: "Other", items: [
        { label: "Today's date", value: "{{date}}", icon: "calendar_today" },
        { label: "Time now", value: "{{time}}", icon: "schedule" },
        { label: "Workflow name", value: "{{workflow}}", icon: "conversion_path" },
      ] },
    ];
  }, [nodeId, nodes, edges]);
}

export function ResultChip({ value }: { value: boolean | null | undefined }) {
  if (value === null || value === undefined) return <span className="wf-exit-label wf-exit-inline is-idle">?</span>;
  return <span className={`wf-exit-label wf-exit-inline is-taken wf-exit-${value ? "true" : "false"}`}>{value ? "TRUE" : "FALSE"}</span>;
}

const clip = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n)}…` : s);
export const shown = (s: string) => (s === "" ? "(empty)" : `“${clip(s.replace(/\s+/g, " "))}”`);

export function ConditionEditor({ nodeId, workflowId, data, onChange, nodes, edges, embedded, evaluated, label = "Conditions" }: {
  nodeId: string;
  workflowId?: string;
  data: Data;
  onChange: (patch: Data) => void;
  nodes: FlowNode[];
  edges: Edge[];
  /** Inside another editor (a CASE's case): no preview of its own, no help text; ``evaluated`` gives the results. */
  embedded?: boolean;
  evaluated?: Pick<ConditionPreview, "conditions"> | null;
  label?: string;
}) {
  const conds = conditionsOf(data);
  const match = matchOf(data);
  const set = (next: Condition[], m: MatchMode = match) => onChange({ conditions: next, match: m, left: undefined, op: undefined, right: undefined });
  const patch = (i: number, p: Partial<Condition>) => set(conds.map((c, j) => (j === i ? { ...c, ...p } : c)));

  const refs = useReferences(nodeId, nodes, edges);

  // Live preview against the latest run (re-checked when the conditions, the test input or the run change).
  const [testInput, setTestInput] = useState("");
  const [useTest, setUseTest] = useState(false);
  const [preview, setPreview] = useState<ConditionPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const live = useWorkflows((s) => (workflowId ? s.live[workflowId] : undefined));
  const runKey = live ? `${live.id}:${live.status}` : "";
  const dataKey = JSON.stringify({ conds, match });
  useEffect(() => {
    if (!workflowId || embedded) return;
    let gone = false;
    const t = window.setTimeout(() => {
      workflowApi
        .conditionPreview(workflowId, { node_id: nodeId, data: { conditions: conds, match }, ...(useTest ? { input: testInput } : {}) })
        .then((p) => !gone && (setPreview(p), setPreviewError(null)))
        .catch((e) => !gone && setPreviewError(e instanceof Error ? e.message : String(e)));
    }, 350);
    return () => {
      gone = true;
      window.clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflowId, nodeId, dataKey, useTest, testInput, runKey, embedded]);
  const results = embedded ? evaluated : preview;

  return (
    <div className="wf-cond" data-node={nodeId}>
      <div className="wf-field">
        <span className="field-label">{label}</span>
        {conds.length > 1 && (
          <div className="wf-cond-match">
            <span>{embedded ? "Holds when" : "Leave by TRUE when"}</span>
            <select className="select" value={match} onChange={(e) => set(conds, e.target.value as MatchMode)} aria-label="Match">
              <option value="all">all conditions are true</option>
              <option value="any">any condition is true</option>
            </select>
          </div>
        )}
        {!conds.length && <span className="wf-field-error small"><Icon name="error" size={16} /> No condition yet: add one, {embedded ? "a case" : "an IF"} without a condition fails when it runs.</span>}
        {conds.map((c, i) => {
          const info = opInfo(c.op);
          const res = results?.conditions[i];
          return (
            <div key={i} className="wf-cond-item" data-index={i}>
              <div className="wf-cond-head">
                <span className={`wf-cond-join${i ? " is-join" : ""}`}>{i === 0 ? "If" : match === "any" ? "Or" : "And"}</span>
                <span className="spacer" />
                {conds.length > 1 && (
                  <button type="button" className="icon-button danger" title="Remove this condition" aria-label={`Remove condition ${i + 1}`}
                    onClick={() => set(conds.filter((_, j) => j !== i))}>
                    <Icon name="close" size={16} />
                  </button>
                )}
              </div>
              <ValueInput label={`Condition ${i + 1} value`} value={c.left} onChange={(v) => patch(i, { left: v })} refs={refs} placeholder="{{input}}" />
              <div className="wf-cond-row">
                <select className="select" value={c.op} onChange={(e) => patch(i, { op: e.target.value as CondOp })} aria-label={`Condition ${i + 1} operator`}>
                  <optgroup label="Text">{OPS.filter((o) => o.kind === "text" || o.kind === "regex").map((o) => <option key={o.op} value={o.op}>{o.label}</option>)}</optgroup>
                  <optgroup label="Empty">{OPS.filter((o) => o.kind === "empty").map((o) => <option key={o.op} value={o.op}>{o.label}</option>)}</optgroup>
                  <optgroup label="Number">{OPS.filter((o) => o.kind === "number").map((o) => <option key={o.op} value={o.op}>{o.label}</option>)}</optgroup>
                </select>
                {(info.kind === "text" || info.kind === "regex") ? (
                  <button type="button" className={`icon-button wf-cond-case${c.case_sensitive ? " active" : ""}`} aria-pressed={c.case_sensitive}
                    title={c.case_sensitive ? "Case sensitive: “Done” and “done” differ" : "Ignores case: “Done” and “done” match. Click to match case exactly"}
                    aria-label={`Condition ${i + 1}: match case`} onClick={() => patch(i, { case_sensitive: !c.case_sensitive })}>
                    Aa
                  </button>
                ) : <span className="wf-cond-case" aria-hidden />}
              </div>
              {info.right && (
                <ValueInput label={`Condition ${i + 1} compared value`} value={c.right} onChange={(v) => patch(i, { right: v })} refs={refs} mono={info.kind === "regex"}
                  placeholder={info.kind === "regex" ? "a regular expression, e.g. ^done" : info.kind === "number" ? "a number, e.g. 10" : "text"} />
              )}
              {res && (
                <div className="wf-cond-eval tiny muted" title={res.error ?? undefined}>
                  <ResultChip value={res.result} />
                  {res.error ? <span className="danger-text">{res.error}</span> : (
                    <span>{shown(res.left)}{info.right ? <> {info.label} {shown(res.right)}</> : <> {info.label}</>}</span>
                  )}
                  {res.missing?.length ? <span title="Not set in that run: read as empty"> · no value: {res.missing.join(", ")}</span> : null}
                </div>
              )}
            </div>
          );
        })}
        <button type="button" className="btn btn-small wf-cond-add" disabled={conds.length >= MAX_CONDITIONS} onClick={() => set([...conds, newCondition()])}>
          <Icon name="add" size={16} /> Add condition
        </button>
        {!embedded && <span className="muted tiny">
          Values can use {"{{input}}"}, {"{{trigger}}"}, an earlier node ({"{{node.\"Name\"}}"}) or a variable ({"{{var.NAME}}"}). The input passes on
          unchanged through the TRUE or the FALSE exit.
        </span>}
      </div>

      {workflowId && !embedded && (
        <div className="wf-cond-preview">
          <div className="wf-cond-preview-head">
            <span className="field-label">Preview</span>
            <span className="spacer" />
            {preview && <ResultChip value={preview.result} />}
          </div>
          {previewError ? (
            <span className="danger-text small">{previewError}</span>
          ) : !preview ? (
            <span className="muted tiny">Checking…</span>
          ) : (
            <>
              <span className="muted tiny">
                {useTest ? "With the test input below." : preview.run_id
                  ? `With the latest run (${preview.run_started_at ? new Date(preview.run_started_at).toLocaleString() : "just now"}).`
                  : "No run yet: run the workflow once to preview with real data."}
              </span>
              {!useTest && preview.run_id && <span className="tiny wf-cond-input">Input: {shown(preview.input)}</span>}
              {preview.error && <span className="danger-text small">{preview.error}</span>}
            </>
          )}
          <label className="check">
            <input type="checkbox" checked={useTest} onChange={(e) => setUseTest(e.target.checked)} /> Try another input
          </label>
          {useTest && (
            <textarea className="input" rows={2} value={testInput} placeholder="Text used as {{input}}" onChange={(e) => setTestInput(e.target.value)} aria-label="Test input" />
          )}
        </div>
      )}
    </div>
  );
}
