// AGGREGATE TEXT inspector: separator, headers, order, an optional template and a live preview of the combined
// text, built on the backend from the outputs of the connected nodes in the workflow's latest run.
import { useEffect, useState } from "react";
import type { Edge } from "@xyflow/react";
import { workflowApi } from "../lib/api";
import type { AggregatePreview } from "../lib/workflowTypes";
import { type AggregateData, type AggregateOrder, MAX_SEPARATOR, SEPARATOR_PRESETS, aggregateOf, escapeSeparator, presetOf, unescapeSeparator } from "./aggregate";
import { Icon } from "../components/Icon";
import { kindOf, nodeTitle } from "./catalog";
import type { FlowNode } from "./flow";
import { useWorkflows } from "./store";

type Data = Record<string, unknown>;

export function AggregateEditor({ nodeId, workflowId, data, onChange, nodes, edges }: {
  nodeId: string;
  workflowId?: string;
  data: Data;
  onChange: (patch: Data) => void;
  nodes: FlowNode[];
  edges: Edge[];
}) {
  const a = aggregateOf(data);
  const set = (p: Partial<AggregateData>) => onChange({ ...a, ...p });
  const [custom, setCustom] = useState(() => presetOf(a.separator) === "custom");
  const preset = custom ? "custom" : presetOf(a.separator);
  // The custom separator as typed (escaped), kept while typing so "\" alone doesn't jump around.
  const [typed, setTyped] = useState(() => escapeSeparator(a.separator));
  useEffect(() => {
    if (unescapeSeparator(typed) !== a.separator) setTyped(escapeSeparator(a.separator));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [a.separator]);

  // Nodes connected into this one, in connection order (the default order of the parts).
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const sources = [...new Set(edges.filter((e) => e.target === nodeId).map((e) => e.source))];
  const sourceInfo = sources.map((s) => {
    const n = byId.get(s);
    return n ? { name: nodeTitle({ type: n.data.wtype, data: n.data.config }), icon: kindOf(n.data.wtype).icon } : { name: s, icon: "help" };
  });

  const [preview, setPreview] = useState<AggregatePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const live = useWorkflows((s) => (workflowId ? s.live[workflowId] : undefined));
  const runKey = live ? `${live.id}:${live.status}` : "";
  const dataKey = JSON.stringify(a);
  const edgeKey = sources.join(",");
  useEffect(() => {
    if (!workflowId) return;
    let gone = false;
    const t = window.setTimeout(() => {
      workflowApi
        .aggregatePreview(workflowId, { node_id: nodeId, data: { ...a } })
        .then((p) => !gone && (setPreview(p), setPreviewError(null)))
        .catch((e) => !gone && setPreviewError(e instanceof Error ? e.message : String(e)));
    }, 350);
    return () => {
      gone = true;
      window.clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflowId, nodeId, dataKey, runKey, edgeKey]);

  return (
    <div className="wf-agg" data-node={nodeId}>
      <span className="muted tiny">
        Waits for every connected branch, then combines what arrived into one text. Branches skipped by an IF or CASE are left out.
      </span>
      <div className="wf-field">
        <span className="field-label">Inputs{sources.length ? ` (${sources.length})` : ""}</span>
        {sources.length ? (
          <ol className="wf-agg-sources small" aria-label="Connected inputs">
            {sourceInfo.map((src, i) => {
              const missed = !!preview?.run_id && preview.parts.find((p) => p.node_id === sources[i])?.sample;
              return (
                <li key={sources[i]}>
                  <span className="wf-agg-num">{i + 1}</span>
                  <Icon name={src.icon} size={15} className="muted" />
                  <span className="wf-agg-name" title={src.name}>{src.name}</span>
                  {missed && <span className="muted tiny" title="This node didn't run in the latest run: its part would be left out">not in last run</span>}
                </li>
              );
            })}
          </ol>
        ) : (
          <span className="muted tiny">Nothing is connected yet: connect two or more nodes into this one.</span>
        )}
        {sources.length === 1 && <span className="muted tiny">Only one input: connect another node to combine texts.</span>}
      </div>
      <label className="wf-field">
        <span className="field-label">Order</span>
        <select className="select" value={a.order} onChange={(e) => set({ order: e.target.value as AggregateOrder })}>
          <option value="connection">By connection (as listed above)</option>
          <option value="arrival">By arrival (first to finish first)</option>
        </select>
      </label>
      <label className="wf-field">
        <span className="field-label">Separator</span>
        <select className="select" value={preset} aria-label="Separator"
          onChange={(e) => {
            const id = e.target.value;
            if (id === "custom") {
              setCustom(true);
              return;
            }
            setCustom(false);
            set({ separator: SEPARATOR_PRESETS.find((p) => p.id === id)?.value ?? "" });
          }}>
          {SEPARATOR_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          <option value="custom">Custom…</option>
        </select>
      </label>
      {preset === "custom" && (
        <label className="wf-field">
          <span className="field-label">Custom separator</span>
          <input className="input mono" value={typed} maxLength={MAX_SEPARATOR * 2} aria-label="Custom separator" placeholder="e.g. \n\n***\n\n"
            onChange={(e) => {
              setTyped(e.target.value);
              set({ separator: unescapeSeparator(e.target.value).slice(0, MAX_SEPARATOR) });
            }} />
          <span className="muted tiny">Type \n for a new line and \t for a tab.</span>
        </label>
      )}
      <div className="wf-sched-mode wf-agg-switch">
        <span className="field-label">Headers</span>
        <span className="spacer" />
        <button type="button" className="switch-row" role="switch" aria-checked={a.include_headers}
          title="Start each part with the name of the node it came from" onClick={() => set({ include_headers: !a.include_headers })}>
          <span className={`toggle small${a.include_headers ? " on" : ""}`}><span /></span>
          Node name before each part
        </button>
      </div>
      <label className="wf-field">
        <span className="field-label">Template (optional)</span>
        <textarea className="input" rows={2} value={a.template} placeholder="{{inputs}}" onChange={(e) => set({ template: e.target.value })} />
        <span className="muted tiny">
          Leave empty to pass the combined text on. <code>{"{{inputs}}"}</code> is the combined text, <code>{"{{count}}"}</code> how many parts;{" "}
          <code>{"{{date}}"}</code>, <code>{"{{time}}"}</code> and node references work too.
        </span>
      </label>

      {workflowId && (
        <div className="wf-cond-preview">
          <div className="wf-cond-preview-head">
            <span className="field-label">Preview</span>
            <span className="spacer" />
            {preview && !preview.error && sources.length > 0 && (
              <span className="muted tiny">{(() => {
                const got = preview.parts.filter((p) => !p.sample).length;
                return preview.run_id ? `${got} of ${preview.parts.length} part${preview.parts.length === 1 ? "" : "s"} from the last run` : `${preview.parts.length} placeholder${preview.parts.length === 1 ? "" : "s"}`;
              })()}</span>
            )}
          </div>
          {previewError ? (
            <span className="danger-text small">{previewError}</span>
          ) : !preview ? (
            <span className="muted tiny">Building…</span>
          ) : (
            <>
              <span className="muted tiny">
                {preview.run_id
                  ? `With the latest run (${preview.run_started_at ? new Date(preview.run_started_at).toLocaleString() : "just now"})${preview.parts.some((p) => p.sample) ? "; nodes that didn't run show a placeholder" : ""}.`
                  : "No run yet: placeholders stand in for each input."}
              </span>
              {preview.error ? <span className={sources.length ? "danger-text small" : "muted tiny"}>{preview.error}</span> : <pre className="wf-pre wf-agg-preview" aria-label="Combined text preview" tabIndex={0}>{preview.text || "(empty)"}</pre>}
            </>
          )}
        </div>
      )}
    </div>
  );
}
