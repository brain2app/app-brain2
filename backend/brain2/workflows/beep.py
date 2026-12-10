"""Beep a sound: the DO node (``do.beep``) that plays a sound and can show a short message.

Node data::

    {"title"?, "sound": "chime" | "alert" | "system" | "custom", "repeat": 1..5, "message"?: "Done: {{input}}",
     "vault_id"?: "<vault id>", "path"?: "Sounds/ding.mp3"}   # vault_id + path only for "custom"

* The step publishes one ``workflow.notify`` event (``kind: "beep"``) and completes at once: it never waits for
  the sound to play.
* The app plays it: built-in sounds are synthesized (WebAudio, no assets), "system" is the OS alert sound and
  "custom" is an audio file inside a vault. When no BRAIN2 window can play it, the desktop app's main process
  plays the system beep and shows the message as a notification.
* ``message`` may use the usual ``{{...}}`` references; it is shown as a notification when the window is hidden.

This module holds the pure rules (reading the data, building the event); the WorkflowService runs the step.
"""

from __future__ import annotations

import uuid
from typing import Any

SOUNDS = ("chime", "alert", "system", "custom")
DEFAULT_SOUND = "chime"
MIN_REPEAT, MAX_REPEAT = 1, 5
MAX_MESSAGE = 300
AUDIO_EXTS = (".mp3", ".wav", ".ogg", ".m4a")


class BeepError(ValueError):
    """The node's data can't be used (shown to the user on save or when the step runs)."""


def sound_of(data: dict[str, Any]) -> str:
    s = data.get("sound")
    return s if s in SOUNDS else DEFAULT_SOUND


def repeat_of(data: dict[str, Any]) -> int:
    v = data.get("repeat")
    if v is None or isinstance(v, bool) or v == "":
        return MIN_REPEAT
    try:
        n = int(float(v))
    except (TypeError, ValueError):
        return MIN_REPEAT
    return max(MIN_REPEAT, min(MAX_REPEAT, n))


def norm_path(v: Any) -> str:
    if not isinstance(v, str):
        return ""
    return "/".join(p for p in v.replace("\\", "/").strip().split("/") if p not in ("", "."))


def is_audio(path: str) -> bool:
    return path.lower().endswith(AUDIO_EXTS)


def normalize(data: dict[str, Any]) -> dict[str, Any]:
    """Check and clean the node's data in place (on save). A custom sound without a file yet is fine: the step
    asks for it when it runs."""
    sound = data.get("sound")
    if sound in (None, ""):
        data["sound"] = DEFAULT_SOUND
    elif sound not in SOUNDS:
        raise BeepError(f"Unknown sound “{sound}”: choose Chime, Alert, System or Custom file")
    raw = data.get("repeat")
    if raw is not None and raw != "":
        if isinstance(raw, bool):
            raise BeepError("Repeat must be a number from 1 to 5")
        try:
            n = int(float(raw))
        except (TypeError, ValueError):
            raise BeepError("Repeat must be a number from 1 to 5") from None
        if not MIN_REPEAT <= n <= MAX_REPEAT:
            raise BeepError("Repeat must be a number from 1 to 5")
        data["repeat"] = n
    msg = data.get("message")
    if msg is not None and not isinstance(msg, str):
        raise BeepError("The message must be text")
    if isinstance(msg, str) and len(msg) > MAX_MESSAGE:
        data["message"] = msg[:MAX_MESSAGE]
    if "path" in data:
        data["path"] = norm_path(data.get("path"))
        if data["path"] and not is_audio(data["path"]):
            raise BeepError("The sound file must be an audio file (.mp3, .wav, .ogg or .m4a)")
    return data


def event(data: dict[str, Any], message: str, *, workflow: dict[str, Any], node_id: str,
          run_id: str | None = None) -> dict[str, Any]:
    """The ``workflow.notify`` event the step publishes. Raises BeepError when a custom sound has no file."""
    sound = sound_of(data)
    ev: dict[str, Any] = {
        "type": "workflow.notify", "kind": "beep", "id": uuid.uuid4().hex[:12],
        "workflow_id": workflow.get("id"), "workflow_name": workflow.get("name") or "",
        "node_id": node_id, "run_id": run_id, "sound": sound, "repeat": repeat_of(data),
        "message": message.strip()[:MAX_MESSAGE],
    }
    if sound == "custom":
        vid = data.get("vault_id")
        path = norm_path(data.get("path"))
        if not isinstance(vid, str) or not vid.strip() or not path:
            raise BeepError("Pick the sound file to play")
        ev["vault_id"], ev["path"] = vid.strip(), path
    return ev


def output(ev: dict[str, Any]) -> str:
    """What the step passes on: its message, or a short note of what played."""
    if ev.get("message"):
        return ev["message"]
    name = {"chime": "Chime", "alert": "Alert", "system": "System sound"}.get(ev["sound"]) or ev.get("path") or "Sound"
    return f"Beeped: {name}" + (f" ×{ev['repeat']}" if ev["repeat"] > 1 else "")
