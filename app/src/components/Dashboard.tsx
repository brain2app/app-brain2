import { BrandIcon } from "./BrandIcon";
import { vaultMenu } from "../vaultActions";
import { bridge, modKey } from "../lib/bridge";
import { type Route, useApp } from "../store";
import { useRepos } from "../repos/store";
import { useCalendars } from "../calendars/store";
import { canSync, startVaultSync } from "../vaultSync";
import { Icon, UserIcon } from "./Icon";
import { MODULES } from "./modules";
import { moduleMenu } from "./moduleActions";

const BUILT: Record<string, Route> = {
  vaults: { module: "vaults" },
  repos: { module: "repos" },
  calendars: { module: "calendars" },
  boards: { module: "boards" },
  echoes: { module: "echoes" },
  workflows: { module: "workflows" },
};

export function Dashboard() {
  const vaults = useApp((s) => s.vaults);
  const repoCount = useRepos((s) => s.repos.length);
  const calendarCount = useCalendars((s) => s.calendars.length);
  const navigate = useApp((s) => s.navigate);
  return (
    <div className="page">
      <div className="page-inner">
        <h1 className="page-title">
          <BrandIcon size={40} /> BRAIN2
        </h1>
        <p className="muted">Your personal assistant harness. Vaults and repos, with a terminal everywhere (Ctrl+`).</p>
        <div className="card-grid">
          {MODULES.map((m) => (
            <button
              key={m.id}
              className={`card${m.id in BUILT ? "" : " card-disabled"}`}
              onClick={() => navigate(BUILT[m.id] ?? { module: "coming", name: m.id })}
              onContextMenu={(e) => {
                e.preventDefault();
                useApp.getState().showMenu(e, moduleMenu(m.id));
              }}
            >
              <Icon name={m.icon} size={26} />
              <strong>{m.label}</strong>
              <span className="muted small">
                {m.id === "vaults" ? `${vaults.length} local vaults` : m.id === "repos" ? `${repoCount} local repos` : m.id === "calendars" ? `${calendarCount} calendars` : m.id in BUILT ? m.label : "Coming in a later wave"}
              </span>
            </button>
          ))}
        </div>
        <div className="muted small shortcuts">
          <kbd>{modKey}</kbd>+<kbd>O</kbd> quick switcher · <kbd>{modKey}</kbd>+<kbd>P</kbd> command palette ·{" "}
          <kbd>{modKey}</kbd>+<kbd>,</kbd> settings
        </div>
      </div>
    </div>
  );
}

export function VaultsHome() {
  const vaults = useApp((s) => s.vaults);
  const loaded = useApp((s) => s.vaultsLoaded);
  const navigate = useApp((s) => s.navigate);
  const showMenu = useApp((s) => s.showMenu);
  const create = () => useApp.getState().setCreateVaultOpen(true);
  if (!loaded) return null;
  if (!vaults.length) {
    return (
      <div className="page center">
        <div className="hero">
          <Icon name="inventory_2" size={56} />
          <h2>Create your first vault</h2>
          <p className="muted">
            A vault is a folder of notes — Markdown, PDFs, text, JSON and YAML. Create a new one, or open any existing folder
            (an Obsidian vault works too).
          </p>
          <button className="btn btn-primary btn-large" onClick={create}>
            <Icon name="add" size={20} /> Create vault
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="page">
      <div className="page-inner">
        <div className="page-head">
          <h1 className="page-title">Vaults</h1>
          <button className="btn btn-primary" onClick={create}>
            <Icon name="add" size={18} /> New vault
          </button>
        </div>
        <div className="card-grid">
          {vaults.map((v) => (
            <div
              key={v.id}
              className="card vault-card"
              role="button"
              tabIndex={0}
              onClick={() => navigate({ module: "vault", vaultId: v.id })}
              onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && navigate({ module: "vault", vaultId: v.id })}
              onContextMenu={(e) => {
                e.preventDefault();
                showMenu(e, vaultMenu(v));
              }}
            >
              <UserIcon value={v.icon} fallback="inventory_2" size={26} />
              <strong>{v.name}</strong>
              <span className="muted small">{v.exists ? `${v.note_count} notes · ${v.file_count} files` : "Folder not found"}</span>
              <span className="muted tiny path">{v.path}</span>
              {canSync(v) ? (
                <span
                  role="button"
                  className="btn btn-small card-sync"
                  title={v.connections?.notion?.length ? "Sync with Notion" : "Sync with Git"}
                  onClick={(e) => {
                    e.stopPropagation();
                    startVaultSync(v.id);
                  }}
                >
                  <Icon name="sync" size={16} /> Sync
                </span>
              ) : null}
              <div className="vault-card-actions">
                <button
                  className="btn btn-small"
                  title="Open the vault here"
                  onClick={(e) => {
                    e.stopPropagation();
                    navigate({ module: "vault", vaultId: v.id });
                  }}
                >
                  <Icon name="open_in_browser" size={16} /> Open
                </button>
                <button
                  className="btn btn-small"
                  title="Open the vault in a new window (as many as you like)"
                  onClick={(e) => {
                    e.stopPropagation();
                    bridge.openWindow({ vault: v.id });
                  }}
                >
                  <Icon name="open_in_new" size={16} /> New window
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function ComingSoon({ name }: { name: string }) {
  const m = MODULES.find((x) => x.id === name);
  return (
    <div className="page center">
      <div className="hero">
        <Icon name={m?.icon ?? "construction"} size={56} />
        <h2>{m?.label ?? name}</h2>
        <p className="muted">This module arrives in a later wave.</p>
      </div>
    </div>
  );
}
