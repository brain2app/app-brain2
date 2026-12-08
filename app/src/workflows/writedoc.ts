// Write a doc (stored type vault.write): writes a note from a folder, a file name and a content template.
// The rules live in backend/brain2/workflows/writedoc.py; this file reads and edits the node data.
//
// Node data: { vault_id, folder, name, content, if_exists: "overwrite" | "new_copy" | "fail" }.
// Nodes from before wave 4 store { vault_id, path, mode: "append" | "overwrite", content }: they keep running as
// before; the inspector shows them as folder + name and saves the new shape when the user edits them ("append"
// stays available for them as an older option).
// Two optional flags keep an edited older node doing what it did: older_append (it started as an append node, so the
// inspector keeps offering Append whatever is picked now) and keep_ext (its name has an extension the new rule would
// not keep, "data.csv": a name with a dot is written as is).
import type { TreeFolder } from "../lib/types";

export type IfExists = "overwrite" | "new_copy" | "fail" | "append";

export type WriteDocData = {
  vault_id: string;
  folder: string;
  name: string;
  content: string;
  if_exists: IfExists;
  /** Started as an older append node: Append stays offered. Only present when true. */
  older_append?: true;
  /** The older naming rule (any extension kept). Only present when true. */
  keep_ext?: true;
};

export const WRITEDOC_DEFAULTS: Omit<WriteDocData, "vault_id"> = {
  folder: "",
  name: "Workflow output {{date}}",
  content: "{{input}}",
  if_exists: "new_copy",
};

const LEGACY_PATH = "Workflow output {{date}}.md";

export const IF_EXISTS_OPTIONS: { id: IfExists; label: string; icon: string; hint: string }[] = [
  { id: "new_copy", label: "New copy", icon: "file_copy", hint: "Writes next to it as “Name 1.md”, “Name 2.md”…; the existing note is never touched." },
  { id: "overwrite", label: "Overwrite", icon: "edit_document", hint: "Replaces the existing note with the new content." },
  { id: "fail", label: "Stop", icon: "block", hint: "The step fails and the run stops; nothing is written." },
];
export const APPEND_OPTION = { id: "append" as const, label: "Append", icon: "playlist_add", hint: "Older behaviour: adds the content below the existing text." };

/** Text extensions a note keeps (mirrors WRITABLE_EXTS in the backend); anything else gets ".md". */
const KNOWN = new Set(["md", "markdown", "txt", "json", "yaml", "yml"]);

const str = (v: unknown, d = "") => (typeof v === "string" ? v : d);

/** A node saved before wave 4 (path + mode). Mirrors is_legacy in the backend. */
export function isLegacy(data: Record<string, unknown>): boolean {
  return !("name" in data) && !("if_exists" in data);
}

/** An older name the new rule would change: it has an extension that is not a text one ("data.csv"). Mirrors
 * needs_keep_ext in the backend. */
export function needsKeepExt(name: string): boolean {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return false;
  const stem = name.slice(0, dot).trim();
  const ext = name.slice(dot + 1).trim();
  return !!stem && !!ext && !KNOWN.has(name.slice(dot + 1).toLowerCase());
}

/** The node data in the new shape, every default filled in; older nodes are converted (not saved until edited).
 * Mirrors from_legacy in the backend. */
export function writeDocOf(data: Record<string, unknown>): WriteDocData {
  if (isLegacy(data)) {
    const path = str(data.path, LEGACY_PATH).replace(/\\/g, "/").trim().replace(/^\/+|\/+$/g, "") || LEGACY_PATH;
    const at = path.lastIndexOf("/");
    const name = at >= 0 ? path.slice(at + 1) : path;
    const append = data.mode !== "overwrite";
    return {
      vault_id: str(data.vault_id),
      folder: at >= 0 ? path.slice(0, at) : "",
      name,
      content: str(data.content) || "{{input}}",
      if_exists: append ? "append" : "overwrite",
      ...(append ? { older_append: true as const } : {}),
      ...(needsKeepExt(name) ? { keep_ext: true as const } : {}),
    };
  }
  const mode = data.if_exists;
  const out: WriteDocData = {
    vault_id: str(data.vault_id),
    folder: str(data.folder),
    name: str(data.name, WRITEDOC_DEFAULTS.name),
    content: str(data.content, WRITEDOC_DEFAULTS.content),
    if_exists: mode === "overwrite" || mode === "fail" || mode === "append" || mode === "new_copy" ? mode : "new_copy",
  };
  if (data.older_append === true || out.if_exists === "append") out.older_append = true;
  if (data.keep_ext === true) out.keep_ext = true;
  return out;
}

/** The "If the note exists" choices for a node: Append too for a node that started as an older append node (the
 * list never depends on the mode picked now, so moving through it can't lose Append). */
export function ifExistsOptions(d: Pick<WriteDocData, "older_append">) {
  return d.older_append ? [...IF_EXISTS_OPTIONS, APPEND_OPTION] : IF_EXISTS_OPTIONS;
}

/** The patch that saves ``next`` in the new shape (dropping the older path / mode keys; the older flags only when
 * set). */
export function writeDocPatch(next: WriteDocData): Record<string, unknown> {
  return {
    ...next, path: undefined, mode: undefined,
    older_append: next.older_append ? true : undefined,
    keep_ext: next.keep_ext ? true : undefined,
  };
}

/** The file name a template gives (templates kept as written): bad characters become "-", ".md" unless a text
 * extension is there (with keepExt, the older rule: a name with a dot is kept as is). Mirrors file_name in the
 * backend, for the preview. */
export function fileNameOf(name: string, keepExt = false): string {
  let n = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "-");
  n = n.replace(/\s+/g, " ").trim().replace(/^\.+/, "").trim().replace(/[. ]+$/, "");
  if (!n) n = "Untitled";
  if (keepExt && n.includes(".")) return n;
  const dot = n.lastIndexOf(".");
  const ext = dot > 0 ? n.slice(dot + 1).toLowerCase() : "";
  if (dot > 0 && KNOWN.has(ext)) return `${n.slice(0, dot)}.${ext}`;
  return `${n}.md`;
}

/** The folder as a vault-relative path ("" = root). */
export function folderOf(folder: string): string {
  return folder.replace(/\\/g, "/").split("/").map((p) => p.trim()).filter((p) => p && p !== ".").join("/");
}

/** Where the note goes, templates kept as written: "Reports/Daily {{date}}.md". */
export function targetPreview(d: Pick<WriteDocData, "folder" | "name" | "keep_ext">): string {
  const f = folderOf(d.folder);
  const n = fileNameOf(d.name || WRITEDOC_DEFAULTS.name, !!d.keep_ext);
  return f ? `${f}/${n}` : n;
}

/** Why the node can't run as set (null when it's fine). */
export function writeDocError(d: WriteDocData): string | null {
  if (!d.vault_id) return "Pick the vault to write to";
  if (d.folder.replace(/\\/g, "/").split("/").some((p) => p.trim() === "..")) return "The folder can't go above the vault (no “..”)";
  return null;
}

/** Every folder of a vault tree, as vault-relative paths ("" first = the vault root). */
export function foldersOf(tree: TreeFolder | null | undefined): string[] {
  const out: string[] = [""];
  const walk = (f: TreeFolder) => {
    for (const c of f.children) {
      if (c.type !== "folder" || c.name.startsWith(".")) continue;
      out.push(c.path);
      walk(c);
    }
  };
  if (tree) walk(tree);
  return out;
}

/** Short description shown on the canvas node. */
export function writeDocSummary(data: Record<string, unknown>, vault: string | undefined): string {
  const d = writeDocOf(data);
  if (!vault) return "Pick a vault";
  const verb = d.if_exists === "append" ? "Append to" : d.if_exists === "overwrite" ? "Write (overwrite)" : d.if_exists === "fail" ? "Write new" : "Write";
  return `${verb} ${vault} / ${targetPreview(d)}`;
}

/** What a finished step did, for the Inspector's "Last run" line. */
export function writeDocStepLabel(step: Record<string, unknown>): string | null {
  const w = step.written;
  if (typeof step.path !== "string" || !step.path) return null;
  const verb = w === "replaced" ? "overwrote" : w === "copy" ? "wrote a new copy" : w === "appended" ? "appended to" : "created";
  return `${verb} ${step.path}`;
}
