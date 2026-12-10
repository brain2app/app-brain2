export type EchoKind = "api" | "terminal";
export type EchoCli = "claude" | "codex" | "opencode";
export type EchoText = "purpose" | "personality" | "guidelines";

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
  /** Boxes linked to a file (read at every run instead of the typed text). */
  files?: Partial<Record<EchoText, string>>;
  /** The linked files' current text, and read errors. */
  file_text?: Partial<Record<EchoText, string>>;
  file_error?: Partial<Record<EchoText, string>>;
  /** Folder terminal agents run in; null = the user's home folder. */
  cwd?: string | null;
  has_key: boolean;
  /** An API agent synced from another computer that used a key there: set one here (keys are never synced). */
  key_missing?: boolean;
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
