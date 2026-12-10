"""Keychain access only when a secret's value is needed; one item on macOS; one-time move of older items."""

import json

from brain2.accounts.secrets import SERVICE, VAULT, KeyringSecrets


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


def store(tmp_path, kr, single=True):
    return KeyringSecrets(index=tmp_path / "secrets-index.json", single=single, backend=kr)


def test_new_install_never_reads_for_existence_checks(tmp_path):
    kr = FakeKeyring()
    s = store(tmp_path, kr)
    s.migrate(["echo:e1:api_key", "account:a1"])  # nothing stored anywhere: no prompt can happen
    kr.reads.clear()
    assert s.has("echo:e1:api_key") is False and s.get("account:a1") is None
    assert kr.reads == []


def test_single_item_holds_every_secret_and_is_read_once(tmp_path):
    kr = FakeKeyring()
    s = store(tmp_path, kr)
    s.migrate([])
    s.set("echo:e1:api_key", "k1")
    s.set("account:a1", "tok")
    assert set(json.loads(kr.items[VAULT])) == {"echo:e1:api_key", "account:a1"}
    assert list(kr.items) == [VAULT]

    fresh = store(tmp_path, kr)  # next app run
    kr.reads.clear()
    assert fresh.has("echo:e1:api_key") and fresh.has("account:a1")  # from the index: no keychain access
    assert kr.reads == []
    assert fresh.get("echo:e1:api_key") == "k1" and fresh.get("account:a1") == "tok"
    assert kr.reads == [VAULT]  # one read for both values


def test_items_of_older_builds_are_moved_once(tmp_path):
    kr = FakeKeyring({"echo:e1:api_key": "old-key", "provider:google:client_secret": "sec"})
    s = store(tmp_path, kr)
    s.migrate(["echo:e1:api_key", "provider:google:client_secret", "account:gone"])
    assert VAULT in kr.items and "echo:e1:api_key" not in kr.items and "provider:google:client_secret" not in kr.items
    assert s.get("echo:e1:api_key") == "old-key"

    fresh = store(tmp_path, kr)
    kr.reads.clear()
    assert fresh.has("provider:google:client_secret") and not fresh.has("account:gone")
    assert kr.reads == []
    fresh.migrate(["echo:e1:api_key"])  # already done: no reads
    assert kr.reads == []


def test_delete_updates_item_and_index(tmp_path):
    kr = FakeKeyring()
    s = store(tmp_path, kr)
    s.migrate([])
    s.set("ssh-passphrase:/k", "p")
    s.delete("ssh-passphrase:/k")
    assert json.loads(kr.items[VAULT]) == {}
    assert store(tmp_path, kr).has("ssh-passphrase:/k") is False


def test_per_item_mode_for_windows_and_linux(tmp_path):
    kr = FakeKeyring()
    s = store(tmp_path, kr, single=False)
    s.migrate([])
    s.set("account:a1", "tok")
    assert kr.items == {"account:a1": "tok"}
    kr.reads.clear()
    assert store(tmp_path, kr, single=False).has("account:a1") and kr.reads == []
