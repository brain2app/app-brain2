#!/usr/bin/env python3
"""Install BRAIN2's built-in sign-in clients (Google, Microsoft) for this checkout (or a CI build).

    python scripts/set-oauth-client.py ~/Downloads/client_secret_XXXX.apps.googleusercontent.com.json
    python scripts/set-oauth-client.py --microsoft 00000000-0000-0000-0000-000000000000
    python scripts/set-oauth-client.py --from-env      # CI: BRAIN2_GOOGLE_CLIENT_ID / _SECRET,
                                                       #     BRAIN2_MICROSOFT_CLIENT_ID

The Microsoft value is the "Application (client) ID" of the Entra app registration (a public
client: no secret).

Writes backend/brain2/accounts/oauth_clients.json, which is git-ignored and bundled into release
builds. Nothing is printed except the client ID's last characters.
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

GUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

OUT = Path(__file__).resolve().parent.parent / "backend" / "brain2" / "accounts" / "oauth_clients.json"


def from_google_json(path: Path) -> dict[str, str]:
    data = json.loads(path.read_text(encoding="utf-8"))
    entry = data.get("installed") or data.get("web")
    if not entry or not entry.get("client_id"):
        sys.exit(f"{path} is not a Google OAuth client file (expected an 'installed' Desktop client)")
    if "installed" not in data:
        print("warning: this is a 'Web application' client; BRAIN2 needs a 'Desktop app' client", file=sys.stderr)
    return {"client_id": entry["client_id"], "client_secret": entry.get("client_secret", "")}


def microsoft(client_id: str) -> dict[str, str]:
    cid = client_id.strip()
    if not GUID.match(cid):
        sys.exit("The Microsoft client ID is the app's 'Application (client) ID', a GUID like 1234abcd-…")
    return {"client_id": cid}


def main() -> None:
    args = sys.argv[1:]
    updates: dict[str, dict[str, str]] = {}
    if args == ["--from-env"]:
        cid = os.environ.get("BRAIN2_GOOGLE_CLIENT_ID", "").strip()
        if cid:
            updates["google"] = {"client_id": cid, "client_secret": os.environ.get("BRAIN2_GOOGLE_CLIENT_SECRET", "").strip()}
        else:
            print("BRAIN2_GOOGLE_CLIENT_ID is not set: building without built-in Google sign-in")
        mid = os.environ.get("BRAIN2_MICROSOFT_CLIENT_ID", "").strip()
        if mid:
            updates["microsoft"] = microsoft(mid)
        else:
            print("BRAIN2_MICROSOFT_CLIENT_ID is not set: building without built-in Microsoft sign-in")
        if not updates:
            return
    elif len(args) == 2 and args[0] == "--microsoft":
        updates["microsoft"] = microsoft(args[1])
    elif len(args) == 1:
        updates["google"] = from_google_json(Path(args[0]).expanduser())
    else:
        sys.exit(__doc__)
    current = {}
    if OUT.exists():
        try:
            current = json.loads(OUT.read_text(encoding="utf-8"))
        except ValueError:
            current = {}
    current.update(updates)
    OUT.write_text(json.dumps(current, indent=2) + "\n", encoding="utf-8")
    try:
        OUT.chmod(0o600)
    except OSError:
        pass
    for name, cfg in updates.items():
        tail = cfg["client_id"].split(".")[0][-6:]
        print(f"Built-in {name.title()} client installed (…{tail}) → {OUT}")


if __name__ == "__main__":
    main()
