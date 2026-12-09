// Repo changed inspector: Local or Remote, the repo (a registered repo, or a folder to register / a URL), the branch
// (listed by POST /api/workflows/validate/repo, which also checks the repo can be read), the watch time and the watch's
// live state from GET /api/workflows/{id}/repo-watch.
import { type KeyboardEvent, useEffect, useState } from "react";
import { Icon } from "../components/Icon";
import { workflowApi } from "../lib/api";
import { bridge, isElectron } from "../lib/bridge";
import type { RepoWatchStatus } from "../lib/workflowTypes";
import { useRepos } from "../repos/store";
import { PAUSE_UNITS, type PauseUnit, describePause, splitPause } from "./always";
import { MAX_WATCH, MIN_WATCH } from "./filewatch";
import { isRepoUrl, repoIssue, repoIssueTitle, repoLabel, repoStatusBox, type RepoSource, sourceOf, watchOf } from "./repowatch";
import { useRepoChecks } from "./repoChecks";
import { useWorkflows } from "./store";

type Data = Record<string, unknown>;

const toWatch = (value: number, unit: PauseUnit) => {
  const per = PAUSE_UNITS.find((u) => u.id === unit)?.seconds ?? 1;
  const n = Math.round((Number.isFinite(value) ? value : 0) * per);
  return Math.max(MIN_WATCH, Math.min(MAX_WATCH, n));
};

export function RepoWatchEditor({ nodeId, workflowId, enabled, data, onChange }: {
  nodeId: string;
  workflowId?: string;
  enabled?: boolean;
  data: Data;
  onChange: (patch: Data) => void;
}) {
  const source = sourceOf(data);
  const repoId = typeof data.repo_id === "string" ? data.repo_id : "";
  const url = typeof data.url === "string" ? data.url : "";
  const branch = typeof data.branch === "string" ? data.branch : "";
  const repos = useRepos((s) => s.repos);
  const loadRepos = useRepos((s) => s.load);
  const wid = workflowId ?? "draft";
  const check = useRepoChecks((s) => s.checks[`${wid}:${nodeId}`]);
  const validate = useRepoChecks((s) => s.validate);
  const put = useRepoChecks((s) => s.put);
  const [urlText, setUrlText] = useState(url);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  // the watch time, typed in a unit
  const watch = watchOf(data);
  const [unit, setUnit] = useState<PauseUnit>(() => splitPause(watch).unit);
  const per = PAUSE_UNITS.find((u) => u.id === unit)!.seconds;
  const [text, setText] = useState(() => String(watch / per));
  const commitWatch = (value: string, u: PauseUnit = unit) => {
    const s = toWatch(Number(value), u);
    const sec = PAUSE_UNITS.find((x) => x.id === u)!.seconds;
    setText(String(Math.round((s / sec) * 100) / 100));
    if (s !== watch || data.watch_seconds === undefined) onChange({ watch_seconds: s });
  };
  const changeUnit = (u: PauseUnit) => {
    const sec = PAUSE_UNITS.find((x) => x.id === u)!.seconds;
    const s = toWatch(Number(text), u);
    setUnit(u);
    setText(String(Math.round((s / sec) * 100) / 100));
    onChange({ watch_seconds: s });
  };

  // validate what the node points at whenever it changes (deduplicated by the store)
  useEffect(() => {
    void validate(wid, nodeId, data);
  }, [wid, nodeId, source, repoId, url, branch]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setUrlText(url), [url]);

  const result = check?.result;
  const issue = repoIssue(check, data);
  const checking = !!check?.pending;
  // a branch problem outlines the branch list; any other problem outlines the repo / URL field
  const branchIssue = !!issue && /branch/i.test(repoIssueTitle(issue, source));
  const repoBad = !!issue && !branchIssue;
  const branches = result?.branches ?? [];
  const where = source === "local" ? repoId : url;

  const setSource = (s: "local" | "remote") => {
    if (s === source) return;
    setUrlError(null);
    setAddError(null);
    onChange({ source: s, branch: "" });
  };
  // arrow keys move between Local and Remote, as in any radio group
  const onSourceKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const next = e.key === "Home" ? "local" : e.key === "End" ? "remote" : source === "local" ? "remote" : "local";
    setSource(next);
    (e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next === "local" ? 0 : 1])?.focus();
  };
  const commitUrl = (v: string) => {
    const u = v.trim();
    setUrlText(u);
    if (u && !isRepoUrl(u)) {
      setUrlError("Type an https://, ssh://, git@host:… or file:// address");
      return;
    }
    setUrlError(null);
    if (u !== url) onChange({ url: u, branch: "" });
    else void validate(wid, nodeId, data, true); // validate again on blur (the host may be reachable now)
  };
  const addFolder = async () => {
    setAddError(null);
    const p = await bridge.pickFolder();
    if (!p) return;
    setAdding(true);
    try {
      const v = await workflowApi.validateRepo({ source: "local", path: p, register_repo: true });
      if (!v.ok || !v.repo) {
        setAddError(v.error || "This folder isn't a Git repository");
        return;
      }
      await loadRepos().catch(() => undefined);
      const next = { ...data, source: "local", repo_id: v.repo.id, branch: "" };
      put(wid, nodeId, next, v);
      onChange({ source: "local", repo_id: v.repo.id, branch: "" });
    } catch (e) {
      setAddError(e instanceof Error ? e.message : String(e));
    } finally {
      setAdding(false);
    }
  };

  const fallback = source === "local" ? "Current branch" : "Default branch";
  const label = where ? (source === "local" ? repos.find((r) => r.id === repoId)?.name : repoLabel(url)) : undefined;

  return (
    <div className="wf-sched wf-repowatch" data-node={nodeId}>
      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-src`}>Repository</span>
        <div className="segmented small wf-repo-src" role="radiogroup" aria-labelledby={`${nodeId}-src`} onKeyDown={onSourceKey}>
          <button type="button" role="radio" aria-checked={source === "local"} tabIndex={source === "local" ? 0 : -1} className={source === "local" ? "active" : ""} onClick={() => setSource("local")}>
            <Icon name="folder" size={16} /> Local
          </button>
          <button type="button" role="radio" aria-checked={source === "remote"} tabIndex={source === "remote" ? 0 : -1} className={source === "remote" ? "active" : ""} onClick={() => setSource("remote")}>
            <Icon name="cloud" size={16} /> Remote
          </button>
        </div>
        {source === "local" ? (
          <>
            <div className="wf-sched-row">
              <select className={`select wf-repo-pick${repoBad ? " is-invalid" : ""}`} value={repoId} aria-label="Repo"
                aria-invalid={repoBad} onChange={(e) => onChange({ repo_id: e.target.value, branch: "" })}>
                <option value="">Choose a repo…</option>
                {repoId && !repos.some((r) => r.id === repoId) && <option value={repoId}>Missing repo</option>}
                {repos.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
              {isElectron && (
                <button type="button" className="btn btn-small" onClick={addFolder} disabled={adding} title="Pick a repo folder and add it to your repos">
                  <Icon name={adding ? "progress_activity" : "create_new_folder"} size={16} className={adding ? "spin" : undefined} /> Folder…
                </button>
              )}
            </div>
            <span className="muted tiny">
              {repos.length === 0
                ? isElectron ? "No repos yet: pick a repo folder with Folder… to add it." : "No repos yet: add one in Repos first."
                : "A repo on this computer. Commits made in BRAIN2 or any terminal are seen."}
            </span>
            {addError && <span className="wf-field-error small" role="alert"><Icon name="error" size={14} /> {addError}</span>}
          </>
        ) : (
          <>
            <input className={`input wf-repo-url${repoBad || urlError ? " is-invalid" : ""}`} value={urlText} spellCheck={false} aria-label="Repo URL"
              aria-invalid={repoBad || !!urlError} placeholder="https://github.com/me/app.git"
              onChange={(e) => setUrlText(e.target.value)} onBlur={(e) => commitUrl(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && commitUrl((e.target as HTMLInputElement).value)} />
            <span className="muted tiny">Read with git ls-remote and your own Git credentials; BRAIN2 never asks for a password.</span>
            {urlError && <span className="wf-field-error small" role="alert"><Icon name="error" size={14} /> {urlError}</span>}
          </>
        )}
      </div>

      {where && (checking || issue || result) && (() => {
        const warning = !checking && !issue && result?.ok ? result.warning : undefined;
        const tone = checking ? "idle" : issue ? "error" : warning ? "warn" : "ok";
        const title = issue ? repoIssueTitle(issue, source) : null;
        return (
          <div className={`wf-repo-check tone-${tone}`} role={issue ? "alert" : "status"} aria-live="polite">
            <Icon name={checking ? "progress_activity" : issue ? "error" : warning ? "warning" : "check_circle"} size={16} className={checking ? "spin" : undefined} />
            <span className="small wf-repo-check-text">
              {checking ? "Checking the repo…" : issue ? (
                <>
                  <strong>{title}</strong>
                  {issue !== title && <span className="muted tiny wf-repo-check-detail" title={issue}>{issue}</span>}
                </>
              ) : (
                <>
                  <span>{`${label ?? "Repo"} found · ${branches.length} branch${branches.length === 1 ? "" : "es"}`}</span>
                  {warning && <span className="muted tiny wf-repo-check-detail">{warning}</span>}
                </>
              )}
            </span>
            {!checking && (
              <button type="button" className="icon-button" title="Check again" aria-label="Check again" onClick={() => void validate(wid, nodeId, data, true)}>
                <Icon name="refresh" size={16} />
              </button>
            )}
          </div>
        );
      })()}

      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-branch`}>Branch</span>
        <select className={`select wf-repo-branch${branchIssue ? " is-invalid" : ""}`} value={branch} aria-labelledby={`${nodeId}-branch`}
          aria-invalid={branchIssue} disabled={!where}
          onChange={(e) => onChange({ branch: e.target.value })}>
          <option value="">{fallback}{result?.default ? ` (${result.default})` : ""}</option>
          {branch && !branches.includes(branch) && <option value={branch}>{branch}{result ? " (not found)" : ""}</option>}
          {branches.map((b) => <option key={b} value={b}>{b}</option>)}
        </select>
        <span className="muted tiny">A new commit on this branch starts the workflow.</span>
      </div>

      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-watch`}>Watch time</span>
        <div className="wf-sched-row">
          <input className="input wf-sched-num" type="number" min={unit === "s" ? MIN_WATCH : 1} value={text} aria-labelledby={`${nodeId}-watch`}
            onChange={(e) => setText(e.target.value)} onBlur={(e) => commitWatch(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && commitWatch((e.target as HTMLInputElement).value)} />
          <select className="select" value={unit} onChange={(e) => changeUnit(e.target.value as PauseUnit)} aria-label="Unit">
            {PAUSE_UNITS.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}
          </select>
        </div>
        <span className="muted tiny">How often BRAIN2 looks at the branch. At least {MIN_WATCH} seconds.</span>
      </div>

      <div className="wf-sched-summary">
        <strong>{where ? `Checks ${label ?? "the repo"} · ${branch || fallback.toLowerCase()} every ${describePause(watch)}` : `Checks every ${describePause(watch)}`}</strong>
        <span className="muted tiny">
          The first check notes the branch's last commit; each new commit after it starts the workflow once, with
          {" {{trigger.repo}}, {{trigger.branch}}, {{trigger.old_sha}} and {{trigger.new_sha}}."}
        </span>
      </div>

      <RepoWatchStatusBox nodeId={nodeId} workflowId={workflowId} enabled={enabled} shownIssue={issue} source={source} />
      <p className="muted tiny">The repo is watched while BRAIN2 is open and the workflow is Active. It appears in the Monitor.</p>
    </div>
  );
}

/** The watch's live state, refreshed every few seconds and when a run starts or ends. */
function RepoWatchStatusBox({ nodeId, workflowId, enabled, shownIssue, source }: {
  nodeId: string;
  workflowId?: string;
  enabled?: boolean;
  /** The problem the repo check box above already shows (not repeated here). */
  shownIssue: string | null;
  source: RepoSource;
}) {
  const live = useWorkflows((s) => (workflowId ? s.live[workflowId] : undefined));
  const [status, setStatus] = useState<RepoWatchStatus | null>(null);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!workflowId) return;
    let alive = true;
    const load = () =>
      workflowApi
        .repoWatch(workflowId)
        .then((list) => alive && setStatus(list.find((s) => s.node_id === nodeId) ?? null))
        .catch(() => undefined);
    const first = window.setTimeout(load, 300);
    const every = window.setInterval(load, 3000);
    return () => {
      alive = false;
      window.clearTimeout(first);
      window.clearInterval(every);
    };
  }, [workflowId, nodeId, enabled, live?.id, live?.status]);
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(t);
  }, []);
  if (!workflowId || !status) return null;
  const st = enabled === false ? { ...status, state: "off" as const } : status;
  const { icon, text, tone, when, clamp } = repoStatusBox(st, shownIssue, source, now);
  return (
    <div className={`wf-always-status wf-repo-status tone-${tone}`} role="status" aria-live="polite">
      <Icon name={icon} size={16} />
      <span>
        {clamp ? <span className="wf-repo-status-detail" title={text}>{text}</span> : text}
        {when && <span className="muted tiny">{when}</span>}
      </span>
    </div>
  );
}
