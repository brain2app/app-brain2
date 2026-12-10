// Workflow module: a visual canvas (n8n-like) that connects triggers, echoes, vaults and repos.
import {
  Background,
  BackgroundVariant,
  type Connection,
  Controls,
  type Edge,
  Handle,
  MiniMap,
  type NodeProps,
  Position,
  ReactFlow,
  ReactFlowProvider,
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  type EdgeChange,
  type NodeChange,
  useNodesInitialized,
  useReactFlow,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Fragment, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useCalendars } from "../calendars/store";
import { Icon } from "../components/Icon";
import { Spinner } from "../components/Spinner";
import { useEchoes } from "../echoes/store";
import { workflowApi } from "../lib/api";
import type { WfNodeType, WfRun, WfRunSummary, WfStep, Workflow } from "../lib/workflowTypes";
import { useRepos } from "../repos/store";
import { type MenuItem, confirmDialog, promptDialog, reportError, useApp } from "../store";
import { CATEGORIES, type Names, type PaletteItem, exitLabel, exitsOf, isWhen, kindOf, nodeTitle, paletteSections, summary } from "./catalog";
import { type FlowNode, freeSpot, fromFlow, fromFlowEdge, newFlowEdge, toFlow, toFlowEdge, viewportShowsAll } from "./flow";
import { WorkflowMonitor } from "./Monitor";
import { PausedBanner } from "./PauseControls";
import { useWorkflowTabEvent } from "./pause";
import { BeepEditor } from "./BeepEditor";
import { OpenFileEditor } from "./OpenFileEditor";
import { tookLabel } from "./monitorLayout";
import { AggregateEditor } from "./AggregateEditor";
import { AlwaysEditor } from "./AlwaysEditor";
import { AskEchoEditor } from "./AskEchoEditor";
import { askEchoStepLabel } from "./askecho";
import { SetVarEditor } from "./SetVarEditor";
import { setVarStepLabel } from "./setvar";
import { UpdateDocEditor } from "./UpdateDocEditor";
import { updateDocStepLabel } from "./updatedoc";
import { WriteDocEditor } from "./WriteDocEditor";
import { writeDocStepLabel } from "./writedoc";
import { CalendarEventEditor } from "./CalendarEventEditor";
import { FileWatchEditor } from "./FileWatchEditor";
import { CaseEditor } from "./CaseEditor";
import { ConditionEditor } from "./ConditionEditor";
import { convertFilter } from "./conditions";
import { RepoWatchEditor } from "./RepoWatchEditor";
import { RunSteps } from "./RunSteps";
import { RunTerminalEditor } from "./RunTerminalEditor";
import { runTermStepLabel } from "./runterm";
import { repoIssue, repoIssueTitle, sourceOf, validationKey } from "./repowatch";
import { useRepoChecks } from "./repoChecks";
import { ScheduleEditor } from "./ScheduleEditor";
import { useClocks, useWorkflows } from "./store";

const pref = (k: string) => localStorage.getItem(`brain2.workflow.${k}`) === "1";
const setPref = (k: string, on: boolean) => localStorage.setItem(`brain2.workflow.${k}`, on ? "1" : "0");
/** Grid / snap step, in canvas pixels. */
const GRID = 20;

const ago = (iso?: string | null) => {
  if (!iso) return "";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
};

const RUN_LABEL: Record<WfRun["status"], string> = { running: "Running", done: "Finished", error: "Failed", stopped: "Stopped" };

function useNames(): Names {
  const vaults = useApp((s) => s.vaults);
  const repos = useRepos((s) => s.repos);
  const echoes = useEchoes((s) => s.echoes);
  const calendars = useCalendars((s) => s.calendars);
  const clocks = useClocks((s) => s.clocks);
  return useMemo(
    () => ({
      vault: (id) => vaults.find((v) => v.id === id)?.name,
      repo: (id) => repos.find((r) => r.id === id)?.name,
      echo: (id) => echoes.find((e) => e.id === id)?.name,
      calendar: (id) => calendars.find((c) => c.id === id)?.name,
      clock: (id) => clocks.find((c) => c.id === id && !c.builtin)?.name,
    }),
    [vaults, repos, echoes, calendars, clocks],
  );
}

function useSources() {
  useEffect(() => {
    useEchoes.getState().load().catch(() => undefined);
    useRepos.getState().load().catch(() => undefined);
    useCalendars.getState().load().catch(() => undefined);
    useClocks.getState().load().catch(() => undefined);
  }, []);
}

async function removeWorkflow(wf: Workflow): Promise<boolean> {
  const ok = await confirmDialog(`Delete “${wf.name}”?`, "The workflow and its run history are deleted. Notes, repos and echoes it used are not touched.", {
    okLabel: "Delete",
    danger: true,
  });
  if (!ok) return false;
  try {
    await workflowApi.remove(wf.id);
    await useWorkflows.getState().load();
    return true;
  } catch (e) {
    reportError(e);
    return false;
  }
}

async function newWorkflow() {
  const name = await promptDialog("New workflow", { label: "Name", okLabel: "Create" });
  if (!name?.trim()) return;
  try {
    const wf = await workflowApi.create({ name: name.trim() });
    await useWorkflows.getState().load();
    useApp.getState().navigate({ module: "workflow", workflowId: wf.id });
  } catch (e) {
    reportError(e);
  }
}

function workflowMenu(wf: Workflow, onDeleted?: () => void): MenuItem[] {
  return [
    {
      label: "Duplicate",
      icon: "content_copy",
      action: () =>
        workflowApi
          .duplicate(wf.id)
          .then(() => useWorkflows.getState().load())
          .catch(reportError),
    },
    { separator: true },
    { label: "Delete", icon: "delete", danger: true, action: async () => (await removeWorkflow(wf)) && onDeleted?.() },
  ];
}

// ---------------------------------------------------------------------------- list
export function WorkflowsHome() {
  const { workflows, loaded, live } = useWorkflows();
  const [tab, setTab] = useState<"workflows" | "monitor">(() => (localStorage.getItem("brain2.workflow.tab") === "monitor" ? "monitor" : "workflows"));
  const pick = (t: "workflows" | "monitor") => (setTab(t), localStorage.setItem("brain2.workflow.tab", t));
  useWorkflowTabEvent(setTab); // menu bar / tray "Monitor"
  const navigate = useApp((s) => s.navigate);
  const showMenu = useApp((s) => s.showMenu);
  useEffect(() => {
    useWorkflows.getState().load().catch(() => undefined);
  }, []);
  const error = useWorkflows((s) => s.error);
  if (error)
    return (
      <div className="page center">
        <div className="hero">
          <Icon name="error" size={56} />
          <h2>Workflow could not load</h2>
          <p className="muted">{error}</p>
          <button className="btn" onClick={() => useWorkflows.getState().load().catch(() => undefined)}>
            <Icon name="refresh" size={18} /> Try again
          </button>
        </div>
      </div>
    );
  if (!loaded) return <div className="page center"><Spinner /></div>;
  return (
    <div className={`page${workflows.length ? "" : " center"}`}>
      {workflows.length ? (
        <div className="page-inner">
          <div className="page-head">
            <h1 className="page-title">Workflow</h1>
            <div className="segmented wf-home-tabs">
              <button className={tab === "workflows" ? "active" : ""} onClick={() => pick("workflows")}>
                <Icon name="conversion_path" size={16} /> Workflows
              </button>
              <button className={tab === "monitor" ? "active" : ""} onClick={() => pick("monitor")}>
                <Icon name="monitor_heart" size={16} /> Monitor
              </button>
            </div>
            <span className="spacer" />
            <button className="btn btn-primary" onClick={newWorkflow}>
              <Icon name="add" size={18} /> Add new
            </button>
          </div>
          <PausedBanner />
          {tab === "monitor" ? <WorkflowMonitor /> : <div className="card-grid">
            {workflows.map((wf) => {
              const run = live[wf.id] ?? wf.last_run;
              return (
                <div key={wf.id} className="card echo-card wf-card" role="button" tabIndex={0}
                  onClick={() => navigate({ module: "workflow", workflowId: wf.id })}
                  onContextMenu={(e) => (e.preventDefault(), showMenu(e, workflowMenu(wf)))}>
                  <Icon name="conversion_path" size={26} />
                  <strong>{wf.name}</strong>
                  <span className="muted small board-card-sub">
                    {wf.nodes.length} node{wf.nodes.length === 1 ? "" : "s"}
                    {run ? ` · ${RUN_LABEL[run.status].toLowerCase()} ${ago(run.started_at)}` : ""}
                  </span>
                  <span className={`kind-badge${wf.enabled ? " wf-on" : ""}`}>{wf.enabled ? "Active" : "Off"}</span>
                  <div className="echo-card-actions" onClick={(e) => e.stopPropagation()}>
                    <button className="icon-button" title="Run now" onClick={() => workflowApi.run(wf.id).catch(reportError)}>
                      <Icon name="play_arrow" size={18} />
                    </button>
                    <button className="icon-button" title="More" onClick={(e) => showMenu(e, workflowMenu(wf))}>
                      <Icon name="more_horiz" size={18} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>}
        </div>
      ) : (
        <div className="hero">
          <Icon name="conversion_path" size={56} />
          <h2>Create your first workflow</h2>
          <p className="muted">
            Connect what happens (a schedule, a changed file, a new commit, a calendar event) to what your echoes should do, and where
            the result goes.
          </p>
          <button className="btn btn-primary btn-large" onClick={newWorkflow}>
            <Icon name="add" size={20} /> Add new
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------- editor
export function WorkflowPage({ workflowId, runId, runSummary }: { workflowId: string; runId?: string; runSummary?: WfRunSummary }) {
  const [wf, setWf] = useState<Workflow | null>(null);
  const [missing, setMissing] = useState(false);
  useSources();
  useEffect(() => {
    workflowApi
      .get(workflowId)
      .then(setWf)
      .catch(() => setMissing(true));
    workflowApi
      .runs(workflowId)
      .then((r) => r[0] && !useWorkflows.getState().live[workflowId] && useWorkflows.getState().setRun(r[0]))
      .catch(() => undefined);
  }, [workflowId]);
  if (missing)
    return (
      <div className="page center">
        <div className="hero">
          <Icon name="conversion_path" size={56} />
          <h2>This workflow no longer exists</h2>
          <button className="btn" onClick={() => useApp.getState().navigate({ module: "workflows" })}>All workflows</button>
        </div>
      </div>
    );
  if (!wf) return <div className="page center"><Spinner /></div>;
  return (
    <ReactFlowProvider>
      <Editor key={wf.id} initial={wf} openRun={runId} openSummary={runSummary} />
    </ReactFlowProvider>
  );
}

const toGrid = (p: { x: number; y: number }) => ({ x: Math.round(p.x / GRID) * GRID, y: Math.round(p.y / GRID) * GRID });
const newId = () => Math.random().toString(36).slice(2, 10);

const CanvasCtx = createContext<{ names: Names; steps: Record<string, WfStep>; workflowId?: string }>({ names: null as unknown as Names, steps: {} });

function WfNodeView({ id, data, selected }: NodeProps<FlowNode>) {
  const { names, steps, workflowId } = useContext(CanvasCtx);
  const kind = kindOf(data.wtype);
  const repoCheck = useRepoChecks((s) => (data.wtype === "trigger.repo" ? s.checks[`${workflowId ?? "draft"}:${id}`] : undefined));
  const issueRaw = data.wtype === "trigger.repo" ? repoIssue(repoCheck, data.config as Record<string, unknown>) : null;
  const issueTitle = issueRaw ? repoIssueTitle(issueRaw, sourceOf(data.config as Record<string, unknown>)) : null;
  const issue = issueRaw ? (issueTitle === issueRaw ? issueRaw : `${issueTitle}: ${issueRaw}`) : null;
  const step = steps[id];
  const trigger = isWhen(data.wtype);
  const category = CATEGORIES.find((c) => c.id === kind.group)?.nodeLabel ?? "";
  const text = summary({ id, type: data.wtype, x: 0, y: 0, data: data.config }, names);
  const exits = exitsOf(data.wtype);
  const multi = exits.length > 1;
  return (
    <div className={`wf-node${trigger ? " is-trigger" : ""}${multi ? " has-exits" : ""}${selected ? " selected" : ""}${step ? ` st-${step.status}` : ""}${issue ? " has-issue" : ""}`}
      title={issue ?? undefined}>
      {!trigger && <Handle type="target" position={Position.Left} />}
      <div className="wf-node-icon">
        <Icon name={kind.icon} size={20} />
      </div>
      <div className="wf-node-text">
        <span className="wf-node-kind">
          {category}
          {kind.legacy && <span className="wf-legacy" title="An older kind of node: it still runs, but new workflows use the newer nodes">legacy</span>}
        </span>
        <strong>{nodeTitle({ type: data.wtype, data: data.config })}</strong>
        <span className="wf-node-sub">{text}</span>
      </div>
      {issue && !step && (
        <span className="wf-node-status wf-node-issue" title={issue} role="img" aria-label={issue}>
          <Icon name="error" size={16} />
        </span>
      )}
      {step && (
        <span className="wf-node-status" title={step.error || step.status}>
          <Icon name={step.status === "done" ? "check_circle" : step.status === "error" ? "error" : step.status === "skipped" ? "block" : "progress_activity"} size={16} />
        </span>
      )}
      {exits.map((exit, i) => {
        // Several exits are stacked down the right edge, each with its label; a single exit sits in the middle.
        const top = multi ? `${((i + 1) * 100) / (exits.length + 1)}%` : undefined;
        return (
          <Fragment key={exit}>
            {multi && (
              <span
                className={`wf-exit-label wf-exit-${exit.replace(/[^\w-]/g, "")}${step?.exit ? (step.exit === exit ? " is-taken" : " is-idle") : ""}`}
                style={{ top }}
                aria-hidden
              >
                {exitLabel(exit)}
              </span>
            )}
            <Handle type="source" id={exit} position={Position.Right} className={multi ? `wf-exit-${exit.replace(/[^\w-]/g, "")}` : undefined}
              style={top ? { top } : undefined} title={multi ? `${exitLabel(exit)} exit: drag to connect` : undefined}
              aria-label={multi ? `${exitLabel(exit)} exit` : "Exit"} />
          </Fragment>
        );
      })}
    </div>
  );
}

const NODE_TYPES = { wf: WfNodeView };
/** Zoomed out enough that a long workflow (a dozen nodes or more in a row) fits the canvas. */
const MIN_ZOOM = 0.2;
const FIT_OPEN = { maxZoom: 1, minZoom: MIN_ZOOM, padding: 0.12 };

function Editor({ initial, openRun, openSummary }: { initial: Workflow; openRun?: string; openSummary?: WfRunSummary }) {
  const navigate = useApp((s) => s.navigate);
  const names = useNames();
  const flow = useReactFlow();
  const [name, setName] = useState(initial.name);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [nodes, setNodes] = useState<FlowNode[]>(() => initial.nodes.map(toFlow));
  const [edges, setEdges] = useState<Edge[]>(() => initial.edges.map(toFlowEdge));
  const [selected, setSelected] = useState<string | null>(null);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [panel, setPanel] = useState<"node" | "runs">(openRun ? "runs" : "node");
  const [grid, setGrid] = useState(() => pref("grid"));
  const [snap, setSnap] = useState(() => pref("snap"));
  const snapRef = useRef(snap);
  snapRef.current = snap;
  const [saveState, setSaveState] = useState<"saved" | "dirty" | "saving">("saved");
  const live = useWorkflows((s) => s.live[initial.id]);
  const wrap = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const latest = useRef({ name, enabled, nodes, edges });
  // Repo changed nodes: check their repo (and branch) so a broken one is flagged on the canvas.
  const validateRepo = useRepoChecks((s) => s.validate);
  const repoTargets = nodes.filter((n) => n.data.wtype === "trigger.repo").map((n) => `${n.id}|${validationKey(n.data.config as Record<string, unknown>)}`).join("\n");
  useEffect(() => {
    for (const n of latest.current.nodes) {
      if (n.data.wtype === "trigger.repo") void validateRepo(initial.id, n.id, n.data.config as Record<string, unknown>);
    }
  }, [repoTargets, initial.id, validateRepo]);
  latest.current = { name, enabled, nodes, edges };

  const save = useCallback(async () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    const s = latest.current;
    setSaveState("saving");
    try {
      await workflowApi.update(initial.id, {
        name: s.name.trim() || "Untitled workflow",
        enabled: s.enabled,
        nodes: s.nodes.map(fromFlow),
        edges: s.edges.map(fromFlowEdge),
        viewport: flow.getViewport(),
      });
      setSaveState("saved");
      useWorkflows.getState().load().catch(() => undefined);
    } catch (e) {
      setSaveState("dirty");
      reportError(e);
    }
  }, [initial.id, flow]);
  const dirty = useCallback(() => {
    setSaveState("dirty");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(save, 600);
  }, [save]);
  useEffect(
    () => () => {
      if (timer.current) save();
    },
    [save],
  );

  // On open, the saved viewport is kept only if the whole workflow is on screen with it (it was saved for another
  // window size, or panned to one end); otherwise the workflow is fitted, as a workflow without a viewport is.
  const nodesReady = useNodesInitialized();
  const opened = useRef(false);
  useEffect(() => {
    if (!nodesReady || opened.current) return;
    opened.current = true;
    const box = wrap.current?.getBoundingClientRect();
    const all = flow.getNodes();
    if (!box || !all.length) return;
    if (!initial.viewport || !viewportShowsAll(flow.getViewport(), flow.getNodesBounds(all), box)) void flow.fitView(FIT_OPEN);
  }, [nodesReady, flow, initial.viewport]);

  const steps = useMemo(() => {
    const map: Record<string, WfStep> = {};
    for (const s of live?.steps ?? []) map[s.node_id] = s;
    return map;
  }, [live]);

  const onNodesChange = useCallback(
    (changes: NodeChange<FlowNode>[]) => {
      setNodes((ns) => applyNodeChanges(changes, ns));
      if (changes.some((c) => c.type === "remove" || (c.type === "position" && !c.dragging) || c.type === "add")) dirty();
      for (const c of changes) if (c.type === "remove" && c.id === selected) setSelected(null);
    },
    [dirty, selected],
  );
  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => {
      setEdges((es) => applyEdgeChanges(changes, es));
      if (changes.some((c) => c.type === "remove")) dirty();
    },
    [dirty],
  );
  const onConnect = useCallback(
    (c: Connection) => {
      const target = latest.current.nodes.find((n) => n.id === c.target);
      if (!target || isWhen(target.data.wtype)) return;
      // Every exit can connect to several nodes (fan-out); the same exit into the same node is kept once.
      setEdges((es) => addEdge({ ...newFlowEdge(`e${newId()}`, c.source, c.sourceHandle, c.target), targetHandle: c.targetHandle }, es));
      dirty();
    },
    [dirty],
  );

  /** Adds a node; a step added while a node is selected is connected after it (n8n style). */
  const addNode = (type: WfNodeType, at?: { x: number; y: number }) => {
    const kind = kindOf(type);
    const after = selected ? latest.current.nodes.find((n) => n.id === selected) : null;
    let position = at;
    if (!position && after) position = { x: after.position.x + 290, y: after.position.y };
    if (!position) {
      const r = wrap.current!.getBoundingClientRect();
      position = flow.screenToFlowPosition({ x: r.left + r.width / 2 - 120, y: r.top + r.height / 2 - 40 });
    }
    // Added by click: never on top of an existing node (a drop keeps the spot the user chose).
    if (!at) position = freeSpot(position, latest.current.nodes);
    if (snapRef.current) position = toGrid(position);
    const node: FlowNode = { id: newId(), type: "wf", position, data: { wtype: type, config: structuredClone(kind.defaults) }, selected: true };
    setNodes((ns) => [...ns.map((n) => ({ ...n, selected: false })), node]);
    // Connected from the first exit of the selected node.
    if (after && !isWhen(type)) setEdges((es) => [...es, newFlowEdge(`e${newId()}`, after.id, exitsOf(after.data.wtype)[0], node.id)]);
    setSelected(node.id);
    setPanel("node");
    dirty();
    // Keep the new node in view.
    window.setTimeout(() => flow.fitView({ padding: 0.12, maxZoom: 1, duration: 250 }), 30);
  };

  const updateConfig = (id: string, patch: Record<string, unknown>) => {
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, config: { ...n.data.config, ...patch } } } : n)));
    dirty();
  };
  /** "Convert to IF" on a legacy filter node: same behaviour, its edges now leave from TRUE. */
  const convertToIf = (id: string) => {
    const next = convertFilter(latest.current.nodes, latest.current.edges, id);
    setNodes(next.nodes);
    // Re-made from the stored shape so they look like any TRUE edge (colour, label).
    setEdges(next.edges.map((e) => (e.source === id ? { ...newFlowEdge(e.id, e.source, e.sourceHandle, e.target), targetHandle: e.targetHandle } : e)));
    dirty();
  };
  const removeNode = (id: string) => {
    setNodes((ns) => ns.filter((n) => n.id !== id));
    setEdges((es) => es.filter((e) => e.source !== id && e.target !== id));
    setSelected(null);
    dirty();
  };

  const run = async (triggerId?: string) => {
    try {
      if (timer.current) await save();
      const r = await workflowApi.run(initial.id, triggerId);
      useWorkflows.getState().setRun(r);
    } catch (e) {
      reportError(e);
    }
  };

  const sel = nodes.find((n) => n.id === selected) ?? null;
  const menu = workflowMenu({ ...initial, name }, () => navigate({ module: "workflows" }));

  return (
    <div className="page wf-page">
      <div className="board-head wf-head">
        <button className="icon-button" title="All workflows" onClick={() => navigate({ module: "workflows" })}>
          <Icon name="arrow_back" size={20} />
        </button>
        <Icon name="conversion_path" size={22} />
        <input className="wf-name" value={name} maxLength={120} onChange={(e) => (setName(e.target.value), dirty())} aria-label="Workflow name" />
        <span className="spacer" />
        {live && (
          <span className={`wf-run-state st-${live.status}`}>
            <Icon name={live.status === "running" ? "progress_activity" : live.status === "done" ? "check_circle" : live.status === "error" ? "error" : "block"} size={16} />
            {RUN_LABEL[live.status]} {live.status !== "running" && ago(live.finished_at ?? live.started_at)}
          </span>
        )}
        <span className={`save-state ${saveState} muted tiny`}>{saveState === "saved" ? "Saved" : saveState === "saving" ? "Saving…" : "Edited"}</span>
        <button className="switch-row" title="Active workflows start by themselves from their WHEN nodes" role="switch" aria-checked={enabled}
          onClick={() => (setEnabled(!enabled), dirty())}>
          <span className={`toggle small${enabled ? " on" : ""}`}><span /></span>
          {enabled ? "Active" : "Off"}
        </button>
        <button className="switch-row" title="Show grid lines on the canvas" role="switch" aria-checked={grid}
          onClick={() => (setGrid(!grid), setPref("grid", !grid))}>
          <span className={`toggle small${grid ? " on" : ""}`}><span /></span>
          Grid
        </button>
        <button className="switch-row" title={`Snap nodes to a ${GRID}px grid while moving them`} role="switch" aria-checked={snap}
          onClick={() => {
            setSnap(!snap);
            setPref("snap", !snap);
            // Turning snap on lines up the nodes already on the canvas.
            if (!snap && latest.current.nodes.some((n) => n.position.x % GRID || n.position.y % GRID)) {
              setNodes((ns) => ns.map((n) => ({ ...n, position: toGrid(n.position) })));
              dirty();
            }
          }}>
          <span className={`toggle small${snap ? " on" : ""}`}><span /></span>
          Snap
        </button>
        <button className={`btn btn-small${panel === "runs" ? " active" : ""}`} onClick={() => setPanel(panel === "runs" ? "node" : "runs")}>
          <Icon name="history" size={16} /> Runs
        </button>
        <button className="btn btn-primary btn-small" onClick={() => run()}>
          <Icon name="play_arrow" size={16} /> Run
        </button>
        <button className="icon-button" title="More" onClick={(e) => useApp.getState().showMenu(e, menu)}>
          <Icon name="more_horiz" size={18} />
        </button>
      </div>
      <div className="wf-body">
        <Palette onAdd={addNode} />
        <div
          className="wf-canvas"
          ref={wrap}
          onDragOver={(e) => e.dataTransfer.types.includes("application/x-brain2-wfnode") && (e.preventDefault(), (e.dataTransfer.dropEffect = "copy"))}
          onDrop={(e) => {
            const type = e.dataTransfer.getData("application/x-brain2-wfnode") as WfNodeType;
            if (!type) return;
            e.preventDefault();
            addNode(type, flow.screenToFlowPosition({ x: e.clientX - 110, y: e.clientY - 30 }));
          }}
        >
          <CanvasCtx.Provider value={{ names, steps, workflowId: initial.id }}>
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={NODE_TYPES}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onConnect={onConnect}
              onSelectionChange={({ nodes: s }) => {
                const id = s.length === 1 ? s[0].id : null;
                if (id === selectedRef.current) return;
                setSelected(id);
                if (id) setPanel("node");
              }}
              onMoveEnd={(_, vp) => vp && dirty()}
              defaultViewport={initial.viewport ?? { x: 40, y: 40, zoom: 1 }}
              minZoom={MIN_ZOOM}
              deleteKeyCode={["Backspace", "Delete"]}
              colorMode={document.documentElement.dataset.theme === "light" ? "light" : "dark"}
              defaultEdgeOptions={{ type: "smoothstep", animated: live?.status === "running" }}
              proOptions={{ hideAttribution: true }}
              snapToGrid={snap}
              snapGrid={[GRID, GRID]}
            >
              {grid ? (
                <>
                  <Background id="minor" variant={BackgroundVariant.Lines} gap={GRID} lineWidth={0.5} className="wf-grid-minor" />
                  <Background id="major" variant={BackgroundVariant.Lines} gap={GRID * 5} lineWidth={1} className="wf-grid-major" />
                </>
              ) : (
                <Background gap={GRID} size={1.2} />
              )}
              <Controls showInteractive={false} />
              {nodes.length > 6 && <MiniMap pannable zoomable className="wf-minimap" style={{ width: 160, height: 100 }} />}
            </ReactFlow>
          </CanvasCtx.Provider>
          {nodes.length <= 1 && (
            <div className="wf-tip muted small">
              <Icon name="lightbulb" size={16} /> Select the WHEN node, then pick a node on the left: it's added and connected after it. Drag
              from a node's right dot to another node to connect them.
            </div>
          )}
        </div>
        <aside className="wf-side">
          {panel === "runs" ? (
            <RunsPanel workflowId={initial.id} nodes={nodes} openRun={openRun} openSummary={openSummary} />
          ) : sel ? (
            <Inspector key={sel.id} node={sel} step={steps[sel.id]} onChange={(p) => updateConfig(sel.id, p)} onRemove={() => removeNode(sel.id)}
              onRun={isWhen(sel.data.wtype) ? () => run(sel.id) : undefined} workflowId={initial.id} enabled={enabled}
              nodes={nodes} edges={edges} onConvert={() => convertToIf(sel.id)} />
          ) : (
            <div className="wf-side-empty muted small">
              <Icon name="ads_click" size={28} />
              Select a node to set it up.
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

function Palette({ onAdd }: { onAdd: (t: WfNodeType) => void }) {
  const item = ({ kind: k, soon }: PaletteItem) =>
    k ? (
      <button key={k.type} className="wf-pal-item" draggable title={k.hint} data-type={k.type}
        onDragStart={(e) => (e.dataTransfer.setData("application/x-brain2-wfnode", k.type), (e.dataTransfer.effectAllowed = "copy"))}
        onClick={() => onAdd(k.type)}>
        <Icon name={k.icon} size={18} />
        <span>
          <strong>{k.label}</strong>
          <span className="muted tiny">{k.hint}</span>
        </span>
      </button>
    ) : (
      <button key={soon.key} className="wf-pal-item" disabled title={`${soon.label}: coming soon`} data-type={soon.key}>
        <Icon name={soon.icon} size={18} />
        <span>
          <strong>{soon.label}</strong>
          <span className="muted tiny">{soon.hint}</span>
        </span>
      </button>
    );
  return (
    <aside className="wf-palette">
      {paletteSections().map((sec) => (
        <div key={sec.id} className="wf-pal-section" data-category={sec.id}>
          <span className="wf-pal-title">{sec.label}</span>
          {sec.items.length ? sec.items.map(item) : <span className="muted tiny wf-pal-empty">Coming soon</span>}
        </div>
      ))}
    </aside>
  );
}

// ---------------------------------------------------------------------------- inspector
function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="wf-field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="muted tiny">{hint}</span>}
    </label>
  );
}

function Inspector({ node, step, onChange, onRemove, onRun, workflowId, enabled, nodes, edges, onConvert }: {
  node: FlowNode;
  nodes: FlowNode[];
  edges: Edge[];
  onConvert: () => void;
  step?: WfStep;
  workflowId?: string;
  enabled?: boolean;
  onChange: (patch: Record<string, unknown>) => void;
  onRemove: () => void;
  onRun?: () => void;
}) {
  const kind = kindOf(node.data.wtype);
  const d = node.data.config as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const vaults = useApp((s) => s.vaults);
  const set = (k: string) => (e: { target: { value: string } }) => onChange({ [k]: e.target.value });
  const vaultSelect = (k: string) => (
    <select className="select" value={d[k] ?? ""} onChange={set(k)}>
      <option value="">Choose a vault…</option>
      {vaults.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
    </select>
  );
  return (
    <div className="wf-inspector">
      <div className="wf-insp-head">
        <Icon name={kind.icon} size={20} />
        <strong>{kind.label}</strong>
        {kind.legacy && <span className="wf-legacy" title="An older kind of node: it still runs, but new workflows use the newer nodes">legacy</span>}
        <span className="spacer" />
        {onRun && node.data.wtype !== "trigger.manual" && (
          <button className="btn btn-small" onClick={onRun} title="Start a run from this node">
            <Icon name="play_arrow" size={16} /> Run
          </button>
        )}
        <button className="icon-button danger" title="Delete this node" onClick={onRemove}>
          <Icon name="delete" size={18} />
        </button>
      </div>
      <p className="muted tiny wf-insp-hint">{kind.hint}</p>
      <Field label="Node name" hint="Shown on the canvas and in the runs">
        <input className="input" value={d.title ?? ""} placeholder={kind.label} maxLength={120} onChange={set("title")} aria-label="Node name" />
      </Field>

      {node.data.wtype === "trigger.manual" && (
        <>
          <p className="muted small">Starts the workflow when you press Run now, Run in the toolbar or the play button on the workflow list.</p>
          {onRun && (
            <button className="btn btn-primary btn-small wf-run-now" onClick={onRun} title="Start a run from this node">
              <Icon name="play_arrow" size={16} /> Run now
            </button>
          )}
        </>
      )}
      {node.data.wtype === "trigger.schedule" && <ScheduleEditor nodeId={node.id} workflowId={workflowId} data={d} onChange={onChange} />}
      {node.data.wtype === "trigger.always" && <AlwaysEditor nodeId={node.id} workflowId={workflowId} enabled={enabled} data={d} onChange={onChange} />}
      {node.data.wtype === "trigger.file" && <FileWatchEditor nodeId={node.id} workflowId={workflowId} enabled={enabled} data={d} onChange={onChange} />}
      {node.data.wtype === "trigger.vault" && (
        <>
          <Field label="Vault">{vaultSelect("vault_id")}</Field>
          <Field label="Folder" hint="Empty = the whole vault">
            <input className="input" value={d.folder ?? ""} placeholder="e.g. Inbox" onChange={set("folder")} />
          </Field>
          <Field label="Files" hint="A name pattern, e.g. *.md or Daily*">
            <input className="input" value={d.pattern ?? "*.md"} onChange={set("pattern")} />
          </Field>
        </>
      )}
      {node.data.wtype === "trigger.repo" && <RepoWatchEditor nodeId={node.id} workflowId={workflowId} enabled={enabled} data={d} onChange={onChange} />}
      {node.data.wtype === "trigger.calendar" && <CalendarEventEditor key={node.id} nodeId={node.id} data={d} onChange={onChange} />}
      {node.data.wtype === "do.beep" && <BeepEditor key={node.id} nodeId={node.id} data={d} onChange={onChange} />}
      {node.data.wtype === "do.open_file" && <OpenFileEditor key={node.id} nodeId={node.id} data={d} onChange={onChange} />}
      {node.data.wtype === "agent" && <AskEchoEditor nodeId={node.id} data={d} onChange={onChange} nodes={nodes} edges={edges} step={step} />}
      {node.data.wtype === "vault.write" && <WriteDocEditor nodeId={node.id} data={d} onChange={onChange} nodes={nodes} edges={edges} step={step} />}
      {node.data.wtype === "doc.update" && <UpdateDocEditor nodeId={node.id} data={d} onChange={onChange} nodes={nodes} edges={edges} step={step} />}
      {(node.data.wtype === "terminal.run" || node.data.wtype === "repo.command") && (
        <RunTerminalEditor key={node.id} nodeId={node.id} type={node.data.wtype} data={d} onChange={onChange} nodes={nodes} edges={edges} step={step} />
      )}
      {node.data.wtype === "op.aggregate" && <AggregateEditor nodeId={node.id} workflowId={workflowId} data={d} onChange={onChange} nodes={nodes} edges={edges} />}
      {node.data.wtype === "op.set_var" && <SetVarEditor nodeId={node.id} workflowId={workflowId} data={d} onChange={onChange} nodes={nodes} edges={edges} />}
      {node.data.wtype === "op.case" && <CaseEditor nodeId={node.id} workflowId={workflowId} data={d} onChange={onChange} nodes={nodes} edges={edges} />}
      {node.data.wtype === "op.if" && <ConditionEditor nodeId={node.id} workflowId={workflowId} data={d} onChange={onChange} nodes={nodes} edges={edges} />}
      {node.data.wtype === "filter" && (
        <>
          <div className="wf-convert">
            <span className="muted tiny">“Only if…” is an older node. An IF does the same and more: TRUE and FALSE exits, any condition.</span>
            <button className="btn btn-small" onClick={onConvert} title="Replace this node with an IF that behaves the same; its connections leave from TRUE">
              <Icon name="call_split" size={16} /> Convert to IF
            </button>
          </div>
          <Field label="Continue if the input contains" hint="Empty = continue when the input isn't empty">
            <input className="input" value={d.contains ?? ""} onChange={set("contains")} />
          </Field>
          <label className="check">
            <input type="checkbox" checked={!!d.negate} onChange={(e) => onChange({ negate: e.target.checked })} /> Invert (continue when it does NOT contain it)
          </label>
        </>
      )}

      {step && (
        <div className="wf-last">
          <span className="field-label">
            Last run · {step.status}
            {step.exit && exitLabel(step.exit) && (
              <>
                {" · left by "}
                <span className={`wf-exit-label wf-exit-inline wf-exit-${step.exit.replace(/[^\w-]/g, "")}`}>{exitLabel(step.exit)}</span>
              </>
            )}
            {step.case ? ` · case “${step.case}”` : null}
            {node.data.wtype === "op.set_var" && setVarStepLabel(step as unknown as Record<string, unknown>) ? ` · ${setVarStepLabel(step as unknown as Record<string, unknown>)}` : null}
            {node.data.wtype === "vault.write" && writeDocStepLabel(step as unknown as Record<string, unknown>) ? ` · ${writeDocStepLabel(step as unknown as Record<string, unknown>)}` : null}
            {node.data.wtype === "agent" && askEchoStepLabel(step as unknown as Record<string, unknown>) ? ` · ${askEchoStepLabel(step as unknown as Record<string, unknown>)}` : null}
            {(node.data.wtype === "terminal.run" || node.data.wtype === "repo.command") && runTermStepLabel(step as unknown as Record<string, unknown>) ? ` · ${runTermStepLabel(step as unknown as Record<string, unknown>)}` : null}
            {node.data.wtype === "doc.update" && updateDocStepLabel(step as unknown as Record<string, unknown>) ? ` · ${updateDocStepLabel(step as unknown as Record<string, unknown>)}` : null}
          </span>
          {step.error && <pre className="danger-text small">{step.error}</pre>}
          {step.output && <pre className="wf-pre">{step.output}</pre>}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------- runs
const RUN_ICON: Record<WfRun["status"], string> = { running: "progress_activity", done: "check_circle", error: "error", stopped: "block" };

/** A run opened from the Monitor that is older than the runs the workflow keeps: its summary from the history,
 * and why its steps can't be shown. */
function OldRun({ summary }: { summary?: WfRunSummary }) {
  const took = summary?.finished_at ? (new Date(summary.finished_at).getTime() - new Date(summary.started_at).getTime()) / 1000 : null;
  return (
    <div className="wf-old-run">
      <span className="field-label">Run from the Monitor</span>
      {summary && (
        <div className={`wf-run st-${summary.status} focused`} data-run-id={summary.id}>
          <div className="wf-run-head static">
            <Icon name={RUN_ICON[summary.status]} size={16} />
            <span>
              <strong>{summary.trigger_node_name || summary.trigger}</strong>
              <span className="muted tiny">
                {RUN_LABEL[summary.status]} ·{" "}
                {new Date(summary.started_at).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                {took !== null && ` · took ${tookLabel(took)}`}
                {` · ${summary.steps} ${summary.steps === 1 ? "step" : "steps"}`}
              </span>
            </span>
          </div>
          {summary.error && <pre className="danger-text small wf-old-run-error">{summary.error}</pre>}
        </div>
      )}
      <p className="muted small wf-old-run-note">
        <Icon name="history" size={14} />
        <span>
          {summary ? "Its steps and outputs are no longer kept" : "This run is no longer kept"}: a workflow keeps its latest 50 runs. The Monitor keeps a
          one-line summary of every run.
        </span>
      </p>
    </div>
  );
}

function RunsPanel({ workflowId, nodes, openRun, openSummary }: { workflowId: string; nodes: FlowNode[]; openRun?: string; openSummary?: WfRunSummary }) {
  const live = useWorkflows((s) => s.live[workflowId]);
  const [runs, setRuns] = useState<WfRun[] | null>(null);
  // Opened from the Monitor: that run starts expanded and scrolled into view.
  const [open, setOpen] = useState<string | null>(openRun ?? null);
  const scrolled = useRef(false);
  useEffect(() => {
    if (!openRun || !runs || scrolled.current) return;
    scrolled.current = true;
    document.querySelector(`[data-run-id="${CSS.escape(openRun)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [openRun, runs]);
  useEffect(() => {
    workflowApi.runs(workflowId).then(setRuns).catch(reportError);
  }, [workflowId, live?.status, live?.steps.length]);
  const label = (id: string) => {
    const n = nodes.find((x) => x.id === id);
    return n ? nodeTitle({ type: n.data.wtype, data: n.data.config }) : "Removed node";
  };
  if (!runs) return <Spinner />;
  // A run from the Monitor's history that the workflow no longer keeps (it keeps its latest runs only).
  const gone = openRun && !runs.some((r) => r.id === openRun) ? openRun : null;
  const old = gone ? <OldRun summary={openSummary?.id === gone ? openSummary : undefined} /> : null;
  if (!runs.length && !old) return <div className="wf-side-empty muted small"><Icon name="history" size={28} />No runs yet. Press Run to try the workflow.</div>;
  return (
    <div className="wf-runs">
      {old}
      <span className="field-label">Runs</span>
      {!runs.length && <span className="muted small">No runs kept for this workflow.</span>}
      {runs.map((r) => (
        <div key={r.id} className={`wf-run st-${r.status}${openRun === r.id ? " focused" : ""}`} data-run-id={r.id}>
          <button className="wf-run-head" onClick={() => setOpen(open === r.id ? null : r.id)}>
            <Icon name={r.status === "running" ? "progress_activity" : r.status === "done" ? "check_circle" : r.status === "error" ? "error" : "block"} size={16} />
            <span>
              <strong>{r.trigger}</strong>
              <span className="muted tiny">{RUN_LABEL[r.status]} · {ago(r.started_at)}</span>
            </span>
            <Icon name={open === r.id ? "expand_less" : "expand_more"} size={18} />
          </button>
          {open === r.id && <RunSteps run={r} label={label} />}
        </div>
      ))}
    </div>
  );
}
