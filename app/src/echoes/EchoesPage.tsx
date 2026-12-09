// Echoes module: the user's agents. API agents use any OpenAI-compatible endpoint; terminal agents
// run Claude Code, Codex or OpenCode in a visible terminal tab.
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon, UserIcon } from "../components/Icon";
import { MarkdownBlock } from "../components/MarkdownBlock";
import { Modal } from "../components/Modal";
import { Spinner } from "../components/Spinner";
import { echoApi } from "../lib/api";
import { bridge } from "../lib/bridge";
import type { EchoCli, EchoCliInfo, EchoInfo, EchoKind, EchoModelOptions, EchoText } from "../lib/echoTypes";
import { renderMarkdown } from "../markdown/render";
import { LinkResolver } from "../lib/links";
import { type MenuItem, confirmDialog, promptDialog, reportError, useApp } from "../store";
import { useTerminals } from "../terminal/store";
import { EffortPicker, ModelPicker, groupModels } from "./ModelPicker";
import { ECHO_CHAT, takePendingChat } from "./settingsActions";
import { useEchoes } from "./store";

/** Reasoning levels an OpenAI-compatible API takes as ``reasoning_effort``. */
const API_EFFORTS = ["minimal", "low", "medium", "high"];

export const NAME_MAX = 100;
export const KIND_LABEL: Record<EchoKind, string> = { api: "API", terminal: "Terminal" };
export const KIND_ICON: Record<EchoKind, string> = { api: "cloud", terminal: "terminal" };
const CLI_NAME: Record<EchoCli, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };

const PRESETS: { label: string; url: string; key: boolean }[] = [
  { label: "OpenAI", url: "https://api.openai.com/v1", key: true },
  { label: "OpenRouter", url: "https://openrouter.ai/api/v1", key: true },
  { label: "Groq", url: "https://api.groq.com/openai/v1", key: true },
  { label: "Mistral", url: "https://api.mistral.ai/v1", key: true },
  { label: "DeepSeek", url: "https://api.deepseek.com/v1", key: true },
  { label: "Gemini", url: "https://generativelanguage.googleapis.com/v1beta/openai", key: true },
  { label: "Ollama", url: "http://localhost:11434/v1", key: false },
  { label: "LM Studio", url: "http://localhost:1234/v1", key: false },
];

export function describeEcho(e: EchoInfo): string {
  const model = (e.model === "default" ? "default model" : e.model) + (e.effort ? ` · ${e.effort} effort` : "");
  if (e.kind === "terminal") return `${CLI_NAME[e.cli!] ?? e.cli} · ${model}`;
  const host = (() => {
    try {
      return new URL(e.base_url ?? "").host;
    } catch {
      return e.base_url ?? "";
    }
  })();
  return `${model} · ${host}`;
}

async function copyEcho(e: EchoInfo, open = false) {
  try {
    const c = await echoApi.copy(e.id);
    await useEchoes.getState().load();
    useApp.getState().toast(`Copied as “${c.name}”`);
    if (open) useApp.getState().navigate({ module: "echo", echoId: c.id });
  } catch (err) {
    reportError(err);
  }
}

async function removeEcho(e: EchoInfo): Promise<boolean> {
  const ok = await confirmDialog(`Remove “${e.name}”?`, "The agent and its prompts are deleted. Workflows that use it will need another agent.", {
    okLabel: "Remove",
    danger: true,
  });
  if (!ok) return false;
  try {
    await echoApi.remove(e.id);
    await useEchoes.getState().load();
    return true;
  } catch (err) {
    reportError(err);
    return false;
  }
}

// ---------------------------------------------------------------------------- list
export function EchoesHome() {
  const { echoes, loaded } = useEchoes();
  const navigate = useApp((s) => s.navigate);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    useEchoes.getState().load().catch(() => undefined);
  }, []);
  const error = useEchoes((s) => s.error);
  if (error)
    return (
      <div className="page center">
        <div className="hero">
          <Icon name="error" size={56} />
          <h2>Echoes could not load</h2>
          <p className="muted">{error}</p>
          <button className="btn" onClick={() => useEchoes.getState().load().catch(() => undefined)}>
            <Icon name="refresh" size={18} /> Try again
          </button>
        </div>
      </div>
    );
  if (!loaded) return <div className="page center"><Spinner /></div>;
  return (
    <div className={`page${echoes.length ? "" : " center"}`}>
      {echoes.length ? (
        <div className="page-inner">
          <div className="page-head">
            <h1 className="page-title">Echoes</h1>
            <button className="btn btn-primary" onClick={() => setCreating(true)}>
              <Icon name="add" size={18} /> Add new
            </button>
          </div>
          <div className="card-grid">
            {echoes.map((e) => (
              <div key={e.id} className="card echo-card" role="button" tabIndex={0} onClick={() => navigate({ module: "echo", echoId: e.id })}
                onKeyDown={(ev) => ev.key === "Enter" && navigate({ module: "echo", echoId: e.id })}>
                <UserIcon value={e.icon ?? ""} fallback={KIND_ICON[e.kind]} size={26} />
                <strong>{e.name}</strong>
                <span className="muted small board-card-sub">{describeEcho(e)}</span>
                <span className="kind-badge">{KIND_LABEL[e.kind]}</span>
                {e.key_missing && (
                  <span className="kind-badge echo-key-missing" title="Synced from another computer: set its API key on this one">
                    <Icon name="key_off" size={12} /> API key missing
                  </span>
                )}
                <div className="echo-card-actions" onClick={(ev) => ev.stopPropagation()}>
                  <button className="icon-button" title="Edit" onClick={() => navigate({ module: "echo", echoId: e.id })}>
                    <Icon name="edit" size={18} />
                  </button>
                  <button className="icon-button" title="Copy" onClick={() => copyEcho(e)}>
                    <Icon name="content_copy" size={18} />
                  </button>
                  <button className="icon-button danger" title="Remove" onClick={() => removeEcho(e)}>
                    <Icon name="delete" size={18} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="hero">
          <Icon name="graphic_eq" size={56} />
          <h2>Create your first echo</h2>
          <p className="muted">
            An echo is an agent that works for you: an API agent talks to any OpenAI-compatible model, a terminal agent runs Claude Code, Codex
            or OpenCode on your machine.
          </p>
          <button className="btn btn-primary btn-large" onClick={() => setCreating(true)}>
            <Icon name="add" size={20} /> Add new
          </button>
        </div>
      )}
      {creating && <NewEchoDialog onClose={() => setCreating(false)} />}
    </div>
  );
}

// ---------------------------------------------------------------------------- new echo
function useClis() {
  const [clis, setClis] = useState<EchoCliInfo[] | null>(null);
  useEffect(() => {
    echoApi.clis().then(setClis).catch(reportError);
  }, []);
  return clis;
}

function NewEchoDialog({ onClose }: { onClose: () => void }) {
  const [kind, setKind] = useState<EchoKind | null>(null);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<string[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [model, setModel] = useState("");
  const [cli, setCli] = useState<EchoCli>("claude");
  const [effort, setEffort] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const clis = useClis();
  const cliInfo = clis?.find((c) => c.id === cli);

  const validate = async () => {
    setChecking(true);
    setError(null);
    setModels(null);
    try {
      const r = await echoApi.validate(baseUrl, apiKey || undefined);
      setModels(r.models);
      setModel((m) => (r.models.includes(m) ? m : r.models[0]));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  };

  const ready = !!name.trim() && name.trim().length <= NAME_MAX && (kind === "api" ? !!models && !!model : kind === "terminal" && !!model);

  const create = async () => {
    if (!ready || !kind) return;
    setSaving(true);
    try {
      const e = await echoApi.create(
        kind === "api"
          ? { name: name.trim(), kind, base_url: baseUrl, api_key: apiKey || undefined, model, effort: effort ?? undefined }
          : { name: name.trim(), kind, cli, model, effort: effort ?? undefined },
      );
      await useEchoes.getState().load();
      onClose();
      useApp.getState().navigate({ module: "echo", echoId: e.id });
    } catch (e) {
      reportError(e);
      setSaving(false);
    }
  };

  useEffect(() => {
    if (kind === "terminal" && cliInfo && !cliInfo.models.includes(model)) setModel(cliInfo.models[0] ?? "default");
    if (kind === "terminal" && cliInfo && effort && !cliInfo.efforts.includes(effort)) setEffort(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, cli, clis]);

  return (
    <Modal
      title={
        <>
          {kind && (
            <button className="icon-button" title="Back" onClick={() => setKind(null)}>
              <Icon name="arrow_back" size={18} />
            </button>
          )}
          <Icon name={kind ? KIND_ICON[kind] : "graphic_eq"} size={20} />
          {kind === "api" ? "New API agent" : kind === "terminal" ? "New terminal agent" : "New echo"}
        </>
      }
      onClose={onClose}
      className="modal-medium new-board-dialog"
      footer={
        kind && (
          <>
            <button className="btn" onClick={onClose}>Cancel</button>
            <button className="btn btn-primary" disabled={!ready || saving} onClick={create}>
              {saving ? "Creating…" : "Create echo"}
            </button>
          </>
        )
      }
    >
      {!kind ? (
        <>
          <p className="muted small">What kind of agent is this?</p>
          <div className="provider-grid">
            <button className="provider-choice" onClick={() => setKind("api")}>
              <Icon name="cloud" size={24} />
              <span className="provider-choice-text">
                <strong>API agent</strong>
                <span className="muted tiny">Any OpenAI-compatible API: OpenAI, OpenRouter, Groq, Gemini, Ollama, LM Studio…</span>
              </span>
            </button>
            <button className="provider-choice" onClick={() => setKind("terminal")}>
              <Icon name="terminal" size={24} />
              <span className="provider-choice-text">
                <strong>Terminal agent</strong>
                <span className="muted tiny">Runs Claude Code, Codex or OpenCode in a terminal tab, with your own sign-in</span>
              </span>
            </button>
          </div>
        </>
      ) : (
        <div className="new-board-form">
          {kind === "api" ? (
            <>
              <span className="field-label">Provider</span>
              <div className="chip-row">
                {PRESETS.map((p) => (
                  <button key={p.label} className={`chip${baseUrl === p.url ? " active" : ""}`} onClick={() => (setBaseUrl(p.url), setModels(null), setError(null))}>
                    {p.label}
                  </button>
                ))}
              </div>
              <label className="field-label" htmlFor="echo-url">API address</label>
              <input id="echo-url" className="input" value={baseUrl} placeholder="https://api.example.com/v1"
                onChange={(e) => (setBaseUrl(e.target.value), setModels(null))} />
              <label className="field-label" htmlFor="echo-key">API key</label>
              <div className="row">
                <input id="echo-key" className="input" type="password" autoComplete="off" value={apiKey}
                  placeholder="Not needed for local servers (Ollama, LM Studio)" onChange={(e) => (setApiKey(e.target.value), setModels(null))}
                  onKeyDown={(e) => e.key === "Enter" && validate()} />
                <button className="btn" disabled={!baseUrl.trim() || checking} onClick={validate}>
                  <Icon name={checking ? "hourglass_top" : "verified"} size={16} /> {checking ? "Checking…" : "Validate"}
                </button>
              </div>
              <p className="muted tiny">The key is stored in your system keychain, never in a file.</p>
              {error && <p className="danger-text small">{error}</p>}
              {models && (
                <>
                  <label className="field-label" htmlFor="echo-model">Model <span className="muted tiny">({models.length} available)</span></label>
                  <ModelPicker id="echo-model" families={groupModels(models)} value={model} onChange={setModel} />
                  <label className="field-label" htmlFor="echo-effort">Effort <span className="muted tiny">sent as reasoning_effort; leave Default if the model doesn't reason</span></label>
                  <EffortPicker id="echo-effort" efforts={API_EFFORTS} value={effort} onChange={setEffort} />
                </>
              )}
            </>
          ) : (
            <>
              <span className="field-label">Runs with</span>
              <div className="template-list">
                {(clis ?? []).map((c) => (
                  <label key={c.id} className={`template-choice${cli === c.id ? " active" : ""}`}>
                    <input type="radio" name="cli" checked={cli === c.id} onChange={() => setCli(c.id)} />
                    <span>
                      <strong>{c.name}</strong>
                      <span className="muted tiny">
                        {c.installed ? "Installed" : (
                          <>
                            Not found on this computer ·{" "}
                            <a href={c.install} onClick={(e) => (e.preventDefault(), bridge.openExternal(c.install))}>install it</a>
                          </>
                        )}
                      </span>
                    </span>
                  </label>
                ))}
                {!clis && <Spinner />}
              </div>
              <p className="muted tiny">Terminal agents run with full permissions: they edit files and run commands without asking.</p>
              {cliInfo && (
                <>
                  <label className="field-label" htmlFor="echo-model">Model</label>
                  <ModelPicker id="echo-model" families={cliInfo.families} value={model} onChange={setModel} custom />
                  {cliInfo.efforts.length > 0 && (
                    <>
                      <label className="field-label" htmlFor="echo-effort">Effort</label>
                      <EffortPicker id="echo-effort" efforts={cliInfo.efforts} value={effort} onChange={setEffort} />
                    </>
                  )}
                </>
              )}
            </>
          )}
          <label className="field-label" htmlFor="echo-name">Agent name</label>
          <input id="echo-name" className="input" maxLength={NAME_MAX} value={name} placeholder="e.g. Research assistant"
            onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
        </div>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------------------- one echo
export function EchoPage({ echoId }: { echoId: string }) {
  const echo = useEchoes((s) => s.echoes.find((e) => e.id === echoId));
  const loaded = useEchoes((s) => s.loaded);
  useEffect(() => {
    if (!loaded) useEchoes.getState().load().catch(reportError);
  }, [loaded]);
  if (!loaded) return <div className="page center"><Spinner /></div>;
  if (!echo)
    return (
      <div className="page center">
        <div className="hero">
          <Icon name="graphic_eq" size={56} />
          <h2>This echo no longer exists</h2>
          <button className="btn" onClick={() => useApp.getState().navigate({ module: "echoes" })}>All echoes</button>
        </div>
      </div>
    );
  return <EchoEditor key={echo.id} echo={echo} />;
}

type Draft = Pick<EchoInfo, "name" | "purpose" | "personality" | "guidelines" | "model" | "effort">;

/** Pick a file (desktop: the OS dialog; browser: type a path). */
async function pickPromptFile(current?: string): Promise<string | null> {
  if (bridge.pickFile && window.brain2?.pickFile) {
    return bridge.pickFile({
      defaultPath: current,
      filters: [{ name: "Text and Markdown", extensions: ["md", "markdown", "txt", "mdx", "json", "yaml", "yml", "toml"] }, { name: "All files", extensions: ["*"] }],
    });
  }
  return promptDialog("File path", { value: current ?? "", okLabel: "Use file" });
}

async function pickRunFolder(current?: string | null): Promise<string | null> {
  if (window.brain2) return bridge.pickFolder();
  return promptDialog("Folder path", { value: current ?? "", okLabel: "Use folder" });
}

function EchoEditor({ echo }: { echo: EchoInfo }) {
  const navigate = useApp((s) => s.navigate);
  const [draft, setDraft] = useState<Draft>({ name: echo.name, purpose: echo.purpose, personality: echo.personality, guidelines: echo.guidelines, model: echo.model, effort: echo.effort ?? null });
  const [state, setState] = useState<"saved" | "dirty" | "saving">("saved");
  const [options, setOptions] = useState<EchoModelOptions | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const latest = useRef(draft);
  latest.current = draft;

  useEffect(() => {
    echoApi
      .models(echo.id)
      .then(setOptions)
      .catch(() => setOptions({ models: [echo.model], families: null, efforts: [] }));
  }, [echo.id]);

  const save = useCallback(async () => {
    window.clearTimeout(timer.current);
    const d = latest.current;
    if (!d.name.trim()) return;
    setState("saving");
    try {
      await echoApi.update(echo.id, { ...d, name: d.name.trim(), effort: d.effort ?? "" });
      await useEchoes.getState().load();
      setState(latest.current === d ? "saved" : "dirty");
    } catch (e) {
      setState("dirty");
      reportError(e);
    }
  }, [echo.id]);

  // Save shortly after typing stops, and when leaving the page.
  const change = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setState("dirty");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(save, 700);
  };
  useEffect(() => () => {
    if (timer.current) {
      window.clearTimeout(timer.current);
      const d = latest.current;
      if (d.name.trim()) echoApi.update(echo.id, { ...d, name: d.name.trim(), effort: d.effort ?? "" }).then(() => useEchoes.getState().load()).catch(reportError);
    }
  }, [echo.id]);

  // Linking a file / choosing a folder saves right away (the server checks the path exists).
  const setLinks = async (patch: { files?: Partial<Record<EchoText, string>>; cwd?: string }) => {
    try {
      await save();
      await echoApi.update(echo.id, patch);
      await useEchoes.getState().load();
    } catch (e) {
      reportError(e);
    }
  };
  const linkFile = async (key: EchoText) => {
    const path = await pickPromptFile(echo.files?.[key]);
    if (path) await setLinks({ files: { ...(echo.files ?? {}), [key]: path } });
  };
  const unlinkFile = async (key: EchoText) => {
    const files = { ...(echo.files ?? {}) };
    delete files[key];
    await setLinks({ files });
  };
  const textField = (key: EchoText, label: string, hint: string) => (
    <EchoTextField label={label} hint={hint} docKey={`${echo.id}:${key}`} value={draft[key]} onChange={(t) => change({ [key]: t })}
      file={echo.files?.[key]} fileText={echo.file_text?.[key]} fileError={echo.file_error?.[key]}
      onLink={() => linkFile(key)} onUnlink={() => unlinkFile(key)} />
  );

  const menu: MenuItem[] = [
    { label: "Copy", icon: "content_copy", action: () => copyEcho(echo, true) },
    ...(echo.kind === "api" ? [{ label: "Change API key…", icon: "key", action: () => changeKey(echo) }] : []),
    { separator: true },
    { label: "Remove", icon: "delete", danger: true, action: async () => (await removeEcho(echo)) && navigate({ module: "echoes" }) },
  ];

  return (
    <div className="page echo-page">
      <div className="page-inner">
        <div className="board-head echo-head">
          <button className="icon-button" title="All echoes" onClick={() => navigate({ module: "echoes" })}>
            <Icon name="arrow_back" size={20} />
          </button>
          <UserIcon value={echo.icon ?? ""} fallback={KIND_ICON[echo.kind]} size={24} />
          <div className="board-head-text">
            <strong>{draft.name || "Untitled agent"}</strong>
            <span className="muted tiny">{echo.kind === "terminal" ? CLI_NAME[echo.cli!] : echo.base_url}</span>
          </div>
          <span className={`kind-badge echo-type-${echo.kind}`}>{KIND_LABEL[echo.kind].toUpperCase()}</span>
          <label className="echo-model" title="Model">
            <Icon name="memory" size={16} />
            {options === null ? (
              <span className="muted small">{draft.model}</span>
            ) : (
              <>
                <ModelPicker families={options.families ?? groupModels(options.models.length ? options.models : [draft.model])}
                  value={draft.model} custom={echo.kind === "terminal"} onChange={(m) => m && change({ model: m })} />
                <EffortPicker efforts={options.efforts} value={draft.effort} onChange={(e) => change({ effort: e })} />
              </>
            )}
          </label>
          <span className={`save-state ${state} muted tiny`}>{state === "saved" ? "Saved" : state === "saving" ? "Saving…" : "Edited"}</span>
          <div className="row">
            <button className="icon-button" title="Copy" onClick={() => copyEcho(echo, true)}>
              <Icon name="content_copy" size={18} />
            </button>
            <button className="icon-button danger" title="Remove" onClick={async () => (await removeEcho(echo)) && navigate({ module: "echoes" })}>
              <Icon name="delete" size={18} />
            </button>
            <button className="icon-button" title="More" onClick={(e) => useApp.getState().showMenu(e, menu)}>
              <Icon name="more_horiz" size={18} />
            </button>
          </div>
        </div>

        <div className="echo-form">
          <label className="field-label" htmlFor="echo-name-edit">
            Agent name <span className="muted tiny">{draft.name.length}/{NAME_MAX}</span>
          </label>
          <input id="echo-name-edit" className="input" maxLength={NAME_MAX} value={draft.name} onChange={(e) => change({ name: e.target.value })} />
          {!draft.name.trim() && <p className="danger-text small">The agent needs a name.</p>}
          {echo.key_missing && (
            <div className="form-warning echo-key-warning" role="alert">
              <Icon name="key_off" size={18} />
              <div>
                <strong>API key missing on this computer</strong>
                <p className="muted small">This agent came from Sync &amp; Backup. API keys are never synced: set the key again to use it here.</p>
              </div>
              <button className="btn btn-small" onClick={() => changeKey(echo)}>
                <Icon name="key" size={16} /> Set API key…
              </button>
            </div>
          )}

          {textField("purpose", "Purpose / description", "Why this agent exists and what it should do")}
          {textField("personality", "Personality", "How it talks and behaves")}
          {textField("guidelines", "Guidelines", "Rules it must follow")}

          {echo.kind === "terminal" && (
            <div className="echo-field">
              <span className="field-label">
                Run folder <span className="muted tiny">where the agent works · pick a folder it has permission to use</span>
              </span>
              <div className="echo-folder">
                <Icon name="folder" size={18} />
                <span className={`echo-folder-path${echo.cwd ? "" : " muted"}`} title={echo.cwd ?? undefined}>
                  {echo.cwd ?? "Your home folder (default)"}
                </span>
                <button className="btn btn-small" onClick={async () => {
                  const p = await pickRunFolder(echo.cwd);
                  if (p) await setLinks({ cwd: p });
                }}>
                  <Icon name="folder_open" size={16} /> Choose…
                </button>
                {echo.cwd && (
                  <button className="btn btn-small" title="Use your home folder" onClick={() => setLinks({ cwd: "" })}>
                    Reset
                  </button>
                )}
              </div>
              <span className="muted tiny">A workflow step that sets its own folder runs there instead.</span>
            </div>
          )}

          <TryEcho echo={echo} beforeRun={save} />
        </div>
      </div>
    </div>
  );
}

function EchoTextField({ label, hint, docKey, value, onChange, file, fileText, fileError, onLink, onUnlink }: {
  label: string;
  hint: string;
  docKey: string;
  value: string;
  onChange: (t: string) => void;
  /** A linked file replaces the typed text: the box shows the file (read-only), loaded at every run. */
  file?: string;
  fileText?: string;
  fileError?: string;
  onLink: () => void;
  onUnlink: () => void;
}) {
  return (
    <div className="echo-field">
      <span className="field-label echo-field-head">
        <span>
          {label} <span className="muted tiny">optional · {hint}</span>
        </span>
        <span className="spacer" />
        <button className="btn btn-small" title={file ? "Link a different file" : "Use a file as this prompt (loaded every time the agent runs)"} onClick={onLink}>
          <Icon name="attach_file" size={15} /> {file ? "Change file…" : "Use a file…"}
        </button>
      </span>
      {file ? (
        <div className="echo-file">
          <div className="echo-file-bar">
            <Icon name="description" size={16} />
            <span className="echo-file-path" title={file}><bdi>{file}</bdi></span>
            <span className="muted tiny">read-only · loaded at every run</span>
            <button className="icon-button" title="Reveal in file manager" onClick={() => bridge.reveal(file)}>
              <Icon name="folder_open" size={16} />
            </button>
            <button className="icon-button" title="Stop using the file (go back to the typed text)" onClick={onUnlink}>
              <Icon name="link_off" size={16} />
            </button>
          </div>
          {fileError ? (
            <p className="danger-text small echo-file-body">{fileError}</p>
          ) : (
            <div className="markdown-rendered echo-file-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(fileText || "*(empty file)*", { resolver: NO_LINKS, path: "" }).html }} />
          )}
        </div>
      ) : (
        <MarkdownBlock docKey={docKey} value={value} onChange={onChange} placeholder={hint} />
      )}
    </div>
  );
}

async function changeKey(echo: EchoInfo) {
  const key = await promptDialog(`New API key for ${echo.name}`, { label: "API key", okLabel: "Save key" });
  if (!key) return;
  try {
    await echoApi.update(echo.id, { api_key: key });
    await useEchoes.getState().load();
    useApp.getState().toast("API key updated");
  } catch (e) {
    reportError(e);
  }
}

const NO_LINKS = new LinkResolver([]);

/** Quick test: give the agent a task and see what it does. */
function TryEcho({ echo, beforeRun }: { echo: EchoInfo; beforeRun: () => Promise<void> }) {
  const [prompt, setPrompt] = useState("");
  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState<string | null>(null);
  const [flash, setFlash] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // "Chat" from Settings → Echoes: bring the task box into view and focus it (on open, or when already open).
  useEffect(() => {
    const focus = () => {
      boxRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
      inputRef.current?.focus({ preventScroll: true });
      setFlash(false);
      requestAnimationFrame(() => setFlash(true));
    };
    if (takePendingChat(echo.id)) focus();
    const onChat = (ev: Event) => {
      if ((ev as CustomEvent<string>).detail === echo.id && takePendingChat(echo.id)) focus();
    };
    window.addEventListener(ECHO_CHAT, onChat);
    return () => window.removeEventListener(ECHO_CHAT, onChat);
  }, [echo.id]);
  const run = async () => {
    if (!prompt.trim()) return;
    setRunning(true);
    setOutput(null);
    try {
      await beforeRun();
      const r = await echoApi.run(echo.id, prompt);
      if (r.kind === "api") setOutput(r.output ?? "");
      else {
        if (r.terminal_id) await useTerminals.getState().reveal(r.terminal_id);
        setOutput(null);
        useApp.getState().toast(`${echo.name} is working in its terminal tab`);
      }
    } catch (e) {
      reportError(e);
    } finally {
      setRunning(false);
    }
  };
  return (
    <div ref={boxRef} onAnimationEnd={() => setFlash(false)} className={`echo-field echo-try${flash ? " is-chat-focus" : ""}`} data-testid="echo-try">
      <span className="field-label">
        Try it <span className="muted tiny">{echo.kind === "terminal" ? "runs in a terminal tab named after the agent" : "the answer appears below"}</span>
      </span>
      <div className="row">
        <textarea ref={inputRef} className="input" rows={2} value={prompt} placeholder="Ask the agent to do something…" onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => (e.metaKey || e.ctrlKey) && e.key === "Enter" && run()} />
        <button className="btn btn-primary" disabled={running || !prompt.trim()} onClick={run}>
          <Icon name={running ? "hourglass_top" : "play_arrow"} size={18} /> {running ? "Running…" : "Run"}
        </button>
      </div>
      {output !== null && (
        <div className="markdown-rendered echo-output" dangerouslySetInnerHTML={{ __html: renderMarkdown(output, { resolver: NO_LINKS, path: "" }).html }} />
      )}
    </div>
  );
}
