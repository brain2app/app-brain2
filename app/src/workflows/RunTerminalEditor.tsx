// Run in terminal inspector: the command (with the reference menu), the folder it runs in (home, a vault, a repo or
// a folder path), the terminal it types into (the workflow's own tab, a new tab, or the repo's tab), the timeout and
// whether a non-zero exit code fails the step. After a run, "Show terminal" reveals the terminal: the step itself
// never switches tabs or takes the focus. Older repo.command nodes open here with their repo as the folder.
import { useEffect, useRef, useState } from "react";
import type { Edge } from "@xyflow/react";
import { Icon } from "../components/Icon";
import { bridge } from "../lib/bridge";
import type { WfStep } from "../lib/workflowTypes";
import { useRepos } from "../repos/store";
import { type MenuItem, reportError, useApp } from "../store";
import { useTerminals } from "../terminal/store";
import { type RefItem, keyboardMenu, useReferences } from "./ConditionEditor";
import { insertAt, nodeRef } from "./conditions";
import type { FlowNode } from "./flow";
import {
  MAX_TIMEOUT_MIN, type RunTermData, TERMINAL_OPTIONS, TIMEOUT_PRESETS, type TermFolder, type TermMode, isLegacyRunTerm,
  parseTimeout, runTermError, runTermOf, runTermPatch, timeoutLabel,
} from "./runterm";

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

const folderValue = (f: TermFolder | null) => (!f ? "" : f.kind === "path" ? "path:" : `${f.kind}:${f.id}`);

export function RunTerminalEditor({ nodeId, type, data, onChange, nodes, edges, step }: {
  nodeId: string;
  type: string;
  data: Data;
  onChange: (patch: Data) => void;
  nodes: FlowNode[];
  edges: Edge[];
  step?: WfStep;
}) {
  const v = runTermOf(data, type);
  const legacy = isLegacyRunTerm(type, data);
  const set = (p: Partial<RunTermData>) => onChange(runTermPatch({ ...v, ...p }, type));
  const vaults = useApp((s) => s.vaults);
  const repos = useRepos((s) => s.repos);
  const refs = useReferences(nodeId, nodes, edges);

  // The command: references go in at the caret (at the end until the user placed it).
  const cmdRef = useRef<HTMLTextAreaElement>(null);
  const touched = useRef(false);
  useEffect(() => {
    touched.current = false;
  }, [nodeId]);
  const insertCommand = (text: string) => {
    const el = cmdRef.current;
    const at = el && touched.current ? { start: el.selectionStart, end: el.selectionEnd } : { start: v.command.length, end: v.command.length };
    const next = insertAt(v.command, text, at.start, at.end);
    set({ command: next.value });
    window.setTimeout(() => {
      const ed = cmdRef.current;
      if (!ed) return;
      ed.focus();
      ed.setSelectionRange(next.caret, next.caret);
      touched.current = true;
    }, 0);
  };

  // The folder path is typed freely and saved as typed (the backend checks it when the step runs).
  const [pathText, setPathText] = useState(v.folder?.kind === "path" ? v.folder.path : "");
  const [pathMode, setPathMode] = useState(v.folder?.kind === "path");
  useEffect(() => {
    setPathText(v.folder?.kind === "path" ? v.folder.path : "");
    setPathMode(v.folder?.kind === "path");
  }, [nodeId]); // eslint-disable-line react-hooks/exhaustive-deps
  const onFolder = (value: string) => {
    if (value === "path:") {
      setPathMode(true);
      if (pathText.trim()) set({ folder: { kind: "path", path: pathText.trim() } });
      return;
    }
    setPathMode(false);
    const at = value.indexOf(":");
    const kind = value.slice(0, at);
    const id = value.slice(at + 1);
    const folder = at > 0 && id && (kind === "vault" || kind === "repo") ? ({ kind, id } as TermFolder) : null;
    set({ folder, terminal: v.terminal === "repo" && folder?.kind !== "repo" ? "shared" : v.terminal });
  };
  const onPath = (text: string) => {
    setPathText(text);
    set({ folder: text.trim() ? { kind: "path", path: text.trim() } : null });
  };
  const browse = async () => {
    const p = await bridge.pickFolder();
    if (p) onPath(p);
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

  const modes = TERMINAL_OPTIONS.filter((o) => o.id !== "repo" || v.folder?.kind === "repo");
  const onModeKey = (e: React.KeyboardEvent) => {
    const dir = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const i = modes.findIndex((o) => o.id === v.terminal);
    const next = modes[(i + dir + modes.length) % modes.length].id;
    const group = e.currentTarget as HTMLElement;
    set({ terminal: next });
    window.setTimeout(() => group.querySelector<HTMLButtonElement>(`[data-terminal="${next}"]`)?.focus(), 0);
  };
  const mode = modes.find((o) => o.id === v.terminal) ?? modes[0];

  const exists = !v.folder || v.folder.kind === "path" || (v.folder.kind === "vault" ? vaults : repos).some((x) => x.id === (v.folder as { id: string }).id);
  const error = runTermError(v, exists);
  const showError = error && (v.command.trim() || v.folder) ? error : null;
  const codeRef = nodeRef({ id: nodeId }, typeof data.title === "string" ? data.title : undefined).replace(/\}\}$/, ".code}}");
  const extra = (step ?? {}) as unknown as Record<string, unknown>;
  const termId = step && typeof extra.terminal_id === "string" && extra.terminal_id ? extra.terminal_id : null;
  const term = useTerminals((s) => (termId ? s.terminals.find((t) => t.id === termId) : undefined));
  const code = typeof extra.code === "string" ? extra.code : null;
  const missingFolder = v.folder && v.folder.kind !== "path" && !exists;

  return (
    <div className="wf-runterm" data-node={nodeId}>
      {legacy && (
        <p className="wf-writedoc-note muted tiny">
          <Icon name="history" size={14} /> An older node: it runs as before (in the repo's terminal, no timeout) until you change it here.
        </p>
      )}
      <div className="wf-field">
        <div className="wf-writedoc-label">
          <label className="field-label" htmlFor={`${nodeId}-command`}>Command</label>
          <button type="button" className="icon-button" aria-haspopup="menu" title="Insert a reference (input, an earlier node, a variable…)"
            aria-label="Insert a reference into Command" onMouseDown={(e) => e.preventDefault()} onClick={(e) => openMenu(e, refItems(refs, insertCommand))}>
            <Icon name="data_object" size={18} />
          </button>
        </div>
        <textarea id={`${nodeId}-command`} ref={cmdRef} className={`input mono wf-runterm-cmd${showError === "Type the command to run" ? " invalid" : ""}`}
          rows={3} spellCheck={false} autoCapitalize="off" autoCorrect="off" value={v.command} placeholder="e.g. git pull && npm test"
          onChange={(e) => set({ command: e.target.value })} onPointerDown={() => (touched.current = true)}
          onKeyDown={(e) => { if (e.key !== "Tab" && e.key !== "Escape") touched.current = true; }} />
        <span className="muted tiny">Runs in your own shell. References are filled in first; SET VARIABLE values are exported.</span>
      </div>

      <div className="wf-field">
        <label className="field-label" htmlFor={`${nodeId}-folder`}>Folder</label>
        <select id={`${nodeId}-folder`} className="select" value={pathMode ? "path:" : folderValue(v.folder)} onChange={(e) => onFolder(e.target.value)}>
          <option value="">Home folder</option>
          {!!vaults.length && <optgroup label="Vaults">{vaults.map((x) => <option key={x.id} value={`vault:${x.id}`}>{x.name}</option>)}</optgroup>}
          {!!repos.length && <optgroup label="Repos">{repos.map((x) => <option key={x.id} value={`repo:${x.id}`}>{x.name}</option>)}</optgroup>}
          {missingFolder && <option value={folderValue(v.folder)}>Missing {v.folder!.kind}</option>}
          <option value="path:">A folder path…</option>
        </select>
        {pathMode && (
          <div className="wf-runterm-path">
            <input className={`input mono${showError && v.folder?.kind === "path" ? " invalid" : ""}`} value={pathText} placeholder="~/projects/site"
              aria-label="Folder path" spellCheck={false} onChange={(e) => onPath(e.target.value)} autoFocus={!pathText} />
            {window.brain2 && (
              <button type="button" className="btn btn-small" onClick={() => browse().catch(reportError)} title="Choose a folder">
                <Icon name="folder_open" size={16} /> Browse…
              </button>
            )}
          </div>
        )}
        <span className="muted tiny">
          {pathMode ? "A full path; ~ and {{var.NAME}} work. The step fails if the folder doesn't exist." : "Where the command runs (its working folder)."}
        </span>
      </div>

      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-terminal`}>Terminal</span>
        <div className={`segmented small wf-runterm-modes${modes.length === 3 ? " is-three" : ""}`} role="radiogroup" aria-labelledby={`${nodeId}-terminal`} onKeyDown={onModeKey}>
          {modes.map((o) => (
            <button key={o.id} type="button" role="radio" data-terminal={o.id} aria-checked={v.terminal === o.id} tabIndex={v.terminal === o.id ? 0 : -1}
              className={v.terminal === o.id ? "active" : ""} title={o.hint} onClick={() => set({ terminal: o.id as TermMode })}>
              <Icon name={o.icon} size={16} /> <span>{o.label}</span>
            </button>
          ))}
        </div>
        <span className="muted tiny">{mode.hint} The panel never switches tabs or takes the focus.</span>
      </div>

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
          <span className="muted tiny">After {timeoutLabel(v.timeout_min)} the command is interrupted (Ctrl+C) and the step fails.</span>
        ) : (
          <span className="wf-field-error small" role="alert"><Icon name="error" size={14} /> Between 1 and {MAX_TIMEOUT_MIN} minutes</span>
        )}
      </div>

      <div className="wf-sched-mode wf-runterm-switch">
        <span className="field-label">Exit code</span>
        <span className="spacer" />
        <button type="button" className="switch-row" role="switch" aria-checked={v.fail_on_nonzero}
          title="Fail the step when the command ends with a non-zero exit code" onClick={() => set({ fail_on_nonzero: !v.fail_on_nonzero })}>
          <span className={`toggle small${v.fail_on_nonzero ? " on" : ""}`}><span /></span>
          Fail if not 0
        </button>
      </div>
      <span className="muted tiny">
        {v.fail_on_nonzero ? "A non-zero exit code stops the run." : "The run goes on whatever the exit code."}{" "}
        The output goes to the next node; read the code with <code>{codeRef}</code>.
      </span>

      {showError && (
        <span className="wf-field-error small" role="alert"><Icon name="error" size={14} /> {showError}</span>
      )}
      {termId && (
        <div className="wf-writedoc-last">
          <Icon name="terminal" size={16} />
          <span className="wf-writedoc-path" title={[term?.title, typeof extra.folder === "string" ? extra.folder : ""].filter(Boolean).join(" · ")}>
            {code !== null ? `Exit code ${code}` : "Ran"}{term ? "" : " · terminal closed"}
          </span>
          {term?.alive && (
            <button type="button" className="btn btn-small" title="Show the terminal it ran in"
              onClick={() => useTerminals.getState().reveal(termId).catch(reportError)}>
              <Icon name="open_in_new" size={16} /> Show terminal
            </button>
          )}
        </div>
      )}
    </div>
  );
}
