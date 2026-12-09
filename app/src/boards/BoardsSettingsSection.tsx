// Settings → Boards: every board with its kind badge (Local, Vault, GitHub project with owner #number, Merged),
// where its cards live, and Open, Sync (re-read content) and Delete (BoardService.delete, after confirming).
import { useEffect, useMemo, useState } from "react";
import { Icon, UserIcon } from "../components/Icon";
import { Spinner } from "../components/Spinner";
import { bridge } from "../lib/bridge";
import type { BoardInfo } from "../lib/boardTypes";
import { reportError, useApp } from "../store";
import { deleteFromSettings, goToBoard, goToBoards, syncFromSettings } from "./settingsActions";
import {
  KIND_ICON, boardBadges, boardDetail, boardsTotalsText, githubRef, mergedSources, mergedUsing, sortBoards, syncSummary,
} from "./settingsList";
import { useBoards } from "./store";
import "../styles/boardsSettings.css";

type SyncView =
  | { busy: true }
  | { busy: false; ok: boolean; level: "ok" | "warn" | "error"; title: string; details: string[]; url?: string | null };

export function BoardsSettingsSection() {
  const { boards, loaded } = useBoards();
  const vaults = useApp((s) => s.vaults);
  const [error, setError] = useState<string | null>(null);
  const [sync, setSync] = useState<Record<string, SyncView>>({});
  const [deleting, setDeleting] = useState<string | null>(null);

  const load = () => {
    setError(null);
    useBoards.getState().load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  };
  useEffect(load, []);

  const list = useMemo(() => sortBoards(boards), [boards]);

  const runSync = async (b: BoardInfo) => {
    setSync((s) => ({ ...s, [b.id]: { busy: true } }));
    try {
      const res = await syncFromSettings(b, boards);
      const url = b.kind === "github" ? res.parts[0]?.url : undefined;
      setSync((s) => ({ ...s, [b.id]: { busy: false, ...syncSummary(res), url } }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setSync((s) => ({ ...s, [b.id]: { busy: false, ok: false, level: "error", title: "Sync failed", details: [msg] } }));
    }
  };

  const runDelete = async (b: BoardInfo) => {
    setDeleting(b.id);
    try {
      // Results of this board and of merged boards that listed it are stale once it is gone.
      const stale = new Set([b.id, ...mergedUsing(b, boards).map((m) => m.id)]);
      if (await deleteFromSettings(b, boards)) {
        setSync((s) => Object.fromEntries(Object.entries(s).filter(([id]) => !stale.has(id))));
      }
    } catch (e) {
      reportError(e);
    } finally {
      setDeleting(null);
    }
  };

  return (
    <>
      <h2>Boards</h2>
      <p className="muted small">
        Every board in BRAIN2. Local boards are Markdown files stored in BRAIN2, vault boards are linked to a kanban file in
        a vault, GitHub boards show a GitHub project live, and merged boards show several boards together. Sync reads the
        board again and refreshes any open view. Deleting a GitHub, vault or merged board only removes it from BRAIN2.
      </p>
      <div className="connector-group" data-testid="boards-settings-list">
        <div className="connector-group-head">
          <h3>Boards</h3>
          {loaded && !error && list.length > 0 && <span className="muted small brd-set-totals">{boardsTotalsText(list)}</span>}
          <button className="btn btn-small" onClick={load} title="Reload the list" aria-label="Reload boards">
            <Icon name="refresh" size={16} />
          </button>
        </div>
        {error ? (
          <div className="muted small connector-empty brd-set-msg">
            <Icon name="error" size={16} /> Boards could not load: {error}
            <button className="btn btn-small" onClick={load}><Icon name="refresh" size={16} /> Try again</button>
          </div>
        ) : !loaded ? (
          <Spinner />
        ) : !list.length ? (
          <div className="muted small connector-empty brd-set-msg" data-testid="boards-empty">
            No boards yet.
            <button className="btn btn-small" onClick={goToBoards}><Icon name="add" size={16} /> New board</button>
          </div>
        ) : (
          <div className="brd-set-list">
            {list.map((b) => {
              const s = sync[b.id];
              const badges = boardBadges(b, boards);
              const detail = boardDetail(b, boards, vaults);
              const ref = githubRef(b);
              const usedBy = mergedUsing(b, boards);
              const emptyMerge = b.kind === "merged" && !mergedSources(b, boards).boards.length;
              return (
                <div key={b.id} className={`brd-set-item is-${b.kind}`} data-board={b.id} data-kind={b.kind}>
                  <div className="brd-set-row">
                    <span className="brd-set-icon" aria-hidden="true">
                      <UserIcon value={b.icon ?? ""} fallback={KIND_ICON[b.kind]} size={16} />
                    </span>
                    <div className="brd-set-text">
                      <span className="brd-set-title">
                        <strong className="brd-set-name" title={b.name}>{b.name}</strong>
                        {badges.map((x) => (
                          <span key={x.label} className={`brd-set-badge is-${x.kind}`} title={x.title}
                            data-testid="board-badge" data-kind={x.kind}>
                            <Icon name={KIND_ICON[x.kind]} size={13} /> {x.label}
                            {b.kind === "github" && x.kind === "github" && ref && <span className="brd-set-ref">· {ref}</span>}
                          </span>
                        ))}
                      </span>
                      <span className="brd-set-meta">
                        <span className="brd-set-detail" title={detail}>{detail}</span>
                        {usedBy.length > 0 && (
                          <span title={usedBy.map((m) => m.name).join("\n")}>
                            <Icon name="join" size={14} /> In {usedBy.length === 1 ? `“${usedBy[0].name}”` : `${usedBy.length} merged boards`}
                          </span>
                        )}
                      </span>
                    </div>
                    <div className="brd-set-actions">
                      <button className="btn btn-small" data-action="open" title="Open this board" aria-label={`Open ${b.name}`}
                        onClick={() => goToBoard(b.id)}>
                        <Icon name="open_in_new" size={15} /> Open
                      </button>
                      <button className="btn btn-small" data-action="sync"
                        title={emptyMerge ? "This merged board has no boards left" : b.kind === "github" ? "Fetch the project from GitHub again" : "Read the board again and refresh open views"}
                        aria-label={`Sync ${b.name}`} disabled={emptyMerge || s?.busy} onClick={() => runSync(b)}>
                        <Icon name={s?.busy ? "progress_activity" : "sync"} size={15} className={s?.busy ? "spin" : undefined} />
                        {s?.busy ? "Syncing…" : "Sync"}
                      </button>
                      <button className="btn btn-small" data-action="delete" title="Delete board" aria-label={`Delete ${b.name}`}
                        disabled={deleting === b.id} onClick={() => runDelete(b)}>
                        <Icon name="delete" size={15} /> Delete
                      </button>
                    </div>
                  </div>
                  {s && !s.busy && (
                    <div className={`brd-set-result is-${s.level}`} data-testid="board-sync-result" role="status">
                      <Icon name={s.level === "ok" ? "check_circle" : s.level === "warn" ? "warning" : "error"} size={16} />
                      <div>
                        <div>
                          {s.title}
                          {s.url && (
                            <button className="link-button brd-set-link" onClick={() => bridge.openExternal(s.url!)}>
                              Open on GitHub
                            </button>
                          )}
                        </div>
                        {s.details.length > 0 && <ul>{s.details.map((d, i) => <li key={i}>{d}</li>)}</ul>}
                      </div>
                      <button className="icon-button" aria-label="Dismiss sync result" title="Dismiss"
                        onClick={() => setSync(({ [b.id]: _, ...rest }) => rest)}>
                        <Icon name="close" size={14} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
