import { useEffect, useState } from "react";
import { BrandIcon } from "./BrandIcon";
import { revealVault, vaultMenu } from "../vaultActions";
import { isElectron, isMac } from "../lib/bridge";
import { useApp } from "../store";
import { VaultSidebar } from "../views/VaultSidebar";
import { RepoSidebar } from "../repos/RepoView";
import { useRepos } from "../repos/store";
import { useCalendars } from "../calendars/store";
import { useBoards } from "../boards/store";
import { useEchoes } from "../echoes/store";
import { useWorkflows } from "../workflows/store";
import { useTerminals } from "../terminal/store";
import { canSync, setAutoSync, startVaultSync, useVaultSync } from "../vaultSync";
import { autoSyncOf, hasRepo, lastSyncLabel } from "../lib/idleSync";
import { api } from "../lib/api";
import { Icon, UserIcon } from "./Icon";
import { Resizer } from "./Resizer";
import { MODULES } from "./modules";

export function Sidebar() {
  const sidebar = useApp((s) => s.sidebar);
  const route = useApp((s) => s.route);
  const inVault = route.module === "vault";
  return (
    <aside className={`sidebar${isElectron && isMac ? " has-traffic-lights" : ""}`}>
      <div className="sidebar-drag" />
      {inVault ? (
        <VaultSidebar vaultId={route.vaultId} />
      ) : route.module === "repo" ? (
        <RepoSidebar repoId={route.repoId} page={route.page ?? "files"} />
      ) : sidebar === "vaults" ? (
        <VaultList />
      ) : (
        <ModuleList />
      )}
      <SidebarFooter />
      <Resizer side="left" />
    </aside>
  );
}

function ModuleList() {
  const vaults = useApp((s) => s.vaults);
  const repoCount = useRepos((s) => s.repos.length);
  const calendarCount = useCalendars((s) => s.calendars.length);
  const boardCount = useBoards((s) => s.boards.length);
  const echoCount = useEchoes((s) => s.echoes.length);
  const workflowCount = useWorkflows((s) => s.workflows.length);
  const navigate = useApp((s) => s.navigate);
  const route = useApp((s) => s.route);
  return (
    <div className="sidebar-body">
      <button className="brand" onClick={() => navigate({ module: "dashboard" })}>
        <BrandIcon size={24} /> <span>BRAIN2</span> <span className="version">v{__APP_VERSION__}</span>
      </button>
      <nav className="module-list">
        {MODULES.map((m) => {
          const count = m.id === "vaults" ? vaults.length : m.id === "repos" ? repoCount : m.id === "calendars" ? calendarCount : m.id === "boards" ? boardCount : m.id === "echoes" ? echoCount : m.id === "workflows" ? workflowCount : 0;
          const active = route.module === "coming" ? route.name === m.id : route.module === m.id || (m.id === "calendars" && route.module === "calendar") || (m.id === "boards" && route.module === "board") || (m.id === "echoes" && route.module === "echo") || (m.id === "workflows" && route.module === "workflow");
          return (
            <button
              key={m.id}
              className={`module-item${active ? " active" : ""}`}
              onClick={() =>
                m.id === "vaults"
                  ? (useApp.getState().setSidebar("vaults"), navigate({ module: "vaults" }))
                  : m.id === "repos"
                    ? navigate({ module: "repos" })
                    : m.id === "calendars"
                      ? navigate({ module: "calendars" })
                      : m.id === "boards"
                        ? navigate({ module: "boards" })
                        : m.id === "echoes"
                          ? navigate({ module: "echoes" })
                          : m.id === "workflows"
                            ? navigate({ module: "workflows" })
                        : navigate({ module: "coming", name: m.id })
              }
            >
              <Icon name={m.icon} size={20} />
              <span className="module-text">
                <span className="module-label">{m.label}</span>
                <span className="module-count">
                  {`${count} local ${m.unit}`}
                </span>
              </span>
              <Icon name="chevron_right" size={18} className="module-arrow" />
            </button>
          );
        })}
      </nav>
    </div>
  );
}

function VaultList() {
  const vaults = useApp((s) => s.vaults);
  const navigate = useApp((s) => s.navigate);
  const showMenu = useApp((s) => s.showMenu);
  return (
    <div className="sidebar-body">
      <div className="sidebar-header">
        <button className="icon-button" title="Back" onClick={() => (useApp.getState().setSidebar("modules"), navigate({ module: "dashboard" }))}>
          <Icon name="arrow_back" size={20} />
        </button>
        <span className="sidebar-title">Vaults</span>
        <button className="icon-button" title="New vault" onClick={() => useApp.getState().setCreateVaultOpen(true)}>
          <Icon name="add" size={20} />
        </button>
      </div>
      <div className="vault-list">
        {vaults.map((v) => (
          <button
            key={v.id}
            className={`vault-item${v.exists ? "" : " missing"}`}
            onClick={() => navigate({ module: "vault", vaultId: v.id })}
            onContextMenu={(e) => {
              e.preventDefault();
              showMenu(e, vaultMenu(v));
            }}
            onDoubleClick={() => revealVault(v)}
            title={v.path}
          >
            <UserIcon value={v.icon} fallback="inventory_2" size={20} />
            <span className="vault-text">
              <span className="vault-name">{v.name}</span>
              <span className="vault-meta">
                {v.exists ? `${v.note_count} notes · ${v.file_count} files` : "Folder not found"}
              </span>
            </span>
            {canSync(v) ? (
              <span
                role="button"
                className="icon-button vault-item-sync"
                title={v.connections?.notion?.length ? "Sync with Notion" : "Sync with Git"}
                onClick={(e) => {
                  e.stopPropagation();
                  startVaultSync(v.id);
                }}
              >
                <Icon name="sync" size={18} />
              </span>
            ) : null}
          </button>
        ))}
        {!vaults.length && <div className="empty small">No vaults yet.</div>}
      </div>
    </div>
  );
}

/** Idle auto-sync of the open vault (only once it has a repository); its timing is set in Settings › Vaults. */
function AutoSyncSwitch() {
  const vault = useApp((s) => {
    const r = s.route;
    return r.module === "vault" ? s.vaults.find((v) => v.id === r.vaultId) : undefined;
  });
  const on = useApp((s) => autoSyncOf(s.settings.autoSync, vault?.id ?? "").on);
  const idleMinutes = useApp((s) => autoSyncOf(s.settings.autoSync, vault?.id ?? "").idleMinutes);
  const cfg = { on, idleMinutes };
  if (!vault || !hasRepo(vault)) return null;
  const title = cfg.on
    ? `Auto-sync on: ${vault.name} syncs with its repository after ${cfg.idleMinutes} min without using BRAIN2. Click to turn off.`
    : `Auto-sync off. Click to sync ${vault.name} with its repository after ${cfg.idleMinutes} min without using BRAIN2.`;
  return (
    <>
      <button className={`icon-button autosync-switch${cfg.on ? " on" : ""}`} role="switch" aria-checked={cfg.on} title={title}
        onClick={() => setAutoSync(vault.id, { on: !cfg.on })}>
        <Icon name="autorenew" size={18} />
        <span className={`toggle small${cfg.on ? " on" : ""}`}><span /></span>
      </button>
      <LastSync vaultId={vault.id} />
    </>
  );
}

/** "Last sync 14:32" beside the auto-sync switch: reloaded after every sync (any window) and each minute. */
function LastSync({ vaultId }: { vaultId: string }) {
  const busy = useVaultSync((s) => !!s.busy[vaultId]);
  const vaultsVersion = useApp((s) => s.vaults); // a sync anywhere ("vault.sync") reloads the vault list
  const [last, setLast] = useState<string | null | undefined>(undefined);
  const [, tick] = useState(0);
  useEffect(() => {
    if (busy) return;
    let live = true;
    api.vaultGit(vaultId).then((s) => live && setLast(s.last_sync), () => undefined);
    return () => {
      live = false;
    };
  }, [vaultId, busy, vaultsVersion]);
  useEffect(() => {
    const t = window.setInterval(() => tick((n) => n + 1), 60_000);
    return () => window.clearInterval(t);
  }, []);
  if (last === undefined && !busy) return null;
  const label = busy ? "Syncing…" : lastSyncLabel(last);
  return (
    <span className="last-sync" title={last ? `Last synced ${new Date(last).toLocaleString()}` : "This vault has not synced yet"}>
      {label.startsWith("Last sync ") ? (
        <>
          <span>Last sync</span>
          <span>{label.slice("Last sync ".length)}</span>
        </>
      ) : (
        label
      )}
    </span>
  );
}

function SidebarFooter() {
  const openSettings = useApp((s) => s.openSettings);
  return (
    <div className="sidebar-footer">
      <button className="icon-button" title="Settings" onClick={() => openSettings("general")}>
        <Icon name="settings" size={20} />
      </button>
      <button className="icon-button" title="Account connectors" onClick={() => openSettings("connectors")}>
        <Icon name="hub" size={20} />
      </button>
      <button className="icon-button" title="Sync & Backup" onClick={() => openSettings("sync")}>
        <Icon name="cloud_sync" size={20} />
      </button>
      <AutoSyncSwitch />
      <span className="spacer" />
      <button className="icon-button" title="Toggle terminal (Ctrl+`)" onClick={() => useTerminals.getState().toggle()}>
        <Icon name="terminal" size={20} />
      </button>
    </div>
  );
}
