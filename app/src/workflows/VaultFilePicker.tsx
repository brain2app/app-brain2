// Vault file picker: one search field over the files of every vault (nothing outside vaults can be picked).
// Each result shows the file, its folder and its vault; ↑/↓ move, Enter picks, Esc closes. Used by the File
// changed node and meant for every node that points at a vault file (Write / Update a doc, Open a file).
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { api } from "../lib/api";
import { useApp } from "../store";
import { type VaultFile, baseName, folderOf, matchIndices, searchVaultFiles, toVaultFiles } from "./filewatch";

/** `text` with the characters at `marks` (offset by `from`) emphasised. */
function Marked({ text, marks, from = 0 }: { text: string; marks: Set<number>; from?: number }) {
  if (!marks.size) return <>{text}</>;
  return (
    <>
      {[...text].map((ch, i) => (marks.has(from + i) ? <mark key={i} className="wf-fp-hit">{ch}</mark> : ch))}
    </>
  );
}

export interface VaultFileRef {
  vault_id: string;
  path: string;
}

// Files per vault, kept between pickers; refreshed every time a picker opens.
const cache = new Map<string, VaultFile[]>();

export function VaultFilePicker({ value, onChange, placeholder = "Search the files of your vaults…", label = "File", filter, id }: {
  value: VaultFileRef | null;
  onChange: (v: VaultFileRef | null) => void;
  placeholder?: string;
  label?: string;
  /** Which files may be picked (default: all of them). */
  filter?: (f: VaultFile) => boolean;
  id?: string;
}) {
  const vaults = useApp((s) => s.vaults);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [files, setFiles] = useState<VaultFile[]>(() => vaults.flatMap((v) => cache.get(v.id) ?? []));
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const auto = useId();
  const listId = `${id ?? auto}-list`;

  const load = () => {
    const usable = vaults.filter((v) => v.exists !== false);
    setLoading(true);
    Promise.all(
      usable.map((v) =>
        api
          .files(v.id)
          .then((list) => {
            const vf = toVaultFiles(v.id, v.name, list);
            cache.set(v.id, vf);
            return vf;
          })
          .catch(() => cache.get(v.id) ?? []),
      ),
    )
      .then((parts) => {
        setFiles(parts.flat());
        setLoaded(true);
      })
      .finally(() => setLoading(false));
  };

  // Load once to know whether the picked file still exists; again whenever the list opens.
  useEffect(() => {
    if (value?.vault_id) load();
  }, [vaults.map((v) => v.id).join(",")]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (open) load();
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const pool = useMemo(() => (filter ? files.filter(filter) : files), [files, filter]);
  const results = useMemo(() => (open ? searchVaultFiles(pool, q, 60) : []), [pool, q, open]);
  // A fresh list starts on the picked file (when it is shown), a typed query on the best match.
  useEffect(() => {
    const at = !q.trim() && value ? results.findIndex((f) => f.vaultId === value.vault_id && f.path === value.path) : -1;
    setIndex(at > 0 ? at : 0);
  }, [q, open, results.length]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    listRef.current?.querySelector(".wf-fp-item.active")?.scrollIntoView({ block: "nearest" });
  }, [index]);

  // Close when the focus or a click leaves the picker.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const pick = (f: VaultFile | undefined) => {
    if (!f) return;
    onChange({ vault_id: f.vaultId, path: f.path });
    setOpen(false);
    setQ("");
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) setOpen(true);
      else setIndex((i) => Math.min(i + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setIndex((i) => Math.max(i - 1, 0));
    } else if ((e.key === "Home" || e.key === "End") && open && results.length) {
      e.preventDefault();
      setIndex(e.key === "Home" ? 0 : results.length - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (open) pick(results[index]);
      else setOpen(true);
    } else if (e.key === "Escape") {
      if (open) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        setQ("");
      }
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  const vaultName = (vid: string) => vaults.find((v) => v.id === vid)?.name;
  const chosenVault = value?.vault_id ? vaultName(value.vault_id) : undefined;
  const missing =
    !!value?.path && loaded && !loading && (!chosenVault || !files.some((f) => f.vaultId === value.vault_id && f.path === value.path));

  return (
    <div className={`wf-fp${open ? " open" : ""}`} ref={rootRef}>
      <div className="wf-fp-field">
        <Icon name={open ? "search" : "description"} size={16} className="wf-fp-lead" />
        <input
          ref={inputRef}
          id={id}
          className="input wf-fp-input"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && results[index] ? `${listId}-${index}` : undefined}
          aria-label={label}
          placeholder={value?.path ? (open ? `${chosenVault ?? "Missing vault"} / ${value.path}` : undefined) : placeholder}
          value={open ? q : value?.path ? `${chosenVault ?? "Missing vault"} / ${value.path}` : ""}
          onChange={(e) => {
            setQ(e.target.value);
            if (!open) setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onKeyDown={onKeyDown}
          title={value?.path ? `${chosenVault ?? "Missing vault"} / ${value.path}` : undefined}
        />
        {value?.path && !open && (
          <button className="icon-button wf-fp-clear" title="Clear the file" aria-label="Clear the file" onClick={() => onChange(null)}>
            <Icon name="close" size={16} />
          </button>
        )}
      </div>
      {open && (
        <div className="wf-fp-menu" role="listbox" id={listId} ref={listRef} aria-label="Vault files">
          {results.map((f, i) => {
            const marks = q.trim() ? matchIndices(q, f.path) : new Set<number>();
            const name = baseName(f.path);
            const folder = folderOf(f.path);
            const chosen = value?.vault_id === f.vaultId && value.path === f.path;
            return (
            <div
              key={`${f.vaultId}:${f.path}`}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === index}
              className={`wf-fp-item${i === index ? " active" : ""}${chosen ? " chosen" : ""}`}
              onMouseEnter={() => setIndex(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(f)}
            >
              <Icon name={f.kind === "markdown" || /\.md$/i.test(f.path) ? "description" : "draft"} size={16} />
              <span className="wf-fp-text">
                <span className="wf-fp-name"><Marked text={name} marks={marks} from={f.path.length - name.length} /></span>
                {folder && <span className="wf-fp-folder"><Marked text={folder} marks={marks} /></span>}
              </span>
              {chosen && <Icon name="check" size={16} className="wf-fp-check" title="Picked" />}
              <span className="wf-fp-vault" title={`Vault: ${f.vault}`}>{f.vault}</span>
            </div>
            );
          })}
          {!results.length && (
            <div className="wf-fp-empty muted small">
              {loading ? "Loading files…" : !vaults.length ? "Add a vault first: only vault files can be watched." : q.trim() ? `No vault file matches “${q.trim()}”.` : "These vaults have no files yet."}
            </div>
          )}
        </div>
      )}
      {missing && (
        <span className="wf-sched-warn tiny">
          <Icon name="warning" size={14} /> {chosenVault ? "This file isn't in the vault (any more)." : "This vault doesn't exist any more."}
        </span>
      )}
    </div>
  );
}
