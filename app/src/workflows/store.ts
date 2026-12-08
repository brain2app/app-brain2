import { create } from "zustand";
import { clockApi, workflowApi } from "../lib/api";
import type { Clock, WfRun, Workflow } from "../lib/workflowTypes";
import { loadError } from "../echoes/store";

interface WorkflowsState {
  workflows: Workflow[];
  loaded: boolean;
  /** Why the list could not be loaded (shown instead of a spinner). */
  error: string | null;
  /** Latest run of each workflow (live, from ``workflow.run`` events). */
  live: Record<string, WfRun>;
  load(): Promise<void>;
  setRun(run: WfRun): void;
}

export const useWorkflows = create<WorkflowsState>((set, get) => ({
  workflows: [],
  loaded: false,
  error: null,
  live: {},
  async load() {
    let workflows;
    try {
      workflows = await workflowApi.list();
    } catch (e) {
      set({ loaded: true, error: loadError(e) });
      throw e;
    }
    const live = { ...get().live };
    for (const wf of workflows) if (wf.last_run && !live[wf.id]) live[wf.id] = wf.last_run;
    set({ workflows, loaded: true, live, error: null });
  },
  setRun(run) {
    const cur = get().live[run.workflow_id];
    // The run API answers with the run as it started; its live events may already have finished it.
    if (cur && cur.id === run.id && cur.status !== "running" && run.status === "running") return;
    set({
      live: { ...get().live, [run.workflow_id]: run },
      workflows: get().workflows.map((w) => (w.id === run.workflow_id ? { ...w, last_run: run } : w)),
    });
  },
}));

interface ClocksState {
  /** The OS clock first, then the user's clocks (for the On Schedule clock picker and the canvas summaries). */
  clocks: Clock[];
  loaded: boolean;
  load(): Promise<void>;
}

export const useClocks = create<ClocksState>((set) => ({
  clocks: [],
  loaded: false,
  async load() {
    const clocks = await clockApi.list();
    set({ clocks, loaded: true });
  },
}));
