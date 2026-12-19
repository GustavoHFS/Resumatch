"""Mocked tests (zero real network) for Groq, OpenRouter, GitHub Models, failover, and retrocompatibility."""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
from sqlmodel import Session

from app.adapters.llm.providers import (
    LlmAdapterError,
    build_llm_adapter,
)
from app.core.config import AppSettings
from app.main import create_app
from app.services.resume_service import ResumeGenerateRequest, generate_ai_resume_draft


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


@pytest.fixture(autouse=True)
def _fast_sleep(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    async def _no_sleep(_seconds: float) -> None:
        return None

    monkeypatch.setattr(asyncio, "sleep", _no_sleep)


def _openai_ok(content_obj: dict | str, model: str = "openai/gpt-oss-20b") -> httpx.Response:
    content = content_obj if isinstance(content_obj, str) else json.dumps(content_obj, ensure_ascii=False)
    return httpx.Response(
        200,
        json={
            "id": "chatcmpl-test",
            "model": model,
            "choices": [{"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 120, "completion_tokens": 80, "total_tokens": 200},
        },
    )


def _sample_resume_json() -> dict:
    return {
        "target_role": "Desenvolvedor Backend Júnior",
        "section_order": ["summary", "experience", "education", "projects", "courses", "skills", "languages"],
        "summary": "S" * 520,  # Intentionally > 420 chars to verify concise_summary truncation
        "experiences": [
            {
                "id": "exp_1",
                "role": "Estagiário de TI",
                "company": "[[EMP_1]]",
                "period": "2024 – 2025",
                "description": "",
                "highlights": ["Automação de rotinas em Python e SQL."],
            }
        ],
        "courses": [],
        "projects": [],
        "skill_groups": [{"id": "sk_1", "label": "Backend", "items": ["Python", "FastAPI", "SQL"]}],
        "languages": [{"id": "lng_1", "language": "Inglês", "proficiency": "Intermediário"}],
    }


@pytest.mark.anyio
@pytest.mark.parametrize("gemini_failure", [429, 500, 502, 503, 504, "timeout", 404])
async def test_failover_from_gemini_to_configured_groq_only(tmp_path: Path, gemini_failure) -> None:
    visited_hosts: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        visited_hosts.append(req.url.host)
        if req.url.host == "generativelanguage.googleapis.com":
            if gemini_failure == "timeout":
                raise httpx.ReadTimeout("simulated timeout", request=req)
            return httpx.Response(gemini_failure, json={"error": {"message": "Gemini indisponível"}})
        if req.url.host == "api.groq.com":
            assert req.headers.get("authorization") == "Bearer mock-groq-key-123456"
            return _openai_ok({"ok": True})
        raise AssertionError(f"Unexpected host called: {req.url.host}")

    settings = AppSettings(
        data_dir=tmp_path,
        gemini_api_key="mock-gemini-key-123456",
        groq_api_key="mock-groq-key-123456",
        openrouter_api_key="",  # Not configured -> must NOT be called
        github_models_api_key="",  # Not configured -> must NOT be called
        llm_timeout_seconds=1.0,
        llm_total_timeout_seconds=5.0,
    )
    adapter = build_llm_adapter(settings, httpx.MockTransport(handler))
    result = await adapter.extract_profile_from_text("Perfil fictício.")
    assert result.provider == "groq"
    assert result.data == {"ok": True}
    assert "api.groq.com" in visited_hosts
    assert "openrouter.ai" not in visited_hosts
    assert "models.github.ai" not in visited_hosts


@pytest.mark.anyio
@pytest.mark.parametrize("auth_status", [401, 403])
async def test_invalid_key_401_403_does_not_failover_and_reports_ptbr(tmp_path: Path, auth_status: int) -> None:
    visited_hosts: list[str] = []
    secret_key = "mock-gemini-secret-999999"

    def handler(req: httpx.Request) -> httpx.Response:
        visited_hosts.append(req.url.host)
        return httpx.Response(auth_status, json={"error": {"message": f"Invalid key {secret_key}"}})

    settings = AppSettings(
        data_dir=tmp_path,
        gemini_api_key=secret_key,
        groq_api_key="mock-groq-key-123456",
    )
    adapter = build_llm_adapter(settings, httpx.MockTransport(handler))
    with pytest.raises(LlmAdapterError) as exc_info:
        await adapter.extract_profile_from_text("Texto fictício.")

    msg = str(exc_info.value)
    assert visited_hosts == ["generativelanguage.googleapis.com"]
    assert f"HTTP {auth_status}" in msg
    assert secret_key not in msg


@pytest.mark.anyio
async def test_all_providers_fail_lists_reason_per_provider(tmp_path: Path) -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.host == "generativelanguage.googleapis.com":
            return httpx.Response(429, json={"error": {"message": "Cota Gemini esgotada"}})
        if req.url.host == "api.groq.com":
            return httpx.Response(503, json={"error": {"message": "Groq sobrecarregado"}})
        if req.url.host == "openrouter.ai":
            raise httpx.ConnectError("Falha de conexão simulada", request=req)
        return httpx.Response(500, json={"error": {"message": "Erro interno"}})

    settings = AppSettings(
        data_dir=tmp_path,
        gemini_api_key="mock-gemini-key-123456",
        groq_api_key="mock-groq-key-123456",
        openrouter_api_key="mock-openrouter-key-123456",
        llm_timeout_seconds=1.0,
        llm_total_timeout_seconds=5.0,
    )
    adapter = build_llm_adapter(settings, httpx.MockTransport(handler))
    with pytest.raises(LlmAdapterError) as exc_info:
        await adapter.extract_profile_from_text("Texto fictício.")

    msg = str(exc_info.value)
    assert "Google Gemini" in msg
    assert "Groq" in msg
    assert "OpenRouter" in msg
    assert "Cota Gemini esgotada" in msg
    assert "Groq sobrecarregado" in msg


@pytest.mark.anyio
async def test_response_format_400_retries_without_response_format_and_extracts_json(tmp_path: Path) -> None:
    bodies: list[dict] = []

    def handler(req: httpx.Request) -> httpx.Response:
        payload = json.loads(req.content.decode("utf-8"))
        bodies.append(payload)
        if "response_format" in payload:
            return httpx.Response(400, json={"error": {"message": "response_format is not supported"}})
        return _openai_ok('Aqui está o JSON solicitado:\n```json\n{"full_name": "Candidato Teste"}\n```')

    settings = AppSettings(
        data_dir=tmp_path,
        primary_llm_provider="openrouter",
        openrouter_api_key="mock-openrouter-key-123456",
    )
    adapter = build_llm_adapter(settings, httpx.MockTransport(handler))
    res = await adapter.extract_profile_from_text("Texto fictício.")
    assert res.provider == "openrouter"
    assert res.data == {"full_name": "Candidato Teste"}
    assert len(bodies) == 2
    assert "response_format" in bodies[0]
    assert "response_format" not in bodies[1]


@pytest.mark.anyio
async def test_openai_compatible_model_404_fallback_and_github_models_endpoint(tmp_path: Path) -> None:
    models_called: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        assert req.url.host == "models.github.ai"
        assert req.url.path == "/inference/chat/completions"
        payload = json.loads(req.content.decode("utf-8"))
        models_called.append(payload["model"])
        if payload["model"] == "openai/gpt-4o-mini":
            return httpx.Response(404, json={"error": {"message": "Model not found"}})
        return _openai_ok({"ok": True}, model=payload["model"])

    settings = AppSettings(
        data_dir=tmp_path,
        primary_llm_provider="github",
        github_models_api_key="mock-github-token-123456",
    )
    adapter = build_llm_adapter(settings, httpx.MockTransport(handler))
    res = await adapter.extract_profile_from_text("Texto fictício.")
    assert res.provider == "github"
    assert res.model == "openai/gpt-4o"
    assert models_called == ["openai/gpt-4o-mini", "openai/gpt-4o"]


@pytest.mark.anyio
async def test_pii_stripper_and_identical_pipeline_for_alternative_provider(tmp_path: Path) -> None:
    examples_dir = Path(__file__).resolve().parent / "fixtures" / "demo_examples"
    settings = AppSettings(
        data_dir=tmp_path,
        examples_dir=examples_dir,
        primary_llm_provider="groq",
        groq_api_key="mock-groq-key-123456",
    )
    captured_payloads: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        captured_payloads.append(req.content.decode("utf-8"))
        return _openai_ok(_sample_resume_json())

    app = create_app(settings, llm_transport=httpx.MockTransport(handler))
    async with app.router.lifespan_context(app):
        with Session(app.state.engine) as session:
            out = await generate_ai_resume_draft(
                session=session,
                settings=settings,
                req=ResumeGenerateRequest(
                    job_title="Pessoa Desenvolvedora Python Júnior",
                    job_description="Requisitos: Python, FastAPI e SQL.",
                    max_pages=1,
                ),
                llm_transport=httpx.MockTransport(handler),
            )

    assert out["provider"] == "groq"
    assert len(out["draft"]["summary"]) <= 420
    # Education comes from MasterProfile, never invented by LLM, and has no subtitle/details
    assert len(out["draft"]["education"]) >= 1
    assert "details" not in out["draft"]["education"][0] or not out["draft"]["education"][0].get("details")
    # Verify PII from demo master_profile was stripped before sending to Groq
    sent = captured_payloads[0]
    profile_json = json.loads(settings.profile_path.read_text(encoding="utf-8"))
    assert profile_json["header"]["email"] not in sent
    assert profile_json["header"]["phone"] not in sent


@pytest.mark.anyio
async def test_retrocompatibility_and_masked_api_endpoints(tmp_path: Path) -> None:
    # Legacy llm_settings.json with only Gemini fields
    config_dir = tmp_path / "config"
    config_dir.mkdir(parents=True, exist_ok=True)
    legacy_gem_key = "mock-legacy-gemini-key-7890"
    (config_dir / "llm_settings.json").write_text(
        json.dumps({"gemini_api_key": legacy_gem_key, "gemini_model": "gemini-2.5-flash"}),
        encoding="utf-8",
    )

    groq_key = "mock-groq-key-abcdef1234"

    def mock_transport(req: httpx.Request) -> httpx.Response:
        if req.url.host == "api.groq.com" and req.url.path == "/openai/v1/models":
            if req.headers.get("authorization") == f"Bearer {groq_key}":
                return httpx.Response(200, json={"data": [{"id": "openai/gpt-oss-20b"}]})
            return httpx.Response(401, json={"error": {"message": "Unauthorized"}})
        return httpx.Response(404)

    settings = AppSettings(data_dir=tmp_path)
    app = create_app(settings, llm_transport=httpx.MockTransport(mock_transport))
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8000"
        ) as client:
            cfg = await client.get("/api/config/llm")
            assert cfg.status_code == 200
            body = cfg.json()
            assert body["connected"] is True
            assert body["primary_provider"] == "gemini"
            assert body["providers"]["gemini"]["configured"] is True
            assert legacy_gem_key not in cfg.text

            # Connect Groq
            conn = await client.post(
                "/api/config/llm/provider/groq/connect",
                json={"api_key": groq_key},
            )
            assert conn.status_code == 200
            assert groq_key not in conn.text
            assert conn.json()["llm"]["providers"]["groq"]["configured"] is True
            assert conn.json()["llm"]["providers"]["groq"]["masked_key"] == "mock...1234"

            # Set primary provider to Groq
            prim = await client.put("/api/config/llm/primary", json={"provider": "groq"})
            assert prim.status_code == 200
            assert prim.json()["llm"]["primary_provider"] == "groq"

            # Disconnect Groq resets primary back to gemini
            disc = await client.delete("/api/config/llm/provider/groq")
            assert disc.status_code == 200
            assert disc.json()["llm"]["providers"]["groq"]["configured"] is False
            assert disc.json()["llm"]["primary_provider"] == "gemini"
