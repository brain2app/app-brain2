"""Repos listed in a vault's explorer: choose them, read their tree, move files across."""

import subprocess

from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config


def sh(cwd, *args):
    subprocess.run(list(args), cwd=cwd, check=True, capture_output=True)


def test_vault_repos_tree_and_transfer(tmp_path):
    repo = tmp_path / "code"
    (repo / "docs").mkdir(parents=True)
    (repo / "docs" / "guide.md").write_text("# Guide\n")
    (repo / "build").mkdir()
    (repo / "build" / "out.bin").write_text("x")
    (repo / ".gitignore").write_text("build/\n")
    sh(repo, "git", "init", "-q", "-b", "main")
    sh(repo, "git", "add", ".")
    sh(repo, "git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-qm", "init")
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    with TestClient(app) as c:
        vid = c.post("/api/vaults", json={"name": "V"}).json()["id"]
        rid = c.post("/api/repos/locate", json={"path": str(repo)}).json()["id"]
        assert c.get(f"/api/vaults/{vid}/repos/{rid}/tree").status_code == 404  # not shown yet
        assert c.put(f"/api/vaults/{vid}/repos", json={"repo_ids": [rid, rid]}).json() == [rid]
        assert c.get(f"/api/vaults/{vid}/repos").json() == [rid]

        tree = c.get(f"/api/vaults/{vid}/repos/{rid}/tree").json()
        names = [n["name"] for n in tree["children"]]
        assert "docs" in names and "build" not in names and ".gitignore" in names

        # vault -> repo
        c.post(f"/api/vaults/{vid}/file", json={"folder": "", "name": "Note.md", "content": "hi"})
        r = c.post(f"/api/vaults/{vid}/repos/transfer", json={"paths": ["Note.md"], "dst_repo": rid, "folder": "docs"})
        assert r.status_code == 200, r.text
        assert (repo / "docs" / "Note.md").read_text() == "hi"
        assert not any(f["path"] == "Note.md" for f in c.get(f"/api/vaults/{vid}/files").json())

        # repo -> vault (a folder), and the vault indexes it
        r = c.post(f"/api/vaults/{vid}/repos/transfer", json={"paths": ["docs"], "src_repo": rid})
        assert r.status_code == 200, r.text
        paths = {f["path"] for f in c.get(f"/api/vaults/{vid}/files").json()}
        assert {"docs/guide.md", "docs/Note.md"} <= paths and not (repo / "docs").exists()

        # conflicts and internals are refused; nothing is ever written into the vault's git
        (repo / "docs").mkdir()
        assert c.post(f"/api/vaults/{vid}/repos/transfer", json={"paths": ["docs"], "dst_repo": rid}).status_code == 409
        assert c.post(f"/api/vaults/{vid}/repos/transfer", json={"paths": [".git"], "src_repo": rid}).status_code == 400
        assert c.put(f"/api/vaults/{vid}/repos", json={"repo_ids": ["nope"]}).status_code == 404
        assert c.put(f"/api/vaults/{vid}/repos", json={"repo_ids": []}).json() == []
