"""macOS: secrets live in a private file (no keychain pop-ups); secrets of older builds are copied once."""

import json
import stat

from brain2.accounts import secrets as secrets_mod
from brain2.accounts.secrets import SERVICE, VAULT, FileSecrets


class FakeKeyring:
    """A keyring backend that counts every read (each read of a real keychain item may prompt)."""

    def __init__(self, items=None):
        self.items = dict(items or {})
        self.reads = []

    def get_keyring(self):
        return self

    def get_password(self, service, key):
        assert service == SERVICE
        self.reads.append(key)
        return self.items.get(key)

    def set_password(self, service, key, value):
        self.items[key] = value

    def delete_password(self, service, key):
        self.items.pop(key, None)


def test_file_is_private_and_never_touches_the_keychain(tmp_path):
    kr = FakeKeyring()
    s = FileSecrets(tmp_path / "secrets.json", legacy=kr)
    s.set("account:a1", "tok")
    assert s.get("account:a1") == "tok" and s.has("account:a1")
    assert stat.S_IMODE((tmp_path / "secrets.json").stat().st_mode) == 0o600
    assert kr.reads == []


def test_older_keychain_secrets_are_copied_once_then_never_read(tmp_path):
    kr = FakeKeyring({"echo:e1:api_key": "k1", VAULT: json.dumps({"account:a1": "tok"})})
    s = FileSecrets(tmp_path / "secrets.json", legacy=kr)
    s.migrate(["echo:e1:api_key", "account:a1", "account:a2"])
    assert s.get("echo:e1:api_key") == "k1" and s.get("account:a1") == "tok" and s.get("account:a2") is None
    assert kr.items == {}  # old items removed from the keychain

    kr.reads.clear()
    again = FileSecrets(tmp_path / "secrets.json", legacy=kr)  # next app run
    again.migrate(["echo:e1:api_key", "account:a1", "account:a2"])
    assert again.get("account:a1") == "tok"
    assert kr.reads == []


def test_values_already_in_the_file_win_over_the_keychain(tmp_path):
    kr = FakeKeyring({"account:a1": "old"})
    s = FileSecrets(tmp_path / "secrets.json", legacy=kr)
    s.set("account:a1", "new")
    s.migrate(["account:a1"])
    assert s.get("account:a1") == "new"


def test_macos_defaults_to_the_private_file(tmp_path, monkeypatch):
    monkeypatch.delenv("BRAIN2_SECRETS", raising=False)
    monkeypatch.setattr(secrets_mod.sys, "platform", "darwin")
    s = secrets_mod.default_secrets(tmp_path)
    assert isinstance(s, FileSecrets) and s.path == tmp_path / "secrets.json"
    assert s.keeps_passphrases  # commit signing can remember the SSH passphrase (no prompt on every sync)
    assert not FileSecrets(tmp_path / "x.json").keeps_passphrases  # the no-keychain fallback still refuses
