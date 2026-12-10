"""Update a doc (doc.update): each action, frontmatter, nested headings, create_if_missing, runs from a workflow."""

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import service as W
from brain2.workflows import updatedoc as U


@pytest.fixture
def env(tmp_path):
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    root = tmp_path / "notes"
    root.mkdir()
    with TestClient(app) as c:
        c.wf = app.state.workflows
        c.vault = c.post("/api/vaults", json={"name": "Notes", "path": str(root)}).json()
        c.root = root
        yield c


def make(env, data, name="Updater"):
    nodes = [{"id": "t", "type": "trigger.manual"},
             {"id": "u", "type": "doc.update", "data": {"vault_id": env.vault["id"], **data}}]
    r = env.post("/api/workflows", json={"name": name, "nodes": nodes, "edges": [{"source": "t", "target": "u"}]})
    assert r.status_code == 201, r.text
    return r.json()


def run(env, wf, payload="hello"):
    return env.wf.start(wf["id"], payload=payload, wait=True)


def step(r, nid="u"):
    return next(s for s in r["steps"] if s["node_id"] == nid)


FM = "---\ntitle: Daily\ntags: [log]\n---\n"
NOTE = FM + """# Day

Intro text.

## Tasks

- one
- two

### Sub

sub text

## Log

old log

# Next top
end
"""


# ---------------------------------------------------------------- the registry
def test_doc_update_is_a_do_node():
    assert W.category("doc.update") == "do" and "doc.update" not in W.RESERVED_TYPES


# ---------------------------------------------------------------- model
def test_normalize_fills_defaults():
    d = U.normalize({"vault_id": "v", "path": "/Daily\\x.md/"})
    assert d == {"vault_id": "v", "path": "Daily/x.md", "action": "append", "heading": "", "content": "{{input}}",
                 "create_if_missing": True, "spacing": "paragraph", "if_heading_missing": "add"}
    assert U.normalize(dict(d)) == d
    for data, msg in [({"action": "merge"}, "Pick what to do"), ({"path": "../x.md"}, r"\.\."), ({"heading": "a\nb"}, "one line"),
                      ({"create_if_missing": "yes"}, "on or off"), ({"spacing": "x"}, "Spacing"),
                      ({"if_heading_missing": "x"}, "heading is missing"), ({"content": 3}, "text"),
                      ({"content": "x" * (U.MAX_CONTENT + 1)}, "at most")]:
        with pytest.raises(U.UpdateDocError, match=msg):
            U.normalize(data)


def test_note_paths():
    assert U.note_path("Daily/2026-12-08") == "Daily/2026-12-08.md"
    assert U.note_path("/Daily/Meet 16:45.md") == "Daily/Meet 16-45.md"
    assert U.note_path("notes.txt") == "notes.txt"
    with pytest.raises(U.UpdateDocError, match="above"):
        U.note_path("a/../../x.md")
    with pytest.raises(U.UpdateDocError, match="Pick the note"):
        U.note_path(" / ")


def test_headings_skip_code_fences_and_match_levels():
    lines = ["# A", "```", "## Fake", "```", "## B", "~~~~", "# not", "~~~", "~~~~", "### C ##"]
    assert U.headings(lines) == [(0, 1, "A"), (4, 2, "B"), (9, 3, "C")]
    assert U.parse_heading("## Log") == (2, "Log") and U.parse_heading(" Log ") == (None, "Log")
    assert U.parse_heading("### Done ###") == (3, "Done")
    assert U.find_section(lines, "b") == (4, 10)
    assert U.find_section(lines, "# B") is None and U.find_section(lines, "Fake") is None


# ---------------------------------------------------------------- one test per action
def test_append_keeps_everything_and_adds_at_the_end():
    assert U.apply(NOTE, "append", "NEW") == NOTE + "\nNEW\n"
    assert U.apply("a\n\n\n", "append", "\n\nb\n\n") == "a\n\nb\n"
    assert U.apply("- one\n", "append", "- two", spacing="line") == "- one\n- two\n"
    assert U.apply(FM, "append", "x") == FM + "x\n"  # only frontmatter: content right below it
    assert U.apply("a", "append", "") == "a" and U.apply("a", "insert_after_heading", " ", heading="X") == "a"


def test_prepend_keeps_the_frontmatter_first():
    out = U.apply(NOTE, "prepend", "TOP")
    assert out == FM + "TOP\n\n" + NOTE[len(FM):]
    assert U.apply("body\n", "prepend", "TOP") == "TOP\n\nbody\n"
    assert U.apply(FM + "\n\nbody\n", "prepend", "- a", spacing="line") == FM + "- a\nbody\n"
    assert U.apply("", "prepend", "x") == "x\n"


def test_replace_all_keeps_the_frontmatter_unless_the_content_has_one():
    assert U.apply(NOTE, "replace_all", "Fresh") == FM + "Fresh\n"
    assert U.apply(NOTE, "replace_all", "---\ntitle: New\n---\nFresh") == "---\ntitle: New\n---\nFresh\n"
    assert U.apply("plain\n", "replace_all", "x") == "x\n"
    assert U.apply(NOTE, "replace_all", "") == FM


def test_replace_section_stops_at_the_same_or_a_higher_level():
    out = U.apply(NOTE, "replace_section", "- done", heading="## Tasks")
    # Tasks' section included its ### Sub; it ends at ## Log.
    assert out == FM + "# Day\n\nIntro text.\n\n## Tasks\n\n- done\n\n## Log\n\nold log\n\n# Next top\nend\n"
    # A level-1 section runs to the next level-1 heading, nested ones included.
    out = U.apply(NOTE, "replace_section", "only", heading="Day")
    assert out == FM + "# Day\n\nonly\n\n# Next top\nend\n"
    # The last section runs to the end.
    assert U.apply(NOTE, "replace_section", "fin", heading="next top").endswith("# Next top\n\nfin\n")
    # A sub-section alone.
    out = U.apply(NOTE, "replace_section", "new sub", heading="### Sub")
    assert "### Sub\n\nnew sub\n\n## Log\n" in out and "sub text" not in out
    # Empty content clears the section, the heading stays.
    assert "## Log\n\n# Next top" in U.apply(NOTE, "replace_section", "", heading="Log")


def test_insert_after_heading_goes_above_the_section_text():
    out = U.apply(NOTE, "insert_after_heading", "- zero", heading="Tasks")
    assert "## Tasks\n\n- zero\n\n- one\n- two\n" in out
    out = U.apply(NOTE, "insert_after_heading", "- zero", heading="Tasks", spacing="line")
    assert "## Tasks\n\n- zero\n- one\n- two\n" in out
    # An empty section followed by a heading keeps a blank line before it.
    assert U.apply("## A\n## B\n", "insert_after_heading", "x", heading="A") == "## A\n\nx\n\n## B\n"
    assert U.apply("## A\n## B\n", "insert_after_heading", "x", heading="A", spacing="line") == "## A\nx\n\n## B\n"
    assert out.startswith(FM)


def test_missing_heading_is_added_or_stops():
    assert U.apply("text\n", "replace_section", "c", heading="Log") == "text\n\n## Log\n\nc\n"
    assert U.apply("text\n", "insert_after_heading", "c", heading="### Log") == "text\n\n### Log\n\nc\n"
    with pytest.raises(U.UpdateDocError, match="no heading"):
        U.apply("text\n", "replace_section", "c", heading="Log", if_heading_missing="fail")
    with pytest.raises(U.UpdateDocError, match="Give the heading"):
        U.apply("text\n", "replace_section", "c", heading=" ")


def test_line_endings_and_bom_are_kept():
    old = "﻿---\r\na: 1\r\n---\r\nbody\r\n"
    assert U.apply(old, "prepend", "top") == "﻿---\r\na: 1\r\n---\r\ntop\r\n\r\nbody\r\n"
    assert U.apply("## A\r\nx\r\n", "append", "y\nz") == "## A\r\nx\r\n\r\ny\r\nz\r\n"


def test_created_text():
    assert U.created_text("append", "{x}") == "{x}\n"
    assert U.created_text("replace_section", "c", "Log") == "## Log\n\nc\n"
    assert U.created_text("insert_after_heading", "c", "# Top") == "# Top\n\nc\n"


def test_decode_refuses_binary():
    with pytest.raises(U.UpdateDocError, match="text"):
        U.decode(b"\x89PNG\x00\x00")
    with pytest.raises(U.UpdateDocError, match="UTF-8"):
        U.decode(b"\xff\xfe a")


# ---------------------------------------------------------------- running it from a workflow
@pytest.mark.parametrize("action,heading,expect", [
    ("append", "", NOTE + "\nhello\n"),
    ("prepend", "", FM + "hello\n\n" + NOTE[len(FM):]),
    ("replace_all", "", FM + "hello\n"),
    ("replace_section", "## Log", NOTE.replace("old log", "hello")),
    ("insert_after_heading", "Log", NOTE.replace("## Log\n\nold log", "## Log\n\nhello\n\nold log")),
])
def test_each_action_from_a_workflow(env, action, heading, expect):
    (env.root / "Daily").mkdir()
    (env.root / "Daily" / "Today.md").write_text(NOTE, encoding="utf-8", newline="")
    wf = make(env, {"path": "Daily/Today", "action": action, "heading": heading})
    r = run(env, wf)
    assert r["status"] == "done", r
    s = step(r)
    assert s["output"] == "Daily/Today.md" and s["path"] == "Daily/Today.md" and s["written"] == "updated"
    assert s["action"] == action and s["vault_id"] == env.vault["id"]
    assert (env.root / "Daily" / "Today.md").read_bytes().decode() == expect


def test_daily_note_section_with_templates(env):
    from datetime import date
    today = date.today().isoformat()
    (env.root / "Daily").mkdir()
    (env.root / "Daily" / f"{today}.md").write_text("# Today\n\n## Summary\n\nTBD\n\n## Notes\n\nkeep\n")
    nodes = [{"id": "t", "type": "trigger.manual"},
             {"id": "u", "type": "doc.update", "data": {"vault_id": env.vault["id"], "path": "Daily/{{date}}",
                                                       "action": "replace_section", "heading": "Summary",
                                                       "content": "Got: {{input}}"}},
             {"id": "w", "type": "vault.write", "data": {"vault_id": env.vault["id"], "name": "Echo",
                                                         "content": "{{node.u.path}}", "if_exists": "overwrite"}}]
    wf = env.post("/api/workflows", json={"name": "Daily", "nodes": nodes, "edges": [
        {"source": "t", "target": "u"}, {"source": "u", "target": "w"}]}).json()
    r = run(env, wf, "a sunny day")
    assert r["status"] == "done", r
    assert (env.root / "Daily" / f"{today}.md").read_text() == "# Today\n\n## Summary\n\nGot: a sunny day\n\n## Notes\n\nkeep\n"
    assert (env.root / "Echo.md").read_text() == f"Daily/{today}.md"


def test_missing_note_follows_create_if_missing(env):
    wf = make(env, {"path": "New/Made", "action": "insert_after_heading", "heading": "Inbox"})
    r = run(env, wf)
    assert r["status"] == "done" and step(r)["written"] == "created"
    assert (env.root / "New" / "Made.md").read_text() == "## Inbox\n\nhello\n"
    wf = make(env, {"path": "Nope", "create_if_missing": False}, name="No create")
    r = run(env, wf)
    assert r["status"] == "error" and "doesn't exist" in step(r)["error"]
    assert not (env.root / "Nope.md").exists()


def test_missing_heading_fail_stops_the_run(env):
    (env.root / "N.md").write_text("plain\n")
    wf = make(env, {"path": "N.md", "action": "replace_section", "heading": "Log", "if_heading_missing": "fail"})
    r = run(env, wf)
    assert r["status"] == "error" and "no heading" in step(r)["error"]
    assert (env.root / "N.md").read_text() == "plain\n"


def test_unchanged_note_is_not_rewritten(env):
    (env.root / "N.md").write_text("a\n")
    before = (env.root / "N.md").stat().st_mtime_ns
    wf = make(env, {"path": "N.md", "content": ""})
    r = run(env, wf)
    assert r["status"] == "done" and step(r)["written"] == "unchanged"
    assert (env.root / "N.md").stat().st_mtime_ns == before


def test_bad_targets_fail_cleanly(env):
    (env.root / "Dir.md").mkdir()
    (env.root / "bin.md").write_bytes(b"\x00\x01")
    for path, msg in [("Dir.md", "folder"), ("bin.md", "text"), ("", "Pick the note")]:
        wf = make(env, {"path": path}, name=f"bad {path}")
        r = run(env, wf)
        assert r["status"] == "error" and msg in step(r)["error"], (path, step(r))
    assert (env.root / "bin.md").read_bytes() == b"\x00\x01"
    wf = make(env, {"path": "x.md", "action": "replace_section", "heading": ""}, name="no heading")
    r = run(env, wf)
    assert r["status"] == "error" and "heading" in step(r)["error"]


def test_save_rejects_bad_data(env):
    nodes = [{"id": "u", "type": "doc.update", "data": {"action": "merge"}}]
    r = env.post("/api/workflows", json={"name": "Bad", "nodes": nodes})
    assert r.status_code == 400 and "Update a doc" in r.json()["detail"]
    ok = env.post("/api/workflows", json={"name": "Fresh", "nodes": [{"id": "u", "type": "doc.update"}]})
    assert ok.status_code == 201
    assert ok.json()["nodes"][0]["data"]["action"] == "append"
