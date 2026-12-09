// Repo changed: the last validation of each Repo changed node (POST /api/workflows/validate/repo), shared by the
// inspector and the canvas, which flags a node whose repo, URL or branch can't be read.
import { create } from "zustand";
import { workflowApi } from "../lib/api";
import type { RepoValidation } from "../lib/workflowTypes";
import { type RepoCheck, targetOf, validationKey } from "./repowatch";

interface RepoChecksState {
  /** "<workflow id>:<node id>" -> the last validation of that node. */
  checks: Record<string, RepoCheck>;
  /** Validate a node's repo (skipped when the same data was already checked, unless `force`). */
  validate(workflowId: string, nodeId: string, d: Record<string, unknown>, force?: boolean): Promise<RepoValidation | null>;
  /** Store a result got elsewhere (e.g. registering a picked folder). */
  put(workflowId: string, nodeId: string, d: Record<string, unknown>, result: RepoValidation): void;
}

export const useRepoChecks = create<RepoChecksState>((set, get) => ({
  checks: {},
  async validate(workflowId, nodeId, d, force = false) {
    const id = `${workflowId}:${nodeId}`;
    const key = validationKey(d);
    const cur = get().checks[id];
    if (!key) {
      if (cur) set({ checks: { ...get().checks, [id]: { key: "", pending: false } } });
      return null;
    }
    if (!force && cur && cur.key === key && (cur.pending || cur.result)) return cur.result ?? null;
    set({ checks: { ...get().checks, [id]: { key, pending: true, result: cur?.key === key ? cur.result : undefined } } });
    const t = targetOf(d)!;
    let result: RepoValidation;
    try {
      result = await workflowApi.validateRepo(t[0] === "local"
        ? { source: "local", repo_id: t[1], branch: t[2] }
        : { source: "remote", url: t[1], branch: t[2] });
    } catch (e) {
      result = { ok: false, source: t[0], branches: [], default: "", error: e instanceof Error ? e.message : String(e) };
    }
    if (get().checks[id]?.key === key) set({ checks: { ...get().checks, [id]: { key, pending: false, result } } });
    return result;
  },
  put(workflowId, nodeId, d, result) {
    set({ checks: { ...get().checks, [`${workflowId}:${nodeId}`]: { key: validationKey(d), pending: false, result } } });
  },
}));

