export type EchoKind = "api" | "terminal";
export type EchoCli = "claude" | "codex" | "opencode";

export interface EchoInfo {
  id: string;
  name: string;
  kind: EchoKind;
  model: string;
  /** Thinking / reasoning level; null = the tool's default. */
  effort?: string | null;
  base_url?: string;
  cli?: EchoCli;
  icon?: string | null;
  purpose: string;
  personality: string;
  guidelines: string;
  has_key: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

/** A model family and the versions it can be pinned to (``Latest`` follows the newest). */
export interface ModelFamily {
  family: string;
  versions: { id: string; label: string }[];
}

export interface EchoModelOptions {
  models: string[];
  families: ModelFamily[] | null;
  efforts: string[];
}

export interface EchoCliInfo {
  id: EchoCli;
  name: string;
  installed: boolean;
  models: string[];
  families: ModelFamily[];
  efforts: string[];
  install: string;
}

export interface EchoRunResult {
  kind: EchoKind;
  output?: string;
  terminal_id?: string;
  job_id?: string;
  code?: number;
}
