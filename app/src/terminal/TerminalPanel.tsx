// Bottom terminal panel (VS Code style): one tab per terminal, resizable, available in every module.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { modKey } from "../lib/bridge";
import type { TerminalInfo } from "../lib/repoTypes";
import { promptDialog, reportError, useApp } from "../store";
import { getSession, restyleSessions } from "./sessions";
import { foregroundOf, headerBackground, lookOf, panelBackground, solidBackground } from "./look";
import { MAX_COLS, contextFolder, useTerminals } from "./store";
import { focusOnMount } from "./selection";

/** Drag and drop of terminal tabs (to reorder them or move them to another column). */
const DRAG_TYPE = "application/x-brain2-terminal";
const dragged = (e: React.DragEvent) => e.dataTransfer.types.includes(DRAG_TYPE);
type TabDrop = { id: string; after: boolean };
/** Where a tab dropped on a pane goes: into that column, or a new column at the left/right edge. */
type PaneDrop = { col: number; edge: "left" | "right" | null };

/** True when focusing a terminal wouldn't take the focus away from something else (the editor, an input...). */
function mayTakeFocus(el: HTMLElement): boolean {
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) return true;
  const panel = el.closest(".terminal-panel");
  return !!panel && panel.contains(active);
}

function TerminalView({ id, focus }: { id: string; focus: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const shell = useTerminals((s) => s.terminals.find((t) => t.id === id)?.shell);
  getSession(id).shell = shell;
  const height = useTerminals((s) => s.height);
  const maximized = useTerminals((s) => s.maximized);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const session = getSession(id);
    session.onExit = () => useTerminals.getState().refresh();
    session.attach(el);
    // Focus only when nothing else holds it (or it's already in the panel): a terminal that appears because an
    // agent or a workflow step started it never takes the focus from the editor.
    if (focus && (useTerminals.getState().focusId === id || mayTakeFocus(el))) session.term.focus();
    const ro = new ResizeObserver(() => session.fitNow());
    ro.observe(el);
    return () => ro.disconnect();
  }, [id]);
  useEffect(() => {
    getSession(id).fitNow();
  }, [id, height, maximized]);
  return <div className="terminal-view" ref={ref} />;
}

async function renameTerminal(term: TerminalInfo) {
  const title = await promptDialog("Rename terminal", { value: term.title, okLabel: "Rename" });
  if (title) useTerminals.getState().rename(term.id, title).catch(reportError);
}

function tabMenu(e: { clientX: number; clientY: number }, term: TerminalInfo) {
  const t = useTerminals.getState();
  useApp.getState().showMenu(e, [
    { label: "Move to left", icon: "arrow_back", disabled: !t.canMove(term.id, -1), action: () => t.move(term.id, -1) },
    { label: "Move to right", icon: "arrow_forward", disabled: !t.canMove(term.id, 1), action: () => t.move(term.id, 1) },
    { separator: true },
    { label: "Duplicate", icon: "content_copy", action: () => t.duplicate(term.id).catch(reportError) },
    { label: "Rename…", icon: "edit", action: () => renameTerminal(term) },
    { separator: true },
    { label: "Kill terminal", icon: "close", danger: true, action: () => t.close(term.id) },
  ]);
}

/** Bottom terminal panel: shown only when the user opens it (or an action they started reveals it). */
export function TerminalPanel() {
  const { terminals, activeId, focusId, open, height, maximized, cols, shown } = useTerminals();
  const settings = useApp((s) => s.settings);
  const [dragging, setDragging] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [tabDrop, setTabDrop] = useState<TabDrop | null>(null);
  const [paneDrop, setPaneDrop] = useState<PaneDrop | null>(null);
  const visible = open;

  useEffect(() => {
    // Restyle after the theme variables have been applied.
    const t = setTimeout(() => restyleSessions(lookOf(settings.terminal)), 50);
    return () => clearTimeout(t);
  }, [settings]);

  if (!visible) return null;

  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;
    setDragging(true);
    const move = (ev: PointerEvent) => useTerminals.getState().setHeight(startH + (startY - ev.clientY));
    const up = () => {
      setDragging(false);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const endDrag = () => {
    setDragId(null);
    setTabDrop(null);
    setPaneDrop(null);
  };
  const t = useTerminals.getState();
  const active = terminals.find((x) => x.id === activeId) ?? null;
  const colOf = (id: string) => cols[id] ?? 0;
  const columns = [...new Set(terminals.map((x) => colOf(x.id)))].sort((a, b) => a - b);
  // Tabs grouped by column, left to right.
  const ordered = [...terminals].sort((a, b) => colOf(a.id) - colOf(b.id));

  return (
    <section
      className={`terminal-panel${maximized ? " maximized" : ""}${dragging ? " dragging" : ""}`}
      style={{
        ...(maximized ? {} : { height }),
        // Header and body paint the terminal color at its opacity; behind them the window is
        // see-through, so lower opacity shows what is behind the app.
        ["--terminal-solid" as string]: solidBackground(lookOf(settings.terminal)),
        ["--terminal-fg" as string]: foregroundOf(lookOf(settings.terminal)),
        ["--terminal-header-bg" as string]: headerBackground(lookOf(settings.terminal)),
      }}
    >
      <div className="terminal-resizer" onPointerDown={startDrag} onDoubleClick={() => t.setHeight(260)} />
      <header className="terminal-header">
        <div className="terminal-tabs" role="tablist">
          {ordered.map((term, i) => (
            <div
              key={term.id}
              role="tab"
              aria-selected={term.id === activeId}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(DRAG_TYPE, term.id);
                e.dataTransfer.effectAllowed = "move";
                setDragId(term.id);
              }}
              onDragEnd={endDrag}
              onDragOver={(e) => {
                if (!dragged(e) || dragId === term.id) return;
                e.preventDefault();
                const r = e.currentTarget.getBoundingClientRect();
                const after = e.clientX > r.left + r.width / 2;
                if (tabDrop?.id !== term.id || tabDrop.after !== after) setTabDrop({ id: term.id, after });
              }}
              onDrop={(e) => {
                const id = e.dataTransfer.getData(DRAG_TYPE);
                e.preventDefault();
                if (id && tabDrop) t.place(id, term.id, tabDrop.after);
                endDrag();
              }}
              className={`terminal-tab${term.id === activeId ? " active" : ""}${term.id === dragId ? " drag-source" : ""}${tabDrop?.id === term.id ? (tabDrop.after ? " drop-after" : " drop-before") : ""}${columns.length > 1 && shown[colOf(term.id)] === term.id ? " shown" : ""}${term.alive ? "" : " exited"}${i > 0 && colOf(ordered[i - 1].id) !== colOf(term.id) ? " col-start" : ""}`}
              title={`${term.title} — ${term.cwd} (${term.shell})\nClick again (or right-click) for options`}
              onClick={(e) => (term.id === activeId ? tabMenu(e, term) : t.activate(term.id))}
              onContextMenu={(e) => {
                e.preventDefault();
                t.activate(term.id);
                tabMenu(e, term);
              }}
              onDoubleClick={() => renameTerminal(term)}
              onAuxClick={(e) => e.button === 1 && t.close(term.id)}
            >
              <Icon name={term.key?.startsWith("repo:") ? "account_tree" : term.key?.startsWith("vault:") ? "sync" : "terminal"} size={15} />
              <span className="terminal-tab-title">{term.title}</span>
              <button
                className="terminal-tab-close"
                title="Kill terminal"
                onClick={(e) => {
                  e.stopPropagation();
                  t.close(term.id);
                }}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          ))}
        </div>
        <div className="terminal-actions">
          <button className="icon-button" title={`New terminal (${modKey === "⌘" ? "⌃" : "Ctrl"}+⇧+\`)`} onClick={() => t.create({ cwd: contextFolder() })}>
            <Icon name="add" size={18} />
          </button>
          <button
            className="icon-button"
            title="Kill active terminal"
            disabled={!active}
            onClick={() => active && t.close(active.id)}
          >
            <Icon name="delete" size={18} />
          </button>
          <button className="icon-button" title={maximized ? "Restore panel size" : "Maximize panel"} onClick={() => t.setMaximized(!maximized)}>
            <Icon name={maximized ? "keyboard_arrow_down" : "keyboard_arrow_up"} size={18} />
          </button>
          <button className="icon-button" title={`Hide terminal (${modKey === "⌘" ? "⌃" : "Ctrl"}+\`)`} onClick={() => t.setOpen(false)}>
            <Icon name="close" size={18} />
          </button>
        </div>
      </header>
      <div className="terminal-body" style={panelBackground(lookOf(settings.terminal))}>
        {terminals.length ? (
          <div className="terminal-columns">
            {columns.map((c) => {
              const id = shown[c] ?? terminals.find((x) => colOf(x.id) === c)?.id;
              if (!id) return null;
              const room = columns.length < MAX_COLS;
              return (
                <div
                  key={c}
                  className={`terminal-pane${columns.length > 1 && id === activeId ? " focused" : ""}`}
                  onMouseDown={() => id !== activeId && t.activate(id)}
                  onDragOver={(e) => {
                    if (!dragged(e)) return;
                    e.preventDefault();
                    const r = e.currentTarget.getBoundingClientRect();
                    const x = (e.clientX - r.left) / r.width;
                    // Edges of the outer panes open a new column (when there's room).
                    const edge = room && c === columns[0] && x < 0.25 ? "left" : room && c === columns.at(-1) && x > 0.75 ? "right" : null;
                    if (paneDrop?.col !== c || paneDrop.edge !== edge) setPaneDrop({ col: c, edge });
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node)) setPaneDrop((p) => (p?.col === c ? null : p));
                  }}
                  onDrop={(e) => {
                    const dropped = e.dataTransfer.getData(DRAG_TYPE);
                    e.preventDefault();
                    if (dropped && paneDrop) t.toColumn(dropped, paneDrop.edge === "left" ? -1 : paneDrop.edge === "right" ? c + 1 : c);
                    endDrag();
                  }}
                >
                  <TerminalView key={id} id={id} focus={focusOnMount(id, activeId, focusId)} />
                  {paneDrop?.col === c && dragId && (
                    <div className={`terminal-drop-zone${paneDrop.edge ? ` edge-${paneDrop.edge}` : ""}`}>
                      <span>{paneDrop.edge ? "New column" : "Move here"}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="empty small">
            No terminal open.
            <button className="btn btn-small" onClick={() => t.create({ cwd: contextFolder() })}>
              <Icon name="add" size={16} /> New terminal
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
