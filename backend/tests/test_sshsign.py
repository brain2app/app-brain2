"""Signed commits with a passphrase-protected SSH key: the passphrase comes from the keychain, no prompt."""

import shutil
import subprocess
import sys

import pytest

from brain2 import gitcli, sshsign
from brain2.accounts.secrets import FileSecrets
from brain2.gitcli import git

pytestmark = pytest.mark.skipif(sys.platform == "win32" or not shutil.which("ssh-keygen"), reason="needs OpenSSH")


class Store(FileSecrets):
    label = "test keychain"


@pytest.fixture
def env(tmp_path, monkeypatch):
    home = tmp_path / "home"
    (home / ".ssh").mkdir(parents=True)
    key = home / ".ssh" / "id_ed25519"
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "s3cret pass", "-f", str(key), "-C", "t"], check=True)
    cfg = tmp_path / "cfg"
    gitconfig = home / ".gitconfig"
    gitconfig.write_text(f"[user]\n\tname = T\n\temail = t@example.com\n\tsigningkey = {key}.pub\n"
                         "[commit]\n\tgpgsign = true\n[gpg]\n\tformat = ssh\n")
    for k, v in {"HOME": str(home), "GIT_CONFIG_GLOBAL": str(gitconfig), "GIT_CONFIG_NOSYSTEM": "1",
                 "BRAIN2_SECRETS": "file", "BRAIN2_CONFIG_DIR": str(cfg), "SSH_AUTH_SOCK": ""}.items():
        monkeypatch.setenv(k, v)
    monkeypatch.setenv("BRAIN2_NO_LOGIN_ENV", "1")
    monkeypatch.setattr(gitcli, "_env", None)
    monkeypatch.setattr(sshsign, "FileSecrets", type("NoFileSecrets", (), {}))  # allow the file store in tests
    monkeypatch.setattr(sshsign.Path, "home", staticmethod(lambda: home))
    yield sshsign.SigningKeys(Store(cfg / "secrets.json"), cfg), key, tmp_path
    gitcli._env = None


def test_info_remember_and_forget(env):
    signing, key, _ = env
    info = signing.info()
    assert info["enabled"] and info["key"] == str(key) and info["encrypted"] and not info["remembered"]
    with pytest.raises(sshsign.SigningError, match="doesn't unlock"):
        signing.remember("wrong")
    assert signing.remember("s3cret pass")["remembered"]
    assert signing.forget()["remembered"] is False


def test_signed_commit_without_prompt(env):
    signing, _, tmp = env
    repo = tmp / "repo"
    repo.mkdir()
    git(repo, "init", "-q", "-b", "main")
    (repo / "a.md").write_text("hi")
    git(repo, "add", "a.md")
    assert signing.git_args(repo) == []  # nothing remembered: git keeps its normal prompt
    signing.remember("s3cret pass")
    args = signing.git_args(repo)
    assert args[0] == "-c" and args[1].startswith("gpg.ssh.program=")
    git(repo, *args, "commit", "-q", "-m", "signed")
    assert "-----BEGIN SSH SIGNATURE-----" in git(repo, "cat-file", "-p", "HEAD")
