import { useEffect, useRef, useState } from "react";
import { accountsApi, api } from "../lib/api";
import { bridge, isElectron } from "../lib/bridge";
import { reportError, useApp } from "../store";
import { Icon } from "./Icon";
import { IconPicker } from "./IconPicker";
import { Modal } from "./Modal";
import { Spinner } from "./Spinner";

export function CreateVaultDialog() {
  const open = useApp((s) => s.createVaultOpen);
  const setOpen = useApp((s) => s.setCreateVaultOpen);
  const [mode, setMode] = useState<"new" | "existing" | "notion">("new");
  const [notionAccount, setNotionAccount] = useState("");
  const [notionRoot, setNotionRoot] = useState("");
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [icon, setIcon] = useState("");
  const [busy, setBusy] = useState(false);

  if (!open) return null;
  const close = () => {
    setOpen(false);
    setName("");
    setFolder("");
    setIcon("");
    setMode("new");
    setNotionRoot("");
  };

  const pick = async () => {
    const p = await bridge.pickFolder();
    if (p) {
      setFolder(p);
      if (!name) setName(p.split(/[\\/]/).filter(Boolean).pop() ?? "");
    }
  };

  const submit = async () => {
    if (!name.trim() || (mode === "existing" && !folder.trim()) || (mode === "notion" && !notionAccount)) return;
    setBusy(true);
    try {
      if (mode === "notion") {
        // A BRAIN2 folder mirrored from Notion: create it, link it, then run the first sync.
        const vault = await api.createVault({ name: name.trim(), icon: icon || "description" });
        await api.attachNotion(vault.id, notionAccount, notionRoot || null);
        await useApp.getState().loadVaults();
        close();
        useApp.getState().navigate({ module: "vault", vaultId: vault.id });
        const { startVaultSync } = await import("../vaultSync");
        startVaultSync(vault.id);
        return;
      }
      const vault = await api.createVault({
        name: name.trim(),
        path: mode === "existing" ? folder.trim() : undefined,
        icon: icon || undefined,
      });
      await useApp.getState().loadVaults();
      close();
      useApp.getState().navigate({ module: "vault", vaultId: vault.id });
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Create a vault"
      onClose={close}
      className="modal-medium"
      footer={
        <>
          <button className="btn" onClick={close}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !name.trim() || (mode === "notion" && !notionAccount)} onClick={submit}>
            {mode === "new" ? "Create vault" : mode === "notion" ? "Create Notion vault" : "Open as vault"}
          </button>
        </>
      }
    >
      <div className="segmented">
        <button className={mode === "new" ? "active" : ""} onClick={() => setMode("new")}>
          <Icon name="create_new_folder" size={18} /> New vault
        </button>
        <button className={mode === "existing" ? "active" : ""} onClick={() => setMode("existing")}>
          <Icon name="folder_open" size={18} /> Open folder as vault
        </button>
        <button className={mode === "notion" ? "active" : ""} onClick={() => { setMode("notion"); if (!name) setName("Notion"); }}>
          <Icon name="description" size={18} /> Notion as a vault
        </button>
      </div>
      <p className="muted small">
        {mode === "new"
          ? "A new folder is created inside BRAIN2's internal-vaults directory."
          : mode === "notion"
            ? "Your Notion pages become notes and folders, kept in sync. Sign in with Notion (the official connection) and choose what to share."
            : "Any folder on your disk can be a vault — including an existing Obsidian vault. Files stay where they are."}
      </p>
      {mode === "notion" && (
        <NotionSource account={notionAccount} setAccount={setNotionAccount} root={notionRoot} setRoot={setNotionRoot} />
      )}
      {mode === "existing" && (
        <>
          <label className="field-label">Folder</label>
          <div className="row">
            <input
              className="input"
              value={folder}
              placeholder="/path/to/folder"
              onChange={(e) => setFolder(e.target.value)}
            />
            {isElectron && (
              <button className="btn" onClick={pick}>Browse…</button>
            )}
          </div>
        </>
      )}
      {busy && <Spinner label="Creating and indexing the vault… large folders can take a moment." delay={300} />}
      <label className="field-label">Name</label>
      <div className="row">
        <IconPicker value={icon} onChange={setIcon} fallback="inventory_2" />
        <input
          className="input"
          autoFocus
          value={name}
          placeholder="My vault"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && submit()}
        />
      </div>
    </Modal>
  );
}

/** Notion account (with in-place "Connect Notion") and what the vault mirrors. */
function NotionSource({ account, setAccount, root, setRoot }: {
  account: string;
  setAccount: (id: string) => void;
  root: string;
  setRoot: (url: string) => void;
}) {
  const [accounts, setAccounts] = useState<{ id: string; nickname: string; email: string | null }[] | null>(null);
  const [pages, setPages] = useState<{ url: string; title: string; kind: string }[] | null>(null);
  const [scope, setScope] = useState<"all" | "page">(root ? "page" : "all");
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearInterval(timer.current), []);

  const load = async (select?: string) => {
    const list = await api.notionAccounts();
    setAccounts(list);
    const pick = select ?? (list.some((a) => a.id === account) ? account : list[0]?.id ?? "");
    setAccount(pick);
  };
  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    setPages(null);
    if (!account || scope !== "page") return;
    api.notionPages(account).then(setPages).catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [account, scope]);

  const connect = async () => {
    setError(null);
    try {
      const flow = await accountsApi.startOAuth("notion");
      setWaiting(true);
      bridge.openExternal(flow.auth_url);
      window.clearInterval(timer.current);
      timer.current = window.setInterval(async () => {
        const st = await accountsApi.oauthStatus(flow.flow_id).catch(() => null);
        if (!st || st.state === "pending") return;
        window.clearInterval(timer.current);
        setWaiting(false);
        if (st.state === "error") setError(st.error || "Notion sign-in failed");
        else await load(st.account?.id);
      }, 1500);
    } catch (e) {
      setWaiting(false);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="notion-source">
      <label className="field-label">Notion account</label>
      <div className="row">
        {accounts && accounts.length > 0 && (
          <select className="input" value={account} onChange={(e) => setAccount(e.target.value)}>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.nickname}{a.email && a.email !== a.nickname ? ` · ${a.email}` : ""}</option>)}
          </select>
        )}
        <button className="btn" disabled={waiting} onClick={connect}>
          <Icon name="login" size={16} /> {waiting ? "Waiting for Notion…" : accounts?.length ? "Connect another" : "Connect Notion"}
        </button>
      </div>
      {waiting && <div className="muted small">Approve BRAIN2 in the browser tab that opened, and pick the pages to share.</div>}
      {account && (
        <>
          <label className="field-label">What to mirror</label>
          <div className="segmented small">
            <button className={scope === "all" ? "active" : ""} onClick={() => { setScope("all"); setRoot(""); }}>
              Everything shared with BRAIN2
            </button>
            <button className={scope === "page" ? "active" : ""} onClick={() => setScope("page")}>One page and its sub-pages</button>
          </div>
          {scope === "page" && (
            pages === null ? (
              <Spinner label="Loading your Notion pages…" delay={150} />
            ) : (
              <select className="input" value={root} onChange={(e) => setRoot(e.target.value)}>
                <option value="">Choose a page…</option>
                {pages.map((p) => <option key={p.url} value={p.url}>{p.kind === "database" ? "▦ " : ""}{p.title}</option>)}
              </select>
            )
          )}
        </>
      )}
      {error && <div className="small danger-text">{error}</div>}
    </div>
  );
}
