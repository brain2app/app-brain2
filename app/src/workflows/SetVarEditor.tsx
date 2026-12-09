// SET VARIABLE inspector: the variable name (validated while typing), its value (a template with the reference menu),
// the scope (global = every terminal from now on, or this run only) and, for a global variable, its current value
// with a Clear action.
import { useCallback, useEffect, useState } from "react";
import type { Edge } from "@xyflow/react";
import { Icon } from "../components/Icon";
import { workflowApi } from "../lib/api";
import type { GlobalVar } from "../lib/workflowTypes";
import { reportError } from "../store";
import { ValueInput, useReferences } from "./ConditionEditor";
import type { FlowNode } from "./flow";
import { type SetVarData, type VarScope, MAX_NAME, nameError, sanitizeName, setVarOf } from "./setvar";
import { useWorkflows } from "./store";

type Data = Record<string, unknown>;

export function SetVarEditor({ nodeId, workflowId, data, onChange, nodes, edges }: {
  nodeId: string;
  workflowId?: string;
  data: Data;
  onChange: (patch: Data) => void;
  nodes: FlowNode[];
  edges: Edge[];
}) {
  const v = setVarOf(data);
  const set = (p: Partial<SetVarData>) => onChange({ ...v, ...p });
  const refs = useReferences(nodeId, nodes, edges);
  // A name that can't be saved is kept here (the backend refuses it), the node keeps its last valid name.
  const [typed, setTyped] = useState(v.name);
  useEffect(() => setTyped(v.name), [nodeId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!nameError(typed) && typed !== v.name) setTyped(v.name); // changed elsewhere (undo, another window)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v.name]);
  const error = nameError(typed);
  const onName = (raw: string) => {
    const next = sanitizeName(raw);
    setTyped(next);
    // Saved when valid, or empty (the node is still being set up); a name the backend would refuse isn't saved.
    if (!next || !nameError(next)) set({ name: next });
  };

  // The current global value (refreshed when a run of this workflow changes).
  const [globals, setGlobals] = useState<GlobalVar[] | null>(null);
  const live = useWorkflows((s) => (workflowId ? s.live[workflowId] : undefined));
  const runKey = live ? `${live.id}:${live.status}` : "";
  const load = useCallback(() => {
    workflowApi.vars().then((r) => setGlobals(r.vars)).catch(() => setGlobals([]));
  }, []);
  useEffect(load, [load, runKey]);
  const current = v.name ? globals?.find((g) => g.name === v.name) : undefined;
  const [clearing, setClearing] = useState(false);
  const clear = async () => {
    if (!current) return;
    setClearing(true);
    try {
      await workflowApi.clearVar(current.name);
      load();
    } catch (e) {
      reportError(e);
    } finally {
      setClearing(false);
    }
  };

  const scopes: { id: VarScope; label: string; icon: string }[] = [
    { id: "global", label: "Every terminal", icon: "public" },
    { id: "run", label: "This run only", icon: "replay" },
  ];
  const onScopeKey = (e: React.KeyboardEvent) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const next = v.scope === "global" ? "run" : "global";
    const group = e.currentTarget as HTMLElement; // React clears currentTarget once the handler returns
    set({ scope: next });
    window.setTimeout(() => group.querySelector<HTMLButtonElement>(`[data-scope="${next}"]`)?.focus(), 0);
  };
  const shown = v.name || "NAME";

  return (
    <div className="wf-setvar" data-node={nodeId}>
      <label className="wf-field">
        <span className="field-label">Variable name</span>
        <input className={`input mono${error && typed ? " is-invalid" : ""}`} value={typed} maxLength={MAX_NAME} spellCheck={false}
          autoCapitalize="characters" placeholder="REPORT_DIR" aria-invalid={!!error} aria-describedby={`${nodeId}-name-help`}
          onChange={(e) => onName(e.target.value)} />
        {error ? (
          <span id={`${nodeId}-name-help`} className={typed ? "wf-field-error small" : "muted tiny"} role={typed ? "alert" : undefined}>
            {typed && <Icon name="error" size={14} />} {error}
          </span>
        ) : (
          <span id={`${nodeId}-name-help`} className="muted tiny">
            Terminal steps read it as <code>${shown}</code>; templates as <code>{`{{var.${shown}}}`}</code>.
          </span>
        )}
      </label>
      <div className="wf-field">
        <span className="field-label">Value</span>
        <ValueInput value={v.value} onChange={(value) => set({ value })} refs={refs} placeholder="{{input}}" label="Value" />
        <span className="muted tiny">Filled when the step runs. The step passes its input on unchanged.</span>
      </div>
      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-scope`}>Visible to</span>
        <div className="segmented small" role="radiogroup" aria-labelledby={`${nodeId}-scope`} onKeyDown={onScopeKey}>
          {scopes.map((s) => (
            <button key={s.id} type="button" role="radio" data-scope={s.id} aria-checked={v.scope === s.id} tabIndex={v.scope === s.id ? 0 : -1}
              className={v.scope === s.id ? "active" : ""} onClick={() => set({ scope: s.id })}>
              <Icon name={s.icon} size={16} /> {s.label}
            </button>
          ))}
        </div>
        <span className="muted tiny">
          {v.scope === "global"
            ? "Kept on this computer: later steps of any workflow run and BRAIN2 terminals opened afterwards get it. Terminals already open don't change."
            : "Only the later steps of the same run get it."}
        </span>
      </div>
      {v.scope === "global" && v.name && (
        <div className="wf-field wf-setvar-current" aria-live="polite">
          <span className="field-label">Current value</span>
          {globals === null ? (
            <span className="muted tiny">Loading…</span>
          ) : current ? (
            <>
              <div className="wf-setvar-row">
                <code className={`wf-setvar-value${current.value === "" ? " is-empty" : ""}`} title={current.value}>{current.value === "" ? "empty" : current.value}</code>
                <button type="button" className="btn btn-small" onClick={clear} disabled={clearing} title={`Remove ${current.name} from the global variables`}>
                  <Icon name="backspace" size={16} /> Clear
                </button>
              </div>
              {(current.set_at || current.workflow) && (
                <span className="muted tiny">
                  Set{current.set_at ? ` ${new Date(current.set_at).toLocaleString()}` : ""}{current.workflow ? ` by “${current.workflow}”` : ""}.
                </span>
              )}
            </>
          ) : (
            <span className="muted tiny">Not set: the next run of this step sets it.</span>
          )}
        </div>
      )}
    </div>
  );
}
