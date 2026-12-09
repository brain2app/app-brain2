// Settings > Sync & Backup: export every setting to one JSON file (no secrets) and import it back.
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  checkConfigText, configApi, exportFileName, saveConfigFile, serializeConfig, settingLabel,
  type ImportMode, type ImportResult,
} from "../lib/configSync";
import { useApp } from "../store";
import { BackupRepoSection } from "./BackupRepoSection";
import { Icon } from "./Icon";
import { Modal } from "./Modal";
import "../styles/configsync.css";

function KeyList({ title, icon, keys, tone }: { title: string; icon: string; keys: string[]; tone?: string }) {
  if (!keys.length) return null;
  return (
    <div className="config-import-group" data-group={tone}>
      <div className="config-import-group-title">
        <Icon name={icon} size={16} /> {title} <span className="muted">({keys.length})</span>
      </div>
      <ul>
        {keys.map((k) => (
          <li key={k} title={k}>{settingLabel(k)}</li>
        ))}
      </ul>
    </div>
  );
}

const MODES: { id: ImportMode; label: string; icon: string }[] = [
  { id: "merge", label: "Merge", icon: "merge" },
  { id: "replace", label: "Replace", icon: "swap_horiz" },
];

function ImportDialog({ fileName, text, onClose }: { fileName: string; text: string; onClose: () => void }) {
  const [mode, setMode] = useState<ImportMode>("merge");
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const exportedAt = (() => {
    const c = checkConfigText(text);
    const at = c.ok ? c.doc.exported_at : undefined;
    return at && !Number.isNaN(Date.parse(at)) ? new Date(at).toLocaleString() : null;
  })();

  useEffect(() => {
    let live = true;
    setPreview(null);
    setError("");
    configApi
      .import(text, mode, true)
      .then((r) => live && setPreview(r))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [text, mode]);

  const apply = async () => {
    setBusy(true);
    setError("");
    try {
      const r = await configApi.import(text, mode);
      await useApp.getState().loadSettings();
      const n = r.added.length + r.changed.length + r.removed.length;
      useApp.getState().toast(n ? `Settings imported (${n} changed). Previous settings backed up.` : "Settings imported: nothing changed.");
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const onModeKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const next: ImportMode = mode === "merge" ? "replace" : "merge";
    setMode(next);
    e.currentTarget.querySelector<HTMLButtonElement>(`[data-testid="config-import-mode-${next}"]`)?.focus();
  };

  const changes = preview ? preview.added.length + preview.changed.length + preview.removed.length : 0;
  const destructive = mode === "replace" && !!preview?.removed.length;
  return (
    <Modal
      title={<><Icon name="upload_file" size={20} /> Import settings</>}
      onClose={onClose}
      className="config-import-dialog"
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button
            className={`btn ${destructive ? "btn-danger" : "btn-primary"}`}
            data-testid="config-import-apply"
            disabled={busy || !preview}
            onClick={apply}
          >
            {busy ? "Importing…" : !preview || changes ? (mode === "merge" ? "Merge settings" : "Replace settings") : "Import"}
          </button>
        </>
      }
    >
      <div className="config-import">
        <p className="muted small">
          <Icon name="description" size={15} /> <strong>{fileName}</strong>
          {exportedAt && <> · exported {exportedAt}</>}
        </p>
        <div className="segmented small" role="radiogroup" aria-label="Import mode" onKeyDown={onModeKey}>
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={mode === m.id}
              tabIndex={mode === m.id ? 0 : -1}
              data-testid={`config-import-mode-${m.id}`}
              className={mode === m.id ? "active" : ""}
              onClick={() => setMode(m.id)}
            >
              <Icon name={m.icon} size={16} /> {m.label}
            </button>
          ))}
        </div>
        <p className="muted small">
          {mode === "merge"
            ? "Settings in the file replace yours; settings it doesn't have stay as they are."
            : "Your settings become exactly the ones in the file; settings it doesn't have are removed."}{" "}
          Your current settings are backed up first. Passwords and keys are never part of a config file.
        </p>
        {error && <div className="form-error" role="alert" data-testid="config-import-error">{error}</div>}
        {!preview && !error && <div className="muted small" role="status">Checking the file…</div>}
        {preview && (
          <div className="config-import-preview" data-testid="config-import-preview">
            {!changes && <div className="muted small">Nothing to change: your settings already match this file.</div>}
            <KeyList title="New" icon="add_circle" keys={preview.added} tone="added" />
            <KeyList title="Changed" icon="edit" keys={preview.changed} tone="changed" />
            <KeyList title="Removed" icon="remove_circle" keys={preview.removed} tone="removed" />
            {destructive && (
              <div className="small danger-text config-import-warn">
                <Icon name="warning" size={15} /> {preview.removed.length} setting{preview.removed.length === 1 ? "" : "s"} not in the file will be removed. Use Merge to keep them.
              </div>
            )}
            {preview.unchanged.length > 0 && (
              <div className="muted small">{preview.unchanged.length === 1 ? "1 setting already matches." : `${preview.unchanged.length} settings already match.`}</div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

export function ConfigBackupSection() {
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<{ name: string; text: string } | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const doExport = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const doc = await configApi.export();
      const saved = await saveConfigFile(serializeConfig(doc), exportFileName());
      if (saved) setMsg({ ok: true, text: `Exported ${Object.keys(doc.settings).length} settings to ${saved}` });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (files: FileList | null) => {
    const file = files?.[0];
    if (fileRef.current) fileRef.current.value = "";
    if (!file) return;
    setMsg(null);
    const text = await file.text();
    const check = checkConfigText(text);
    if (!check.ok) {
      setMsg({ ok: false, text: `${file.name}: ${check.error} Nothing was changed.` });
      return;
    }
    setPicked({ name: file.name, text });
  };

  return (
    <>
      <h2>Sync & Backup</h2>
      <BackupRepoSection />
      <div className="setting-row" data-testid="config-export-row">
        <div className="setting-info">
          <div className="setting-title">System configs</div>
          <div className="setting-description">
            Save your settings (appearance, custom themes, clocks, background workflows, connector app ids…) to one JSON
            file, or load them from one, for instance on another computer. Passwords, tokens and keys stay in this
            computer's keychain and are never written to the file.
          </div>
        </div>
        <div className="setting-control config-sync-actions">
          <button className="btn" data-testid="config-export" disabled={busy} onClick={doExport}>
            <Icon name="download" size={17} /> Export…
          </button>
          <button className="btn" data-testid="config-import" disabled={busy} onClick={() => fileRef.current?.click()}>
            <Icon name="upload" size={17} /> Import…
          </button>
          <input ref={fileRef} type="file" accept=".json,application/json" hidden data-testid="config-import-file" onChange={(e) => onFile(e.target.files)} />
        </div>
      </div>
      <div className="config-sync-msg-slot" aria-live="polite">
        {msg && (
          <div className={`small config-sync-msg ${msg.ok ? "ok-text" : "danger-text"}`} role={msg.ok ? "status" : "alert"} data-testid="config-sync-msg">
            <Icon name={msg.ok ? "check_circle" : "error"} size={16} />
            <span>{msg.text}</span>
          </div>
        )}
      </div>
      {picked && <ImportDialog fileName={picked.name} text={picked.text} onClose={() => setPicked(null)} />}
    </>
  );
}
