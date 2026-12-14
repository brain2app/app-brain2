"""Secret storage: the OS keychain (macOS Keychain, Windows Credential Manager, Secret Service on Linux).

Falls back to a private JSON file in the BRAIN2 home (mode 0600) when no keychain is available.
Secrets never go into the SQLite database or the API responses.

The keychain is opened only when a secret's value is needed (signing a commit, calling an API, renewing a
sign-in). Whether a secret exists is answered by a small index file next to the config (key names only,
never values), so listing echoes, connectors or the signing key never asks the user for keychain access.
On macOS every secret lives in one keychain item, read once per run: at most one keychain prompt.

macOS installs use the private file instead of the keychain: the app is not signed by a stable Apple identity,
so the keychain asked for access after every update. Secrets an older build kept in the keychain are copied
into the file once and removed from the keychain. ``BRAIN2_SECRETS=keychain`` keeps the keychain on macOS.
"""

from __future__ import annotations

import json
import os
import sys
import threading
from pathlib import Path

SERVICE = "BRAIN2"


class SecretStore:
    def get(self, key: str) -> str | None:  # pragma: no cover - interface
        raise NotImplementedError

    def set(self, key: str, value: str) -> None:  # pragma: no cover - interface
        raise NotImplementedError

    def delete(self, key: str) -> None:  # pragma: no cover - interface
        raise NotImplementedError

    def has(self, key: str) -> bool:
        """Whether a value is stored for ``key``; stores backed by the keychain answer without opening it."""
        return self.get(key) is not None

    def migrate(self, keys: list[str]) -> None:
        """One-time move of secrets stored by older builds (no-op unless the store needs it)."""

    label = "secret store"
    # Whether the SSH signing passphrase may be kept here (not in the fallback file of a machine without keychain).
    keeps_passphrases = True

    def get_json(self, key: str) -> dict | None:
        raw = self.get(key)
        try:
            return json.loads(raw) if raw else None
        except ValueError:
            return None

    def set_json(self, key: str, value: dict) -> None:
        self.set(key, json.dumps(value))


class MemorySecrets(SecretStore):
    label = "memory (tests)"

    def __init__(self) -> None:
        self._d: dict[str, str] = {}

    def get(self, key):
        return self._d.get(key)

    def set(self, key, value):
        self._d[key] = value

    def delete(self, key):
        self._d.pop(key, None)


class FileSecrets(SecretStore):
    """A JSON file readable only by the user (mode 0600). ``legacy``: a keyring backend whose BRAIN2 items
    (left by older builds) ``migrate`` copies into the file once."""

    label = "private file"
    keeps_passphrases = False

    def __init__(self, path: Path, legacy=None, chosen: bool = False) -> None:
        self.path = path
        self.legacy = legacy
        # ``chosen``: the store of choice (macOS), not the fallback of a machine without a keychain.
        if chosen:
            self.keeps_passphrases = True
        self._lock = threading.Lock()

    def _load(self) -> dict[str, str]:
        try:
            return json.loads(self.path.read_text("utf-8"))
        except (OSError, ValueError):
            return {}

    def _save(self, data: dict[str, str]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data), "utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        tmp.replace(self.path)

    def get(self, key):
        with self._lock:
            return self._load().get(key)

    def set(self, key, value):
        with self._lock:
            d = self._load()
            d[key] = value
            self._save(d)

    def delete(self, key):
        with self._lock:
            d = self._load()
            if d.pop(key, None) is not None:
                self._save(d)

    def migrate(self, keys: list[str]) -> None:
        """Once: copy the keychain items of older builds into the file, then delete them from the keychain.
        Reading those old items may prompt one last time; afterwards the keychain is never opened."""
        done = self.path.with_name(self.path.name + ".imported")
        if self.legacy is None or done.exists():
            return
        found: dict[str, str] = {}

        def take(name: str) -> str | None:
            try:
                value = self.legacy.get_password(SERVICE, name)
            except Exception:  # noqa: BLE001 - unreadable (denied, no keychain) means nothing to copy
                return None
            if value is not None:
                try:
                    self.legacy.delete_password(SERVICE, name)
                except Exception:  # noqa: BLE001
                    pass
            return value

        raw = take(VAULT)  # the single item of the previous macOS build
        try:
            data = json.loads(raw) if raw else {}
        except ValueError:
            data = {}
        if isinstance(data, dict):
            found.update({k: v for k, v in data.items() if isinstance(v, str)})
        for key in keys:  # one item per secret (older builds)
            if key not in found:
                value = take(key)
                if value is not None:
                    found[key] = value
        with self._lock:
            d = self._load()
            merged = {**found, **d}  # values already in the file win
            if merged != d:
                self._save(merged)
        done.parent.mkdir(parents=True, exist_ok=True)
        done.write_text("1", "utf-8")


class KeyIndex:
    """Names of the secrets in the keychain (never values), so existence checks don't open the keychain.
    ``complete`` is false until secrets of older builds were moved (see ``KeyringSecrets.migrate``)."""

    def __init__(self, path: Path) -> None:
        self.path = path
        try:
            data = json.loads(path.read_text("utf-8"))
        except (OSError, ValueError):
            data = {}
        self.keys: set[str] = set(data.get("keys") or []) if isinstance(data, dict) else set()
        self.complete = bool(isinstance(data, dict) and data.get("complete"))

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"complete": self.complete, "keys": sorted(self.keys)}), "utf-8")
        tmp.replace(self.path)

    def add(self, key: str) -> None:
        if key not in self.keys:
            self.keys.add(key)
            self.save()

    def discard(self, key: str) -> None:
        if key in self.keys:
            self.keys.discard(key)
            self.save()


VAULT = "vault"  # the keychain item (account name) that holds every secret on macOS


class KeyringSecrets(SecretStore):
    """The OS keychain. On macOS all secrets share one item (``single=True``): one prompt at most per run,
    instead of one per secret after every update of an app that is not signed by a stable identity.
    Windows and Linux keep one item per secret (Credential Manager limits the size of an item)."""

    def __init__(self, index: Path | None = None, single: bool | None = None, backend=None) -> None:
        if backend is None:
            import keyring as backend
        self._k = backend
        name = type(backend.get_keyring()).__module__
        self.label = ("macOS Keychain" if "macOS" in name else "Windows Credential Manager" if "Windows" in name
                      else "system keyring")
        self.single = ("macOS" in name) if single is None else single
        self.index = KeyIndex(index) if index else None
        self._lock = threading.RLock()
        self._vault: dict[str, str] | None = None

    # ------------------------------------------------------------ one item (macOS)
    def _load(self) -> dict[str, str]:
        if self._vault is None:
            raw = self._k.get_password(SERVICE, VAULT)
            try:
                data = json.loads(raw) if raw else {}
            except ValueError:
                data = {}
            self._vault = {k: v for k, v in data.items() if isinstance(v, str)} if isinstance(data, dict) else {}
        return self._vault

    def _store(self) -> None:
        self._k.set_password(SERVICE, VAULT, json.dumps(self._vault or {}))

    def _legacy(self, key: str) -> str | None:
        """A secret an older build stored as its own item: moved into the single item, the old one deleted."""
        try:
            value = self._k.get_password(SERVICE, key)
        except Exception:  # noqa: BLE001 - unreadable means absent
            return None
        if value is not None:
            self._load()[key] = value
            self._store()
            try:
                self._k.delete_password(SERVICE, key)
            except Exception:  # noqa: BLE001
                pass
        return value

    # ------------------------------------------------------------ store API
    def _known_absent(self, key: str) -> bool:
        return self.index is not None and self.index.complete and key not in self.index.keys

    def has(self, key):
        if self.index is not None and key in self.index.keys:
            return True
        if self._known_absent(key):
            return False
        return self.get(key) is not None

    def get(self, key):
        with self._lock:
            if self._known_absent(key):
                return None  # never stored: no keychain access at all
            if self.single:
                value = self._load().get(key)
                if value is None and not (self.index and self.index.complete):
                    value = self._legacy(key)
            else:
                value = self._k.get_password(SERVICE, key)
            if value is not None and self.index is not None:
                self.index.add(key)
            return value

    def set(self, key, value):
        with self._lock:
            if self.single:
                self._load()[key] = value
                self._store()
            else:
                self._k.set_password(SERVICE, key, value)
            if self.index is not None:
                self.index.add(key)

    def delete(self, key):
        with self._lock:
            try:
                if self.single:
                    if key in self._load():
                        del self._vault[key]
                        self._store()
                else:
                    self._k.delete_password(SERVICE, key)
            except Exception:
                pass
            if self.index is not None:
                self.index.discard(key)

    def migrate(self, keys: list[str]) -> None:
        """Once per install: learn which of ``keys`` (every secret name the app could have stored) exist,
        moving them into the single item on macOS. Afterwards the index is complete and existence checks
        never open the keychain. A store with nothing in it is marked complete without prompting."""
        if self.index is None or self.index.complete:
            return
        with self._lock:
            for key in keys:
                try:
                    self.get(key)
                except Exception:  # noqa: BLE001 - a key that can't be read is treated as absent
                    pass
            self.index.complete = True
            self.index.save()


def default_secrets(home: Path) -> SecretStore:
    mode = os.environ.get("BRAIN2_SECRETS", "")
    if mode == "memory":
        return MemorySecrets()
    if sys.platform == "darwin" and mode != "keychain":
        try:
            import keyring

            legacy = keyring
        except Exception:  # noqa: BLE001
            legacy = None
        return FileSecrets(home / "secrets.json", legacy=legacy, chosen=True)
    if mode != "file":
        try:
            import keyring
            from keyring.backends import fail

            if not isinstance(keyring.get_keyring(), fail.Keyring):
                return KeyringSecrets(index=home / "secrets-index.json")
        except Exception:
            pass
    return FileSecrets(home / "secrets.json")
