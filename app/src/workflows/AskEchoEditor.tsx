// Ask an echo inspector: the echo (with its icon and type), the prompt (markdown, with the reference menu), the
// working folder (a vault or a repo), the timeout and what goes to the next node (full output or last message).
// After a run on a terminal echo, "Show terminal" reveals the echo's tab: the step itself never switches tabs.
import type { EditorView } from "@codemirror/view";
import { useEffect, useRef, useState } from "react";
import type { Edge } from "@xyflow/react";
import { Icon, UserIcon } from "../components/Icon";
import { MarkdownBlock } from "../components/MarkdownBlock";
import { KIND_ICON, KIND_LABEL } from "../echoes/EchoesPage";
import { useEchoes } from "../echoes/store";
import type { EchoInfo } from "../lib/echoTypes";
import type { WfStep } from "../lib/workflowTypes";
import { useRepos } from "../repos/store";
import { type MenuItem, reportError, useApp } from "../store";
import { useTerminals } from "../terminal/store";
import {
  type AskEchoData, type AskOutput, MAX_TIMEOUT_MIN, OUTPUT_OPTIONS, TIMEOUT_PRESETS, askEchoError, askEchoOf, askEchoPatch,
  parseTimeout, timeoutLabel,
} from "./askecho";
import { keyboardMenu, useReferences } from "./ConditionEditor";
import type { FlowNode } from "./flow";

type Data = Record<string, unknown>;

/** Opens a menu under the button; from the keyboard the focus goes into it. */
function openMenu(e: React.MouseEvent<HTMLButtonElement>, items: MenuItem[]) {
  const r = e.currentTarget.getBoundingClientRect();
  const opener = e.currentTarget;
  useApp.getState().showMenu({ clientX: r.left, clientY: r.bottom + 4 }, items);
  if (e.detail === 0) window.setTimeout(() => keyboardMenu(opener), 0);
}

/** A Material Symbol to show for an echo in a menu (emoji icons fall back to the echo type's icon). */
const menuIcon = (e: EchoInfo) => (e.icon && /^[a-z0-9_]+$/.test(e.icon.trim()) ? e.icon.trim() : KIND_ICON[e.kind]);

const echoDetail = (e: EchoInfo) => (e.kind === "api" ? e.model : [e.cli === "claude" ? "Claude Code" : e.cli === "codex" ? "Codex" : "OpenCode", e.model !== "default" ? e.model : ""].filter(Boolean).join(" · "));

export function AskEchoEditor({ nodeId, data, onChange, nodes, edges, step }: {
  nodeId: string;
  data: Data;
  onChange: (patch: Data) => void;
  nodes: FlowNode[];
  edges: Edge[];
  step?: WfStep;
}) {
  const v = askEchoOf(data);
  const set = (p: Partial<AskEchoData>) => onChange(askEchoPatch({ ...v, ...p }));
  const echoes = useEchoes((s) => s.echoes);
  const echoesLoaded = useEchoes((s) => s.loaded);
  const vaults = useApp((s) => s.vaults);
  const repos = useRepos((s) => s.repos);
  const refs = useReferences(nodeId, nodes, edges);
  const echo = echoes.find((e) => e.id === v.echo_id);

  useEffect(() => {
    if (!useEchoes.getState().loaded) useEchoes.getState().load().catch(() => undefined);
  }, []);

  const pickEcho = (e: React.MouseEvent<HTMLButtonElement>) => {
    const items: MenuItem[] = [];
    for (const kind of ["api", "terminal"] as const) {
      const list = echoes.filter((x) => x.kind === kind);
      if (!list.length) continue;
      if (items.length) items.push({ separator: true });
      items.push({ label: kind === "api" ? "API echoes" : "Terminal echoes", disabled: true });
      for (const x of list) {
        const detail = echoDetail(x);
        items.push({ label: detail ? `${x.name} · ${detail}` : x.name, icon: x.id === v.echo_id ? "check" : menuIcon(x), action: () => set({ echo_id: x.id }) });
      }
    }
    if (items.length) items.push({ separator: true });
    items.push({ label: "Manage echoes…", icon: "settings", action: () => useApp.getState().navigate({ module: "echoes" }) });
    openMenu(e, items);
  };

  // The prompt editor: references go in at the caret (at the end until the user placed it).
  const view = useRef<EditorView | null>(null);
  const touched = useRef(false);
  useEffect(() => {
    touched.current = false;
  }, [nodeId]);
  const insertPrompt = (text: string) => {
    const ed = view.current;
    if (!ed) return set({ prompt: v.prompt + text });
    const end = ed.state.doc.length;
    const { from, to } = touched.current ? ed.state.selection.main : { from: end, to: end };
    ed.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length } });
    ed.focus();
  };
  const refMenu = (): MenuItem[] => {
    const items: MenuItem[] = [];
    for (const sec of refs) {
      if (!sec.items.length) continue;
      if (items.length) items.push({ separator: true });
      items.push({ label: sec.section, disabled: true });
      for (const it of sec.items) items.push({ label: it.label, icon: it.icon, action: () => insertPrompt(it.value) });
    }
    return items;
  };

  // The timeout is typed freely; a valid value is saved, an invalid one is shown as an error until fixed.
  const [timeoutText, setTimeoutText] = useState(String(v.timeout_min));
  useEffect(() => setTimeoutText(String(v.timeout_min)), [nodeId, v.timeout_min]);
  const timeoutOk = parseTimeout(timeoutText) !== null && timeoutText.trim() !== "";
  const onTimeout = (text: string) => {
    setTimeoutText(text);
    const n = parseTimeout(text);
    if (n !== null && text.trim() !== "" && n !== v.timeout_min) set({ timeout_min: n });
  };

  const onOutputKey = (e: React.KeyboardEvent) => {
    const dir = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const i = OUTPUT_OPTIONS.findIndex((o) => o.id === v.output);
    const next = OUTPUT_OPTIONS[(i + dir + OUTPUT_OPTIONS.length) % OUTPUT_OPTIONS.length].id;
    const group = e.currentTarget as HTMLElement;
    set({ output: next });
    window.setTimeout(() => group.querySelector<HTMLButtonElement>(`[data-output="${next}"]`)?.focus(), 0);
  };

  const error = echoesLoaded ? askEchoError(v, !!echo) : null;
  const extra = (step ?? {}) as unknown as Record<string, unknown>;
  const termId = step?.status === "done" && typeof extra.terminal_id === "string" && extra.terminal_id ? extra.terminal_id : null;
  const current = OUTPUT_OPTIONS.find((o) => o.id === v.output) ?? OUTPUT_OPTIONS[0];

  return (
    <div className="wf-askecho" data-node={nodeId}>
      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-echo`}>Echo</span>
        <button type="button" className={`wf-askecho-pick${echo ? "" : " is-empty"}`} aria-haspopup="menu"
          aria-label={echo ? `Echo: ${echo.name}, ${KIND_LABEL[echo.kind]} echo. Change` : v.echo_id ? "Echo: missing. Choose another" : "Choose an echo"}
          onClick={pickEcho} title={echo ? `${echo.name} · ${KIND_LABEL[echo.kind]} echo` : "Choose the echo for this step"}>
          {echo ? (
            <>
              <span className="wf-askecho-icon"><UserIcon value={echo.icon ?? ""} fallback={KIND_ICON[echo.kind]} size={20} /></span>
              <span className="wf-askecho-name">
                <strong>{echo.name}</strong>
                <span className="muted tiny">{echoDetail(echo)}</span>
              </span>
              <span className={`kind-badge wf-askecho-kind is-${echo.kind}`}>
                <Icon name={KIND_ICON[echo.kind]} size={12} /> {KIND_LABEL[echo.kind]}
              </span>
            </>
          ) : (
            <>
              <span className="wf-askecho-icon"><Icon name="graphic_eq" size={20} /></span>
              <span className="wf-askecho-name muted">{v.echo_id ? "Missing echo" : "Choose an echo…"}</span>
            </>
          )}
          <Icon name="expand_more" size={18} />
        </button>
        {echoesLoaded && !echoes.length && (
          <button type="button" className="btn btn-small wf-askecho-create" onClick={() => useApp.getState().navigate({ module: "echoes" })}>
            <Icon name="add" size={16} /> Create an echo first
          </button>
        )}
        {error && (echoes.length > 0 || !!v.echo_id) && (
          <span className="wf-field-error small" role="alert"><Icon name="error" size={14} /> {error}</span>
        )}
        {echo?.kind === "terminal" && (
          <span className="muted tiny">Runs in the echo's own terminal tab without taking the focus. Workflows asking it at the same time wait their turn.</span>
        )}
        {echo?.kind === "api" && <span className="muted tiny">Answers through its API; the run's variables are part of its context.</span>}
      </div>

      <div className="wf-field">
        <div className="wf-writedoc-label">
          <span className="field-label">Prompt</span>
          <button type="button" className="icon-button" aria-haspopup="menu" title="Insert a reference (input, an earlier node, a variable…)"
            aria-label="Insert a reference into Prompt" onMouseDown={(e) => e.preventDefault()} onClick={(e) => openMenu(e, refMenu())}>
            <Icon name="data_object" size={18} />
          </button>
        </div>
        <div onPointerDownCapture={() => (touched.current = true)}
          onKeyDownCapture={(e) => { if (e.key !== "Tab" && e.key !== "Escape") touched.current = true; }}>
          <MarkdownBlock docKey={`${nodeId}:prompt`} value={v.prompt} onChange={(prompt) => set({ prompt })}
            onView={(ed) => (view.current = ed)} placeholder="What should the echo do here?" />
        </div>
        <span className="muted tiny">Without {"{{input}}"} the previous node's result is added below the prompt.</span>
      </div>

      <label className="wf-field">
        <span className="field-label">Working folder</span>
        <select className="select" value={v.folder ? `${v.folder.kind}:${v.folder.id}` : ""}
          onChange={(e) => {
            const at = e.target.value.indexOf(":");
            const kind = e.target.value.slice(0, at);
            const id = e.target.value.slice(at + 1);
            set({ folder: at > 0 && id && (kind === "vault" || kind === "repo") ? { kind, id } : null });
          }}>
          <option value="">The echo's own folder</option>
          {!!vaults.length && <optgroup label="Vaults">{vaults.map((x) => <option key={x.id} value={`vault:${x.id}`}>{x.name}</option>)}</optgroup>}
          {!!repos.length && <optgroup label="Repos">{repos.map((x) => <option key={x.id} value={`repo:${x.id}`}>{x.name}</option>)}</optgroup>}
          {v.folder && !(v.folder.kind === "vault" ? vaults : repos).some((x) => x.id === v.folder!.id) && (
            <option value={`${v.folder.kind}:${v.folder.id}`}>Missing {v.folder.kind}</option>
          )}
        </select>
        <span className="muted tiny">Terminal echoes start there with full access to it; API echoes are told about it.</span>
      </label>

      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-timeout`}>Timeout</span>
        <div className="wf-askecho-timeout">
          <input className={`input${timeoutOk ? "" : " invalid"}`} type="number" min={1} max={MAX_TIMEOUT_MIN} step={1} inputMode="numeric"
            value={timeoutText} aria-labelledby={`${nodeId}-timeout`} aria-invalid={!timeoutOk}
            onChange={(e) => onTimeout(e.target.value)} onBlur={() => !timeoutOk && setTimeoutText(String(v.timeout_min))} />
          <span className="muted small">minutes</span>
          <button type="button" className="icon-button" aria-haspopup="menu" title="Pick a timeout" aria-label="Pick a timeout"
            onClick={(e) => openMenu(e, TIMEOUT_PRESETS.map((m) => ({ label: timeoutLabel(m), icon: m === v.timeout_min ? "check" : "timer", action: () => set({ timeout_min: m }) })))}>
            <Icon name="timer" size={18} />
          </button>
        </div>
        {timeoutOk ? (
          <span className="muted tiny">The step fails if the echo hasn't answered after {timeoutLabel(v.timeout_min)} (waiting for a busy echo included).</span>
        ) : (
          <span className="wf-field-error small" role="alert"><Icon name="error" size={14} /> Between 1 and {MAX_TIMEOUT_MIN} minutes</span>
        )}
      </div>

      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-output`}>Pass to the next node</span>
        <div className="segmented small wf-askecho-output" role="radiogroup" aria-labelledby={`${nodeId}-output`} onKeyDown={onOutputKey}>
          {OUTPUT_OPTIONS.map((o) => (
            <button key={o.id} type="button" role="radio" data-output={o.id} aria-checked={v.output === o.id} tabIndex={v.output === o.id ? 0 : -1}
              className={v.output === o.id ? "active" : ""} onClick={() => set({ output: o.id as AskOutput })}>
              <Icon name={o.icon} size={16} /> {o.label}
            </button>
          ))}
        </div>
        <span className="muted tiny">{current.hint}</span>
      </div>

      {termId && (
        <div className="wf-writedoc-last">
          <Icon name="terminal" size={16} />
          <span className="wf-writedoc-path">Ran in {echo?.name ?? "the echo"}'s terminal</span>
          <button type="button" className="btn btn-small" title="Show the echo's terminal tab"
            onClick={() => useTerminals.getState().reveal(termId).catch(reportError)}>
            <Icon name="open_in_new" size={16} /> Show terminal
          </button>
        </div>
      )}
    </div>
  );
}
