// File changed inspector: the vault file to watch (VaultFilePicker), the watch time and the watch's live state
// from GET /api/workflows/{id}/watch.
import { useEffect, useState } from "react";
import { Icon } from "../components/Icon";
import { workflowApi } from "../lib/api";
import type { FileWatchStatus } from "../lib/workflowTypes";
import { PAUSE_UNITS, type PauseUnit, describePause, splitPause } from "./always";
import { MAX_WATCH, MIN_WATCH, watchOf, watchStatusText } from "./filewatch";
import { useWorkflows } from "./store";
import { VaultFilePicker } from "./VaultFilePicker";

type Data = Record<string, unknown>;

const toWatch = (value: number, unit: PauseUnit) => {
  const per = PAUSE_UNITS.find((u) => u.id === unit)?.seconds ?? 1;
  const n = Math.round((Number.isFinite(value) ? value : 0) * per);
  return Math.max(MIN_WATCH, Math.min(MAX_WATCH, n));
};

export function FileWatchEditor({ nodeId, workflowId, enabled, data, onChange }: {
  nodeId: string;
  workflowId?: string;
  enabled?: boolean;
  data: Data;
  onChange: (patch: Data) => void;
}) {
  const watch = watchOf(data);
  const [unit, setUnit] = useState<PauseUnit>(() => splitPause(watch).unit);
  const per = PAUSE_UNITS.find((u) => u.id === unit)!.seconds;
  const [text, setText] = useState(() => String(watch / per));
  const vaultId = typeof data.vault_id === "string" ? data.vault_id : "";
  const path = typeof data.path === "string" ? data.path : "";

  const commit = (value: string, u: PauseUnit = unit) => {
    const s = toWatch(Number(value), u);
    const sec = PAUSE_UNITS.find((x) => x.id === u)!.seconds;
    setText(String(Math.round((s / sec) * 100) / 100));
    if (s !== watch || data.watch_seconds === undefined) onChange({ watch_seconds: s });
  };
  const changeUnit = (u: PauseUnit) => {
    const sec = PAUSE_UNITS.find((x) => x.id === u)!.seconds;
    const s = toWatch(Number(text), u);
    setUnit(u);
    setText(String(Math.round((s / sec) * 100) / 100));
    onChange({ watch_seconds: s });
  };

  return (
    <div className="wf-sched wf-filewatch" data-node={nodeId}>
      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-file`}>File to watch</span>
        <VaultFilePicker
          id={`${nodeId}-file-input`}
          label="File to watch"
          value={vaultId && path ? { vault_id: vaultId, path } : null}
          onChange={(v) => onChange({ vault_id: v?.vault_id ?? "", path: v?.path ?? "" })}
        />
        <span className="muted tiny">Only files inside your vaults. Type part of a name or folder; ↑ ↓ and Enter to pick.</span>
      </div>

      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-watch`}>Watch time</span>
        <div className="wf-sched-row">
          <input className="input wf-sched-num" type="number" min={unit === "s" ? MIN_WATCH : 1} value={text} aria-labelledby={`${nodeId}-watch`}
            onChange={(e) => setText(e.target.value)} onBlur={(e) => commit(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && commit((e.target as HTMLInputElement).value)} />
          <select className="select" value={unit} onChange={(e) => changeUnit(e.target.value as PauseUnit)} aria-label="Unit">
            {PAUSE_UNITS.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}
          </select>
        </div>
        <span className="muted tiny">How often BRAIN2 checks the file. At least {MIN_WATCH} seconds.</span>
      </div>

      <div className="wf-sched-summary">
        <strong>{path ? `Checks ${path.split("/").pop()} every ${describePause(watch)}` : `Checks every ${describePause(watch)}`}</strong>
        <span className="muted tiny">
          A change is found by comparing the file's MD5 fingerprint. Saving the same content doesn't count; the workflow's
          own writes to this file don't start it again.
        </span>
      </div>

      <WatchStatusBox nodeId={nodeId} workflowId={workflowId} enabled={enabled} />
      <p className="muted tiny">The file is watched while BRAIN2 is open and the workflow is Active. It appears in the Monitor.</p>
    </div>
  );
}

/** The watch's live state, refreshed every few seconds and when a run starts or ends. */
function WatchStatusBox({ nodeId, workflowId, enabled }: { nodeId: string; workflowId?: string; enabled?: boolean }) {
  const live = useWorkflows((s) => (workflowId ? s.live[workflowId] : undefined));
  const [status, setStatus] = useState<FileWatchStatus | null>(null);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!workflowId) return;
    let alive = true;
    const load = () =>
      workflowApi
        .watch(workflowId)
        .then((list) => alive && setStatus(list.find((s) => s.node_id === nodeId) ?? null))
        .catch(() => undefined);
    const first = window.setTimeout(load, 300);
    const every = window.setInterval(load, 3000);
    return () => {
      alive = false;
      window.clearTimeout(first);
      window.clearInterval(every);
    };
  }, [workflowId, nodeId, enabled, live?.id, live?.status]);
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(t);
  }, []);
  if (!workflowId || !status) return null;
  const st = enabled === false ? { ...status, state: "off" as const } : status;
  const { icon, text, tone } = watchStatusText(st, now);
  return (
    <div className={`wf-always-status tone-${tone}`} role="status" aria-live="polite">
      <Icon name={icon} size={16} />
      <span>{text}</span>
    </div>
  );
}
