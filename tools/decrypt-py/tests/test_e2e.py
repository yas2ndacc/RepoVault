"""End-to-end: decrypt a vault written by the TypeScript app (fixture from
apps/web/test/cross-compat-fixture.test.ts with RV_FIXTURE_OUT set). Skipped without it."""

import hashlib
import json
import os
from pathlib import Path

import pytest

from repovault_decrypt.cli import main

FIX = os.environ.get("RV_FIXTURE_OUT")
pytestmark = pytest.mark.skipif(not FIX, reason="set RV_FIXTURE_OUT (see CI cross-compat job)")


def run(tmp_path, monkeypatch, *extra, recovery=False):
    exp = json.loads((Path(FIX) / "expected.json").read_text("utf-8"))
    env = "REPOVAULT_RECOVERY_KEY" if recovery else "REPOVAULT_PASSPHRASE"
    monkeypatch.setenv(env, exp["recoveryKey"] if recovery else exp["passphrase"])
    out = tmp_path / "out"
    args = ["--vault", str(Path(FIX) / "repovault-index"), "--data", *[str(Path(FIX) / r) for r in exp["dataRepos"]], "--out", str(out), *extra]
    if recovery:
        args.append("--recovery-key")
    return exp, out, main(args)


def restored(out):
    m = json.loads((out / "manifest.json").read_text("utf-8"))
    return m, {f["name"]: hashlib.sha256((out / f["path"]).read_bytes()).hexdigest() for f in m["files"]}


def test_restores_everything_written_by_the_app(tmp_path, monkeypatch):
    exp, out, code = run(tmp_path, monkeypatch)
    assert code == 0
    m, got = restored(out)
    want = {f["name"]: f["sha256"] for f in exp["files"] if not f["inTrash"]}
    assert got == want
    photo = next(f for f in m["files"] if f["name"] == exp["favorite"])
    assert photo["favorite"] is True and photo["albums"] == [exp["album"]]
    assert photo["path"].startswith("files/2023/05/")


def test_recovery_key_and_trash(tmp_path, monkeypatch):
    exp, out, code = run(tmp_path, monkeypatch, "--include-trash", recovery=True)
    assert code == 0
    _, got = restored(out)
    assert got == {f["name"]: f["sha256"] for f in exp["files"]}


def test_wrong_passphrase_exit_code(tmp_path, monkeypatch):
    monkeypatch.setenv("REPOVAULT_PASSPHRASE", "wrong")
    exp = json.loads((Path(FIX) / "expected.json").read_text("utf-8"))
    code = main(["--vault", str(Path(FIX) / "repovault-index"), "--data", *[str(Path(FIX) / r) for r in exp["dataRepos"]], "--out", str(tmp_path / "o")])
    assert code == 2
