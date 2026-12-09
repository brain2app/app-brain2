// Settings → Echoes actions: go to an echo, chat with it (open its page with the task box focused), go to Echoes.
import { useApp } from "../store";

/** Fired on window when an echo page should focus its task box; detail is the echo id. */
export const ECHO_CHAT = "brain2:echo-chat";

let pendingChat: string | null = null;

/** True (once) when "Chat" was asked for this echo and its page has not handled it yet. */
export function takePendingChat(echoId: string): boolean {
  if (pendingChat !== echoId) return false;
  pendingChat = null;
  return true;
}

/** Closes Settings and opens the echo's page. */
export function goToEcho(echoId: string) {
  useApp.setState({ settingsSection: null });
  useApp.getState().navigate({ module: "echo", echoId });
}

/**
 * Closes Settings and opens the echo's page with its task box ("Try it") focused. A page that mounts later
 * picks the request up with takePendingChat; a page already open gets the ECHO_CHAT event.
 */
export function chatWithEcho(echoId: string) {
  pendingChat = echoId;
  goToEcho(echoId);
  window.dispatchEvent(new CustomEvent(ECHO_CHAT, { detail: echoId }));
}

/** Closes Settings and opens the Echoes home (to create one). */
export function goToEchoes() {
  useApp.setState({ settingsSection: null });
  useApp.getState().navigate({ module: "echoes" });
}
