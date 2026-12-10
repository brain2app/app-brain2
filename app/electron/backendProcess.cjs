// Stopping the backend process when BRAIN2 quits (Quit from the tray / menu bar, the app menu, or a signal).
//
// POSIX: SIGTERM to the backend (it shuts its terminals and scheduler down; --exit-with-parent covers crashes).
// Windows: a plain kill only ends the launched process: a dev venv's python.exe is a launcher with the real
// interpreter as its child, and terminals spawn their own children. `taskkill /T /F` ends the whole tree, so
// no brain2-server / python process is left behind.
"use strict";

/** The command that stops a process tree on Windows, or null where a signal is enough. */
function killTreeCommand(platform, pid) {
  if (platform !== "win32" || !Number.isInteger(pid) || pid <= 0) return null;
  return ["taskkill", ["/pid", String(pid), "/T", "/F"]];
}

/**
 * Stops a spawned child process (no-op when it already exited). ``spawnSync`` is injected by tests.
 * Returns how: "tree" (taskkill), "signal", or null when there was nothing to stop.
 */
function stopProcess(child, { platform = process.platform, spawnSync = require("node:child_process").spawnSync } = {}) {
  if (!child || child.exitCode !== null || child.signalCode) return null;
  const cmd = killTreeCommand(platform, child.pid);
  if (cmd) {
    try {
      const r = spawnSync(cmd[0], cmd[1], { windowsHide: true, timeout: 5000, stdio: "ignore" });
      if (r && r.status === 0) return "tree";
    } catch {
      /* fall back to the plain kill */
    }
  }
  try {
    child.kill();
  } catch {
    return null;
  }
  return "signal";
}

module.exports = { killTreeCommand, stopProcess };
