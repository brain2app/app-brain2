// The steps of one run (warnings, each node's status, exit, case, error and output): shared by a workflow's
// Runs panel and the Monitor's execution log.
import { Icon } from "../components/Icon";
import type { WfRun } from "../lib/workflowTypes";
import { exitLabel } from "./catalog";

export function RunSteps({ run, label }: { run: WfRun; label: (nodeId: string) => string }) {
  return (
    <ol className="wf-run-steps">
      {run.warnings?.map((w, i) => (
        <li key={`w${i}`} className="wf-run-warning">
          <Icon name="warning" size={14} /> <span className="small">{w}</span>
        </li>
      ))}
      {run.steps.map((s, i) => (
        <li key={i} className={`st-${s.status}`}>
          <strong>{label(s.node_id)}</strong> <span className="muted tiny">{s.status}</span>
          {s.exit && exitLabel(s.exit) && (
            <>
              {" "}
              <span className={`wf-exit-label wf-exit-inline wf-exit-${s.exit.replace(/[^\w-]/g, "")}`} title={`Left by the ${exitLabel(s.exit)} exit`}>
                {exitLabel(s.exit)}
              </span>
            </>
          )}
          {s.case ? <span className="muted tiny"> · case “{s.case}”</span> : null}
          {s.error && <pre className="danger-text small">{s.error}</pre>}
          {s.output && <pre className="wf-pre">{s.output}</pre>}
        </li>
      ))}
    </ol>
  );
}
