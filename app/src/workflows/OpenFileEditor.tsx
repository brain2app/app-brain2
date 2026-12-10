// Open a file inspector: what to open (a vault file, a full path or a web link) and where (a BRAIN2 tab or the
// computer's default app). The file is checked when the step runs: a missing file fails the step.
import { Icon } from "../components/Icon";
import { bridge, config, isElectron } from "../lib/bridge";
import { OPEN_INS, type OpenIn, type OpenTarget, TARGETS, openInOf, openProblem, targetOf } from "./openfile";
import { VaultFilePicker } from "./VaultFilePicker";

type Data = Record<string, unknown>;

const PATH_EXAMPLE = /win/i.test(config.platform) && !/darwin/i.test(config.platform) ? "C:\\Users\\me\\Documents\\report.pdf" : "~/Documents/report.pdf";

function Segmented<T extends string>({ id, label, items, value, onPick, className = "" }: {
  id: string;
  label: string;
  items: { id: T; label: string; icon: string; hint: string }[];
  value: T;
  onPick: (v: T) => void;
  className?: string;
}) {
  // Arrow keys move between options, as in any radio group.
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const i = (items.findIndex((it) => it.id === value) + step + items.length) % items.length;
    onPick(items[i].id);
    e.currentTarget.querySelectorAll<HTMLButtonElement>("button")[i]?.focus();
  };
  return (
    <div className="wf-field">
      <span className="field-label" id={id}>{label}</span>
      <div className={`segmented small ${className}`} role="radiogroup" aria-labelledby={id} onKeyDown={onKeyDown}>
        {items.map((it) => (
          <button key={it.id} type="button" role="radio" aria-checked={value === it.id} tabIndex={value === it.id ? 0 : -1}
            className={value === it.id ? "active" : ""} title={it.hint} onClick={() => onPick(it.id)}>
            <Icon name={it.icon} size={15} /> {it.label}
          </button>
        ))}
      </div>
      <span className="muted tiny">{items.find((it) => it.id === value)!.hint}.</span>
    </div>
  );
}

export function OpenFileEditor({ nodeId, data, onChange }: { nodeId: string; data: Data; onChange: (patch: Data) => void }) {
  const target = targetOf(data);
  const openIn = openInOf(data);
  const vaultId = typeof data.vault_id === "string" ? data.vault_id : "";
  const path = typeof data.path === "string" ? data.path : "";
  const filePath = typeof data.file_path === "string" ? data.file_path : "";
  const url = typeof data.url === "string" ? data.url : "";
  const problem = openProblem(data);

  const pickTarget = (t: OpenTarget) => {
    // Each target keeps its own value; a new target takes its usual place to open.
    const patch: Data = { target: t };
    if (t === "url") patch.open_in = "os_default";
    else if (t !== target) patch.open_in = t === "vault_file" ? "brain2" : "os_default";
    onChange(patch);
  };

  const browse = async () => {
    const picked = await bridge.pickFile(filePath && !filePath.includes("{{") ? { defaultPath: filePath } : undefined);
    if (picked) onChange({ file_path: picked });
  };

  return (
    <div className="wf-sched wf-openfile" data-node={nodeId}>
      <Segmented id={`${nodeId}-target`} label="Open" items={TARGETS} value={target} onPick={pickTarget} className="wf-openfile-seg" />

      {target === "vault_file" && (
        <div className="wf-field">
          <span className="field-label" id={`${nodeId}-file`}>File</span>
          <VaultFilePicker
            id={`${nodeId}-file-input`}
            label="File to open"
            placeholder="Search the files of your vaults…"
            value={vaultId && path ? { vault_id: vaultId, path } : null}
            onChange={(v) => onChange({ vault_id: v?.vault_id ?? "", path: v?.path ?? "" })}
          />
          <span className="muted tiny">Only files inside your vaults. Type part of a name or folder; ↑ ↓ and Enter to pick.</span>
        </div>
      )}

      {target === "path" && (
        <div className="wf-field">
          <label className="field-label" htmlFor={`${nodeId}-path`}>Full path</label>
          <div className="wf-sched-row">
            <input id={`${nodeId}-path`} className="input wf-openfile-input" value={filePath} spellCheck={false}
              placeholder={PATH_EXAMPLE} onChange={(e) => onChange({ file_path: e.target.value })} />
            {isElectron && (
              <button type="button" className="btn btn-small" onClick={browse} title="Choose a file">
                <Icon name="folder_open" size={16} /> Browse…
              </button>
            )}
          </div>
          <span className="muted tiny">A file on the computer running BRAIN2. Use {"{{input}}"} or a node's output to build it.</span>
        </div>
      )}

      {target === "url" && (
        <div className="wf-field">
          <label className="field-label" htmlFor={`${nodeId}-url`}>Link</label>
          <input id={`${nodeId}-url`} className="input wf-openfile-input" type="url" value={url} spellCheck={false}
            placeholder="https://example.com/{{input}}" onChange={(e) => onChange({ url: e.target.value })} />
          <span className="muted tiny">Only http:// and https:// links. Use {"{{input}}"} or a node's output to build it.</span>
        </div>
      )}

      {target !== "url" && (
        <Segmented<OpenIn> id={`${nodeId}-in`} label="Open in" items={OPEN_INS} value={openIn}
          onPick={(v) => onChange({ open_in: v })} className="wf-openfile-seg" />
      )}
      {target === "path" && openIn === "brain2" && (
        <span className="muted tiny">BRAIN2 opens it only when it is inside one of your vaults.</span>
      )}

      {problem && <span className="wf-field-error tiny" role="alert"><Icon name="error" size={14} /> {problem}</span>}

      <p className="muted tiny">
        {target === "url" ? "The link must start with http:// or https:// when the step runs, otherwise the step fails." : "The file must exist when the step runs, otherwise the step fails."}{" "}
        The step finishes at once and passes on what it opened to the next step.
      </p>
    </div>
  );
}
