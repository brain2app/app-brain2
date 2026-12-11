"""Commits signed with a passphrase-protected SSH key, without asking for the passphrase every sync.

The passphrase is kept in the OS keychain (macOS Keychain, Windows Credential Manager, Secret
Service on Linux) — never in a file. When git signs a commit, BRAIN2 points ``gpg.ssh.program``
at a tiny wrapper that runs the real ``ssh-keygen`` with ``SSH_ASKPASS`` set to ``brain2
askpass``, which reads the passphrase back from the keychain. Works the same on all three
systems (Windows through Git for Windows' sh, which runs ``#!/bin/sh`` scripts).

On macOS the passphrase can also live in the Keychain through ``ssh-add
--apple-use-keychain``; :func:`load_macos_keychain` loads those keys into the agent first.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path
from typing import Any

from .accounts.secrets import FileSecrets, SecretStore
from .gitcli import GitError, git, login_env, run, which

IS_WINDOWS = sys.platform == "win32"


class SigningError(Exception):
    pass


def secret_key(private: str) -> str:
    return f"ssh-passphrase:{private}"


def _sh_path(p: str | Path) -> str:
    """A path usable inside a #!/bin/sh script (Git for Windows' sh understands C:/x/y)."""
    return str(p).replace("\\", "/")


def _sq(text: str) -> str:
    return "'" + text.replace("'", "'\"'\"'") + "'"


def _config(cwd: Path, key: str) -> str:
    return git(cwd, "config", "--get", key, check=False).strip()


def _private_for(signingkey: str) -> Path | None:
    """The private key file behind git's user.signingkey (a .pub path, a private path, or key::…)."""
    if not signingkey:
        return None
    ssh_dir = Path.home() / ".ssh"
    if signingkey.startswith("key::") or signingkey.startswith("ssh-"):
        blob = signingkey.removeprefix("key::").split()[:2]
        for pub in ssh_dir.glob("*.pub"):
            try:
                if pub.read_text("utf-8").split()[:2] == blob:
                    return pub.with_suffix("")
            except OSError:
                continue
        return None
    path = Path(os.path.expanduser(signingkey))
    private = path.with_suffix("") if path.suffix == ".pub" else path
    return private if private.is_file() else None


def ssh_keygen(cwd: Path) -> str:
    """The ssh-keygen git uses for signing (Git for Windows ships its own next to git)."""
    configured = _config(cwd, "gpg.ssh.program")
    if configured:
        return configured
    if IS_WINDOWS:
        try:
            exec_path = Path(run(["git", "--exec-path"], check=False).strip())
            for cand in (exec_path.parents[2] / "usr" / "bin" / "ssh-keygen.exe",):
                if cand.is_file():
                    return str(cand)
        except (GitError, IndexError):
            pass
    return which("ssh-keygen") or "ssh-keygen"


def _encrypted(private: Path, keygen: str) -> bool:
    try:
        p = subprocess.run([keygen, "-y", "-P", "", "-f", str(private)], capture_output=True, timeout=10,
                           stdin=subprocess.DEVNULL, env=login_env())
        return p.returncode != 0
    except (OSError, subprocess.SubprocessError):
        return True


def load_macos_keychain() -> None:
    """Load keys whose passphrase is stored in the macOS Keychain into the agent (no prompt)."""
    if sys.platform != "darwin":
        return
    try:
        subprocess.run(["/usr/bin/ssh-add", "-q", "--apple-load-keychain"], capture_output=True, timeout=10,
                       stdin=subprocess.DEVNULL, env=login_env())
    except (OSError, subprocess.SubprocessError):
        pass


def askpass_argv() -> list[str]:
    """How to run ``brain2 askpass`` from a shell script (frozen desktop build or Python install)."""
    if getattr(sys, "frozen", False):
        return [sys.executable, "askpass"]
    return [sys.executable, "-m", "brain2", "askpass"]


class SigningKeys:
    def __init__(self, secrets: SecretStore, config_dir: Path):
        self.secrets = secrets
        self.dir = config_dir / "ssh"

    # ---------------------------------------------------------------- state
    def _key(self, cwd: Path | None = None) -> tuple[bool, Path | None, str]:
        cwd = cwd or Path.home()
        enabled = _config(cwd, "commit.gpgsign").lower() == "true" and _config(cwd, "gpg.format") == "ssh"
        return enabled, _private_for(_config(cwd, "user.signingkey")) if enabled else None, ssh_keygen(cwd)

    def info(self, cwd: Path | None = None) -> dict[str, Any]:
        enabled, private, keygen = self._key(cwd)
        encrypted = bool(private) and _encrypted(private, keygen)
        return {
            "enabled": enabled,
            "key": str(private) if private else None,
            "encrypted": encrypted,
            "remembered": bool(private) and self.secrets.has(secret_key(str(private))),
            "store": self.secrets.label,
            "supported": not isinstance(self.secrets, FileSecrets),
        }

    def secret_keys(self) -> list[str]:
        """The signing key's passphrase entry, if git signs with an SSH key (index migration)."""
        _, private, _ = self._key()
        return [secret_key(str(private))] if private else []

    # ---------------------------------------------------------------- passphrase
    def remember(self, passphrase: str) -> dict[str, Any]:
        if isinstance(self.secrets, FileSecrets):
            raise SigningError("No system keychain is available, so BRAIN2 won't store the passphrase.")
        enabled, private, keygen = self._key()
        if not enabled or not private:
            raise SigningError("Git isn't set up to sign commits with an SSH key.")
        if not self._check(private, keygen, passphrase):
            raise SigningError("That passphrase doesn't unlock the key.")
        self.secrets.set(secret_key(str(private)), passphrase)
        return self.info()

    def forget(self) -> dict[str, Any]:
        _, private, _ = self._key()
        if private:
            self.secrets.delete(secret_key(str(private)))
        return self.info()

    def _check(self, private: Path, keygen: str, passphrase: str) -> bool:
        """Unlock the key through the same askpass route git will use (no passphrase on a command line)."""
        self.dir.mkdir(parents=True, exist_ok=True)
        probe = self.dir / "check-askpass.sh"
        probe.write_text('#!/bin/sh\nprintf \'%s\\n\' "$BRAIN2_CHECK_PASS"\n', "utf-8")
        probe.chmod(0o700)
        env = {**login_env(), "SSH_ASKPASS": _sh_path(probe), "SSH_ASKPASS_REQUIRE": "force",
               "DISPLAY": os.environ.get("DISPLAY") or ":0", "BRAIN2_CHECK_PASS": passphrase}
        argv = [keygen, "-y", "-f", str(private)]
        try:
            p = subprocess.run(argv, capture_output=True, timeout=15, stdin=subprocess.DEVNULL, env=env)
            return p.returncode == 0
        except (OSError, subprocess.SubprocessError):
            return False
        finally:
            probe.unlink(missing_ok=True)

    # ---------------------------------------------------------------- git
    def git_args(self, cwd: Path) -> list[str]:
        """Extra ``git -c`` options for commands that may sign (commit, merge, rebase)."""
        load_macos_keychain()
        enabled, private, keygen = self._key(cwd)
        if not enabled or not private or not self.secrets.has(secret_key(str(private))):
            return []
        self.dir.mkdir(parents=True, exist_ok=True)
        askpass = self.dir / "askpass.sh"
        askpass.write_text("#!/bin/sh\nexec " + " ".join(_sq(_sh_path(a)) for a in askpass_argv()) + ' "$@"\n', "utf-8")
        askpass.chmod(0o700)
        wrapper = self.dir / "ssh-keygen-askpass.sh"
        wrapper.write_text(
            "#!/bin/sh\n# Written by BRAIN2: sign with ssh-keygen, the passphrase comes from the system keychain.\n"
            f"export SSH_ASKPASS={_sq(_sh_path(askpass))} SSH_ASKPASS_REQUIRE=force"
            f" BRAIN2_ASKPASS_KEY={_sq(str(private))}\n"
            f'[ -n "$DISPLAY" ] || export DISPLAY=:0\n'
            f"exec {_sq(_sh_path(keygen))} \"$@\"\n", "utf-8")
        wrapper.chmod(0o700)
        return ["-c", f"gpg.ssh.program={_sh_path(wrapper)}"]


def askpass_main(secrets: SecretStore) -> int:
    """Entry point of ``brain2 askpass``: print the stored passphrase for $BRAIN2_ASKPASS_KEY."""
    key = os.environ.get("BRAIN2_ASKPASS_KEY", "")
    value = secrets.get(secret_key(key)) if key else None
    if not value:
        return 1
    sys.stdout.write(value + "\n")
    return 0
