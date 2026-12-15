import { contextFolder, useTerminals } from "./terminal/store";
import { getSession } from "./terminal/sessions";
// User-level vault actions shared by the explorer, menus, command palette and editor.
import { api } from "./lib/api";
import { bridge } from "./lib/bridge";
import { basename, dirname, splitExt } from "./lib/links";
import { pickIcon } from "./components/IconPicker";
import { emptyDrawingMarkdown } from "./excalidraw/format";
import { emptyBoardMarkdown } from "./kanban/format";
import { flushSaves } from "./lib/editorRegistry";
import { type MenuItem, confirmDialog, lastMenuPos, promptDialog, reportError, useApp, useWorkspace } from "./store";

const ws = () => useWorkspace.getState();
const app = () => useApp.getState();

function vaultId(): string {
  const id = ws().vaultId;
  if (!id) throw new Error("No vault open");
  return id;
}

export async function createNote(folder = ws().currentFolder(), opts: { name?: string; content?: string } = {}) {
  try {
    const f = await api.createFile(vaultId(), { folder, name: opts.name, ext: "md", content: opts.content ?? "" });
    await ws().refresh();
    ws().openFile(f.path, { mode: app().settings.defaultViewMode === "reading" ? "live" : undefined });
    return f.path;
  } catch (e) {
    reportError(e);
    return null;
  }
}

export async function createFolder(parent = ws().currentFolder()) {
  const name = await promptDialog("New folder", { label: "Folder name", value: "Untitled", okLabel: "Create" });
  if (!name) return;
  try {
    const f = await api.createFolder(vaultId(), parent, name);
    if (parent) ws().toggleFolder(parent, true);
    ws().set({ selected: f.path });
    await ws().refresh();
  } catch (e) {
    reportError(e);
  }
}

export async function renamePath(path: string, isFolder: boolean) {
  const name = basename(path);
  const [stem, ext] = splitExt(name);
  const isNote = !isFolder && (ext === "md" || ext === "markdown");
  const value = await promptDialog(isFolder ? "Rename folder" : "Rename file", {
    label: "New name",
    value: isNote ? stem : name,
    okLabel: "Rename",
  });
  if (!value || value === (isNote ? stem : name)) return;
  const newName = isNote && !value.toLowerCase().endsWith(`.${ext}`) ? `${value}.${ext}` : value;
  const parent = dirname(path);
  await movePath(path, parent ? `${parent}/${newName}` : newName);
}

export async function movePath(src: string, dst: string) {
  if (src === dst) return;
  try {
    await flushSaves();
    const res = await api.move(vaultId(), src, dst, app().settings.updateLinksOnMove);
    await ws().refresh({ rename: [src, res.path] });
    if (res.updated_links_in?.length) {
      app().toast(`Updated links in ${res.updated_links_in.length} note${res.updated_links_in.length > 1 ? "s" : ""}`);
    }
  } catch (e) {
    reportError(e);
  }
}

/** Drops paths that sit inside another path of the list (moving/deleting the folder covers them). */
export function topLevel(paths: string[]): string[] {
  const set = [...new Set(paths)];
  return set.filter((p) => !set.some((q) => q !== p && p.startsWith(q + "/")));
}

/** Moves several files/folders into ``folder`` ("" = vault root), keeping open tabs on them. */
export async function movePaths(paths: string[], folder: string) {
  const todo = topLevel(paths).filter((p) => dirname(p) !== folder && p !== folder && !folder.startsWith(p + "/"));
  if (!todo.length) return;
  await flushSaves();
  const renames: [string, string][] = [];
  const failed: string[] = [];
  let linksUpdated = 0;
  for (const src of todo) {
    try {
      const res = await api.move(vaultId(), src, folder ? `${folder}/${basename(src)}` : basename(src), app().settings.updateLinksOnMove);
      renames.push([src, res.path]);
      linksUpdated += res.updated_links_in?.length ?? 0;
    } catch (e) {
      failed.push(`${basename(src)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  await ws().refresh({ renames });
  ws().set({ picked: ws().picked.map((p) => renames.find(([a]) => a === p)?.[1] ?? p) });
  if (failed.length) app().toast(`Couldn't move ${failed.length} item${failed.length > 1 ? "s" : ""}:\n${failed.join("\n")}`, "error");
  else if (renames.length > 1 || linksUpdated)
    app().toast(`Moved ${renames.length} item${renames.length > 1 ? "s" : ""}${linksUpdated ? ` · updated links in ${linksUpdated} note${linksUpdated > 1 ? "s" : ""}` : ""}`);
}

/** Deletes several files/folders (to the vault trash) after one confirmation. */
export async function deletePaths(paths: string[]) {
  const todo = topLevel(paths);
  if (!todo.length) return;
  if (todo.length === 1) return deletePath(todo[0], !ws().files.some((f) => f.path === todo[0]));
  if (app().settings.confirmDelete) {
    const ok = await confirmDialog("Delete items", `Move these ${todo.length} items (and everything inside the folders) to the vault trash (.brain2/trash)?`, {
      okLabel: `Delete ${todo.length} items`,
      danger: true,
    });
    if (!ok) return;
  }
  await flushSaves();
  for (const p of todo) {
    try {
      await api.remove(vaultId(), p);
      ws().dropPaths(p);
    } catch (e) {
      reportError(e);
    }
  }
  ws().set({ picked: [] });
  await ws().refresh();
}

export async function deletePath(path: string, isFolder: boolean) {
  if (app().settings.confirmDelete) {
    const ok = await confirmDialog(
      isFolder ? "Delete folder" : "Delete file",
      `Move "${basename(path)}"${isFolder ? " and everything inside it" : ""} to the vault trash (.brain2/trash)?`,
      { okLabel: "Delete", danger: true },
    );
    if (!ok) return;
  }
  try {
    await flushSaves();
    await api.remove(vaultId(), path);
    ws().dropPaths(path);
    await ws().refresh();
  } catch (e) {
    reportError(e);
  }
}

export async function openDailyNote() {
  const d = new Date();
  const name = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const folder = app().settings.dailyNotesFolder.replace(/^\/+|\/+$/g, "");
  const path = folder ? `${folder}/${name}.md` : `${name}.md`;
  if (ws().files.some((f) => f.path === path)) return ws().openFile(path);
  try {
    await api.writeFile(vaultId(), path, `# ${d.toDateString()}\n\n`, true);
    await ws().refresh();
    ws().openFile(path, { mode: "live" });
  } catch (e) {
    reportError(e);
  }
}

/** Open a [[link]] target; creates the note if it does not exist (Obsidian behaviour). */
export async function openLink(link: string, fromPath: string | null, newTab = false) {
  const hash = link.indexOf("#");
  const target = (hash >= 0 ? link.slice(0, hash) : link).trim();
  const heading = hash >= 0 ? link.slice(hash + 1).trim() : undefined;
  if (!target) {
    if (fromPath && heading) ws().openFile(fromPath, { heading });
    return;
  }
  const resolved = ws().resolver.resolve(target, fromPath);
  if (resolved) return ws().openFile(resolved, { newTab, heading });
  const clean = target.replace(/^\/+/, "");
  const [, ext] = splitExt(basename(clean));
  const path = ext ? clean : `${clean}.md`;
  try {
    await api.writeFile(vaultId(), path, "", true);
    await ws().refresh();
    ws().openFile(path, { newTab, mode: "live" });
  } catch (e) {
    reportError(e);
  }
}

function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",", 2)[1] ?? "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

/** Saves dropped/pasted files to the attachment folder, returns their vault paths. */
export async function saveAttachments(files: File[], folderOverride?: string): Promise<string[]> {
  const folder = folderOverride ?? app().settings.attachmentFolder.replace(/^\/+|\/+$/g, "");
  const out: string[] = [];
  for (const file of files) {
    try {
      const ext = file.type.split("/")[1]?.replace("jpeg", "jpg").replace("svg+xml", "svg") || "bin";
      const name = file.name && file.name !== "image.png" ? file.name : `Pasted image ${Date.now()}.${ext}`;
      const res = await api.attachment(vaultId(), folder, name, await fileToBase64(file));
      out.push(res.path);
    } catch (e) {
      reportError(e);
    }
  }
  if (out.length) await ws().refresh();
  return out;
}

export function absolutePath(rel: string): string | null {
  const vault = app().vaults.find((v) => v.id === ws().vaultId);
  if (!vault) return null;
  const sep = vault.path.includes("\\") ? "\\" : "/";
  return rel ? `${vault.path}${sep}${rel.split("/").join(sep)}` : vault.path;
}

export function revealInOS(rel: string) {
  const p = absolutePath(rel);
  if (p) bridge.reveal(p);
}

/** Open (or reuse) a terminal positioned in a vault folder; for a file, its folder. */
export function openTerminalAt(rel: string, isFolder: boolean) {
  const folderRel = isFolder ? rel : rel.split("/").slice(0, -1).join("/");
  const p = absolutePath(folderRel);
  if (p) useTerminals.getState().openAt(p).catch(reportError);
}

export async function changeIcon(path: string) {
  const icon = await pickIcon(lastMenuPos, ws().icons[path] ?? "");
  if (icon === null) return;
  try {
    const icons = await api.setIcon(vaultId(), path, icon);
    ws().set({ icons });
  } catch (e) {
    reportError(e);
  }
}

function stamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`;
}

/** New Excalidraw drawing, saved in the Obsidian Excalidraw plugin's `.excalidraw.md` format. */
export async function createDrawing(folder = ws().currentFolder()) {
  try {
    const f = await api.createFile(vaultId(), { folder, name: `Drawing ${stamp()}.excalidraw.md`, content: emptyDrawingMarkdown() });
    await ws().refresh();
    ws().openFile(f.path);
  } catch (e) {
    reportError(e);
  }
}

/** New kanban board in the Obsidian Kanban plugin's markdown format. */
export async function createBoard(folder = ws().currentFolder()) {
  const name = await promptDialog("New kanban board", { label: "Board name", value: "Board", okLabel: "Create" });
  if (!name) return;
  try {
    const f = await api.createFile(vaultId(), { folder, name: `${name}.md`, content: emptyBoardMarkdown() });
    await ws().refresh();
    ws().openFile(f.path);
  } catch (e) {
    reportError(e);
  }
}

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    app().toast("Copied to clipboard");
  } catch (e) {
    reportError(e);
  }
}

// ---------------------------------------------------------------- send a note to the terminal
/** The terminal that "Send to terminal" writes to: the active one, if it is still running. */
function targetTerminal() {
  const t = useTerminals.getState();
  return t.terminals.find((x) => x.id === t.activeId && x.alive) ?? null;
}

/** Paste a whole note into the active terminal (as a bracketed paste: shells and agent CLIs
 *  receive it as one block, nothing runs until you press Enter). */
export async function sendFileToTerminal(path: string) {
  try {
    await flushSaves();
    const file = await api.readFile(vaultId(), path);
    if (file.content === undefined) throw new Error("Only text files can be sent to the terminal");
    const term = await terminalForSending();
    if (!term) return;
    pasteInto(term, file.content);
    app().toast(`Sent "${displayNameOf(path)}" to ${term.title}`);
  } catch (e) {
    reportError(e);
  }
}

/** Paste a piece of text (e.g. the selected section of a note) into the active terminal. */
export async function sendTextToTerminal(text: string) {
  if (!text) return;
  try {
    const term = await terminalForSending();
    if (!term) return;
    pasteInto(term, text);
    app().toast(`Sent the selection to ${term.title}`);
  } catch (e) {
    reportError(e);
  }
}

/** The active terminal; when none is running, opens one (in the note's folder) and waits until its
 *  shell is ready, so the text is pasted as one block and nothing runs before you press Enter. */
async function terminalForSending() {
  const now = targetTerminal();
  if (now) return now;
  const t = useTerminals.getState();
  if (t.open) await t.create({ cwd: contextFolder() });
  else t.setOpen(true);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    const term = targetTerminal();
    if (term && getSession(term.id).readyForPaste) return term;
  }
  throw new Error("The terminal didn't get ready in time. Try again once its prompt shows.");
}

function pasteInto(term: { id: string }, text: string) {
  const session = getSession(term.id);
  session.term.paste(text.replace(/\r\n?/g, "\n"));
  useTerminals.getState().activate(term.id);
  setTimeout(() => session.term.focus(), 50);
}

function displayNameOf(path: string) {
  return splitExt(basename(path))[0];
}

/** Menu entry (opens a terminal when none is running). */
export function sendToTerminalItem(path: string, label = "Send to terminal"): MenuItem {
  return { label, icon: "send", action: () => sendFileToTerminal(path) };
}

/** Menu entry that sends the given text (opens a terminal when none is running). */
export function sendSelectionToTerminalItem(text: string): MenuItem {
  return { label: "Send this section to the terminal", icon: "send", disabled: !text, action: () => sendTextToTerminal(text) };
}
