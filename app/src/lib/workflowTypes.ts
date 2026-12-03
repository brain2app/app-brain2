export type TriggerType = "trigger.manual" | "trigger.schedule" | "trigger.vault" | "trigger.repo" | "trigger.calendar";
export type StepType = "agent" | "vault.write" | "repo.command" | "filter";
export type WfNodeType = TriggerType | StepType;

export interface WfNode {
  id: string;
  type: WfNodeType;
  x: number;
  y: number;
  data: Record<string, unknown>;
}

export interface WfEdge {
  id: string;
  source: string;
  target: string;
}

export interface WfStep {
  node_id: string;
  type: WfNodeType;
  status: "running" | "done" | "error" | "skipped";
  input: string;
  output: string;
  error?: string;
  started_at: string;
  finished_at: string | null;
}

export interface WfRun {
  id: string;
  workflow_id: string;
  trigger: string;
  started_at: string;
  finished_at: string | null;
  status: "running" | "done" | "error" | "stopped";
  steps: WfStep[];
}

export interface Workflow {
  id: string;
  name: string;
  enabled: boolean;
  nodes: WfNode[];
  edges: WfEdge[];
  viewport?: { x: number; y: number; zoom: number };
  sort_order: number;
  created_at: string;
  updated_at: string;
  last_run?: WfRun | null;
}
