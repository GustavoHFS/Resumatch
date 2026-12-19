"""Tests for Chromium app-mode launcher, external link safety, and heartbeat lifecycle."""

from __future__ import annotations

import sys
from pathlib import Path

import httpx
import pytest

from app.api import routes
from app.core.config import AppSettings
from app.main import create_app
from scripts import build_launcher_exe, start_app


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


@pytest.mark.anyio
async def test_open_external_endpoint_allows_https_and_uses_webbrowser(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    opened: list[str] = []

    def fake_open(url: str, new: int = 0) -> bool:
        opened.append(url)
        return True

    monkeypatch.setattr(routes.webbrowser, "open", fake_open)
    app = create_app(AppSettings(
        data_dir=tmp_path,
        examples_dir=Path(__file__).resolve().parents[2] / "examples",
    ))
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            response = await client.post(
                "/api/system/open-external",
                json={"url": "https://example.com/vaga?id=1"},
            )
            assert response.status_code == 200
            assert response.json()["status"] == "opened"
            assert opened == ["https://example.com/vaga?id=1"]


@pytest.mark.anyio
@pytest.mark.parametrize(
    "bad_url",
    [
        "file:///C:/Windows/System32/calc.exe",
        "javascript:alert(1)",
        "ftp://example.com/arquivo",
        "http://localhost:8000",
        "http://127.0.0.1:8000",
        "http://10.0.0.1",
        "http://192.168.1.10",
        "http://172.16.0.10",
        "http://169.254.169.254/latest/meta-data",
        "http://[::1]:8000",
        "http://0.0.0.0",
        "http://intranet",
        "http://servidor.local",
        "http://user:pass@example.com",
        "not-a-url",
    ],
)
async def test_open_external_endpoint_rejects_unsafe_urls(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, bad_url: str
) -> None:
    opened: list[str] = []
    monkeypatch.setattr(routes.webbrowser, "open", lambda url, new=0: opened.append(url) or True)
    app = create_app(AppSettings(
        data_dir=tmp_path,
        examples_dir=Path(__file__).resolve().parents[2] / "examples",
    ))
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            response = await client.post("/api/system/open-external", json={"url": bad_url})
            assert response.status_code == 400
            assert opened == []


def test_launcher_source_uses_chromium_app_mode_and_heartbeat() -> None:
    source = build_launcher_exe.CSHARP_SOURCE
    assert "msedge.exe" in source
    assert "chrome.exe" in source
    assert "brave.exe" in source
    assert r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths" in source
    assert "--app=" in source
    assert "--user-data-dir=" in source
    assert '"Resumatch", "window_profile"' in source
    assert "--no-first-run" in source
    assert "--no-default-browser-check" in source
    assert "--window-size=1280,760" in source
    assert "MonitorViaHeartbeatUntilClosed" in source
    # Lifecycle must not be tied to browser process exit: no WaitForExit on the opened window process.
    assert "OpenAppWindow" in source
    # Basic C# 5 compatibility guardrails.
    assert "$" + '"' not in source
    assert "=>" not in source
    assert "?." not in source
    assert "nameof(" not in source


def test_start_app_window_command_and_default_browser_fallback(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[list[str]] = []
    opened_default: list[str] = []

    monkeypatch.setattr(start_app, "_find_chromium_browser", lambda: r"C:\Edge\msedge.exe")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    monkeypatch.setattr(
        start_app.subprocess,
        "Popen",
        lambda args, **kwargs: calls.append(args) or object(),
    )
    start_app._open_app_window("http://127.0.0.1:8000")
    assert len(calls) == 1
    args = calls[0]
    assert args[0] == r"C:\Edge\msedge.exe"
    assert "--app=http://127.0.0.1:8000/" in args
    assert any("--user-data-dir=" in a and "Resumatch" in a and "window_profile" in a for a in args)
    assert "--no-first-run" in args
    assert "--no-default-browser-check" in args
    assert "--window-size=1280,760" in args

    monkeypatch.setattr(start_app, "_find_chromium_browser", lambda: None)
    monkeypatch.setattr(start_app.webbrowser, "open", lambda url: opened_default.append(url) or True)
    start_app._open_app_window("http://127.0.0.1:8000")
    assert opened_default == ["http://127.0.0.1:8000/"]


def test_launcher_cs_source_compiles_on_windows_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    if sys.platform != "win32":
        pytest.skip("csc.exe compilation is Windows-only")
    csc = next((p for p in build_launcher_exe.CSC_CANDIDATES if p.is_file()), None)
    if csc is None:
        pytest.skip("csc.exe not available")
    monkeypatch.setattr(build_launcher_exe, "OUTPUT_EXE", tmp_path / "Resumatch.exe")
    assert build_launcher_exe.build_exe().read_bytes().startswith(b"MZ")
