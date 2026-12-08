// CASE inspector: a list of labelled cases, each a group of conditions (the IF condition builder, embedded).
// Cases can be added, removed, renamed and reordered. A live preview evaluates every case on the backend against
// the workflow's latest run and shows which case matched.
import { useEffect, useRef, useState } from "react";
import type { Edge } from "@xyflow/react";
import { Icon } from "../components/Icon";
import { workflowApi } from "../lib/api";
import type { CasePreview } from "../lib/workflowTypes";
import { type Case, type CaseMatch, MAX_CASES, MAX_LABEL, caseConditionsText, caseMatchOf, caseRef, casesOf, duplicateLabels, labelOf, moveCase, newCase } from "./cases";
import { ConditionEditor, ResultChip, shown } from "./ConditionEditor";
import type { MatchMode } from "./conditions";
import type { FlowNode } from "./flow";
import { useWorkflows } from "./store";

type Data = Record<string, unknown>;

export function CaseEditor({ nodeId, workflowId, data, onChange, nodes, edges }: {
  nodeId: string;
  workflowId?: string;
  data: Data;
  onChange: (patch: Data) => void;
  nodes: FlowNode[];
  edges: Edge[];
}) {
  const cases = casesOf(data);
  const match = caseMatchOf(data);
  const set = (next: Case[], m: CaseMatch = match) => onChange({ cases: next, match: m });
  const patch = (i: number, p: Partial<Case>) => set(cases.map((c, j) => (j === i ? { ...c, ...p } : c)));
  const dups = duplicateLabels(cases);
  // Collapsed cases, by position (follows a case when it moves).
  const [closed, setClosed] = useState<boolean[]>([]);
  const move = (from: number, to: number) => {
    set(moveCase(cases, from, to));
    setClosed((c) => moveCase(Array.from({ length: cases.length }, (_, i) => !!c[i]), from, to));
  };
  const remove = (i: number) => {
    set(cases.filter((_, j) => j !== i));
    setClosed((c) => c.filter((_, j) => j !== i));
  };
  // The label of a case just added gets the focus, so it can be named right away.
  const focusNext = useRef<number | null>(null);
  const labelRefs = useRef<(HTMLInputElement | null)[]>([]);
  useEffect(() => {
    const i = focusNext.current;
    if (i === null) return;
    focusNext.current = null;
    labelRefs.current[i]?.focus();
    labelRefs.current[i]?.select();
  });
  const add = () => {
    focusNext.current = cases.length;
    set([...cases, newCase(cases)]);
    setClosed((cl) => [...cl.slice(0, cases.length), false]);
  };
  const toggle = (i: number) => setClosed((cl) => { const n = [...cl]; n[i] = !cl[i]; return n; });
  const self = nodes.find((n) => n.id === nodeId);
  const named = typeof self?.data.config.title === "string" ? (self.data.config.title as string) : undefined;

  // Live preview against the latest run.
  const [testInput, setTestInput] = useState("");
  const [useTest, setUseTest] = useState(false);
  const [preview, setPreview] = useState<CasePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const live = useWorkflows((s) => (workflowId ? s.live[workflowId] : undefined));
  const runKey = live ? `${live.id}:${live.status}` : "";
  const dataKey = JSON.stringify({ cases, match });
  useEffect(() => {
    if (!workflowId) return;
    let gone = false;
    const t = window.setTimeout(() => {
      workflowApi
        .conditionPreview(workflowId, { node_id: nodeId, data: { cases, match }, ...(useTest ? { input: testInput } : {}) })
        .then((p) => !gone && (setPreview(p as CasePreview), setPreviewError(null)))
        .catch((e) => !gone && setPreviewError(e instanceof Error ? e.message : String(e)));
    }, 350);
    return () => {
      gone = true;
      window.clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflowId, nodeId, dataKey, useTest, testInput, runKey]);
  // Results only line up with the cases they were computed for.
  const fresh = preview?.cases && preview.cases.length === cases.length ? preview.cases : undefined;

  return (
    <div className="wf-cond wf-case-editor" data-node={nodeId}>
      <div className="wf-field">
        <span className="field-label">Cases</span>
        {cases.length > 1 && (
          <div className="wf-cond-match">
            <span>Match</span>
            <select className="select" value={match} onChange={(e) => set(cases, e.target.value as CaseMatch)} aria-label="Which cases match">
              <option value="first">first case that holds</option>
              <option value="any">every case that holds</option>
            </select>
          </div>
        )}
        {cases.length > 1 && (
          <span className="muted tiny">
            {match === "first"
              ? "Cases are checked top to bottom; the first one that holds gives the label."
              : "Every case is checked; the labels of all that hold are listed, joined by “, ”."}
          </span>
        )}
        {!cases.length && <span className="wf-field-error small"><Icon name="error" size={16} /> No case yet: add one, a CASE without a case fails when it runs.</span>}
        {cases.map((c, i) => {
          const res = fresh?.[i];
          const open = !closed[i];
          const name = labelOf(c, i);
          const dup = dups.has(name.toLowerCase());
          return (
            <div key={i} className={`wf-case${res && !res.skipped && res.result ? " is-match" : ""}`} data-index={i}>
              <div className="wf-case-head">
                <button type="button" className="icon-button" aria-expanded={open} aria-label={`${open ? "Collapse" : "Expand"} ${name}`}
                  title={open ? "Collapse" : "Expand"} onClick={() => toggle(i)}>
                  <Icon name={open ? "expand_less" : "expand_more"} size={18} />
                </button>
                <span className="wf-case-num" aria-hidden="true">{i + 1}</span>
                <input ref={(el) => { labelRefs.current[i] = el; }} className={`input wf-case-label${dup ? " invalid" : ""}`} value={c.label}
                  aria-invalid={dup || undefined} maxLength={MAX_LABEL} aria-label={`Case ${i + 1} label`}
                  placeholder={`Case ${i + 1}`} onChange={(e) => patch(i, { label: e.target.value })} />
                {res && (res.skipped ? <span className="wf-exit-label wf-exit-inline is-idle" title="Not reached: an earlier case already matched">SKIPPED</span> : <ResultChip value={res.result} />)}
                <button type="button" className="icon-button" disabled={i === 0} title="Move up" aria-label={`Move ${name} up`} onClick={() => move(i, i - 1)}>
                  <Icon name="arrow_upward" size={16} />
                </button>
                <button type="button" className="icon-button" disabled={i === cases.length - 1} title="Move down" aria-label={`Move ${name} down`} onClick={() => move(i, i + 1)}>
                  <Icon name="arrow_downward" size={16} />
                </button>
                <button type="button" className="icon-button danger" title="Remove this case" aria-label={`Remove ${name}`} onClick={() => remove(i)}>
                  <Icon name="close" size={16} />
                </button>
              </div>
              {dup && <span className="wf-field-error tiny"><Icon name="warning" size={14} /> Another case has this label: later nodes can't tell them apart.</span>}
              {!open && (
                <button type="button" className="wf-case-sum muted tiny" onClick={() => toggle(i)} title="Expand to edit the conditions">
                  {caseConditionsText(c, true)}
                </button>
              )}
              {open && (
                <ConditionEditor embedded nodeId={nodeId} workflowId={workflowId} nodes={nodes} edges={edges} label="Conditions"
                  data={{ conditions: c.conditions, match: c.mode }} evaluated={res && !res.skipped ? res : null}
                  onChange={(p) => patch(i, { ...(p.conditions ? { conditions: p.conditions as Case["conditions"] } : {}), ...(p.match ? { mode: p.match as MatchMode } : {}) })} />
              )}
              {open && res?.error && !res.skipped && <span className="danger-text tiny">{res.error}</span>}
            </div>
          );
        })}
        <button type="button" className="btn btn-small wf-cond-add" disabled={cases.length >= MAX_CASES}
          onClick={add}>
          <Icon name="add" size={16} /> Add case
        </button>
        <span className="muted tiny">
          Leaves by TRUE when a case holds, FALSE when none does; the input passes on unchanged. Later nodes read the matched
          label as <code>{caseRef({ id: nodeId }, named)}</code>.
        </span>
      </div>

      {workflowId && (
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
              {preview.result !== null && (
                <span className="small wf-case-matched">
                  {preview.matched?.length ? <>Matched: <strong>{preview.case}</strong></> : "No case matches"}
                </span>
              )}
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
