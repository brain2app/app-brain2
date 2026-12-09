// Settings → Workflow: the list's "Go to workflow" / "Go to monitor" (both close Settings first).
import { useApp } from "../store";
import { WORKFLOW_TAB_EVENT, WORKFLOW_TAB_KEY, type WorkflowHomeTab, openWorkflowMonitor } from "./pause";

const closeSettings = () => useApp.setState({ settingsSection: null });

/** Opens the workflow's editor. */
export function goToWorkflow(workflowId: string) {
  closeSettings();
  useApp.getState().navigate({ module: "workflow", workflowId });
}

/** Opens Workflow → Monitor. */
export function goToMonitor() {
  closeSettings();
  openWorkflowMonitor();
}

/** Opens the Workflow home (its Workflows tab), e.g. to create the first workflow. */
export function goToWorkflows() {
  closeSettings();
  localStorage.setItem(WORKFLOW_TAB_KEY, "workflows");
  window.dispatchEvent(new CustomEvent<WorkflowHomeTab>(WORKFLOW_TAB_EVENT, { detail: "workflows" }));
  useApp.getState().navigate({ module: "workflows" });
}
