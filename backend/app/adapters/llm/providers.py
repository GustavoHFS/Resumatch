"""Exclusive Google Gemini async adapter (`GeminiAdapter`) via lightweight `httpx`.

- Zero heavy vendor SDKs; uses OS truststore TLS, header-only secret hygiene (`x-goog-api-key`),
   and bounded retry/fallback across Flash Lite, Flash and compatible discovered models.
- Supports real-time zero-cost key validation (`validate_connection`), block-aware Base Resume
  extraction (`extract_profile_from_text`), and tailored resume generation (`generate_tailored_resume`).
"""

from __future__ import annotations

import asyncio
import json
import re
import ssl
import time
from dataclasses import dataclass
from typing import Any, Callable, Literal, Protocol

import httpx
import truststore
from pydantic import Field

from app.adapters.llm.pii_stripper import SanitizedResumeGenInput
from app.core.config import (
    AppSettings,
    DEFAULT_GEMINI_MODELS,
    DEFAULT_GITHUB_MODELS,
    DEFAULT_GROQ_MODELS,
    DEFAULT_OPENROUTER_MODELS,
)
from app.models.profile_schema import StrictModel

ProviderName = Literal["gemini", "groq", "openrouter", "github"]

PROVIDER_ORDER: tuple[ProviderName, ...] = ("gemini", "groq", "openrouter", "github")
PROVIDER_DISPLAY_NAMES: dict[ProviderName, str] = {
    "gemini": "Google Gemini",
    "groq": "Groq",
    "openrouter": "OpenRouter",
    "github": "GitHub Models",
}


class LlmAdapterError(RuntimeError):
    """Safe error raised on LLM transport, quota, auth, or schema failures (zero secret leakage)."""

    def __init__(
        self,
        message: str,
        *,
        provider: str | None = None,
        status_code: int | None = None,
        failoverable: bool = False,
    ) -> None:
        super().__init__(message)
        self.provider = provider
        self.status_code = status_code
        self.failoverable = failoverable


class TokenUsage(StrictModel):
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0


class LlmJsonCallResult(StrictModel):
    provider: ProviderName = "gemini"
    model: str
    data: dict[str, Any] = Field(default_factory=dict)
    token_usage: TokenUsage


class LLMPort(Protocol):
    provider_name: ProviderName
    model_name: str

    async def validate_connection(self) -> str:
        ...

    async def generate_tailored_resume(
        self, sanitized: SanitizedResumeGenInput
    ) -> LlmJsonCallResult:
        ...

    async def extract_profile_from_text(self, masked_text: str) -> LlmJsonCallResult:
        ...


RESUME_GENERATION_JSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "target_role": {"type": "string"},
        "section_order": {
            "type": "array",
            "items": {"type": "string"},
        },
        "summary": {"type": "string", "maxLength": 420},
        "experiences": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "role": {"type": "string"},
                    "company": {"type": "string"},
                    "period": {"type": "string"},
                    "description": {"type": "string"},
                    "highlights": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["id", "role", "company", "period", "highlights"],
            },
        },
        "courses": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "title": {"type": "string"},
                    "institution": {"type": "string"},
                    "workload": {"type": "string"},
                    "completion_date": {"type": "string"},
                    "description": {"type": "string"},
                },
                "required": ["id", "title", "institution", "workload", "completion_date"],
            },
        },
        "projects": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "name": {"type": "string"},
                    "url": {"type": "string"},
                    "description": {"type": "string"},
                    "highlights": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["id", "name", "description"],
            },
        },
        "skill_groups": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "label": {"type": "string"},
                    "items": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["id", "label", "items"],
            },
        },
        "languages": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "language": {"type": "string"},
                    "proficiency": {"type": "string"},
                },
                "required": ["id", "language", "proficiency"],
            },
        },
    },
    "required": [
        "target_role",
        "section_order",
        "summary",
        "experiences",
        "courses",
        "projects",
        "skill_groups",
        "languages",
    ],
}

PROFILE_EXTRACT_JSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "full_name": {"type": "string"},
        "city": {"type": "string"},
        "state": {"type": "string"},
        "summary": {"type": "string"},
        "experiences": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "role": {"type": "string"},
                    "company": {"type": "string"},
                    "period": {"type": "string"},
                    "location": {"type": "string"},
                    "description": {"type": "string"},
                },
                "required": ["role", "company", "period", "description"],
            },
        },
        "education": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "degree": {"type": "string"},
                    "institution": {"type": "string"},
                    "period": {"type": "string"},
                    "details": {"type": "string"},
                },
                "required": ["degree", "institution", "period", "details"],
            },
        },
        "courses": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "institution": {"type": "string"},
                    "workload": {"type": "string"},
                    "completion_date": {"type": "string"},
                    "description": {"type": "string"},
                },
                "required": ["title", "institution", "workload", "completion_date", "description"],
            },
        },
        "projects": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "url": {"type": "string"},
                    "description": {"type": "string"},
                },
                "required": ["name", "description"],
            },
        },
        "skills": {"type": "array", "items": {"type": "string"}},
        "languages": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "language": {"type": "string"},
                    "proficiency": {"type": "string"},
                },
                "required": ["language", "proficiency"],
            },
        },
    },
    "required": [
        "full_name",
        "summary",
        "experiences",
        "education",
        "courses",
        "projects",
        "skills",
        "languages",
    ],
}


def build_resume_generation_prompts(sanitized: SanitizedResumeGenInput) -> tuple[str, str]:
    exp_count = len(sanitized.experiences)
    if sanitized.max_pages == 1:
        if exp_count <= 2:
            density_rule = (
                "DENSIDADE INTELIGENTE (PERFIL JÚNIOR / TRANSIÇÃO COM 1–2 EXPERIÊNCIAS): "
                "Extraia apenas `highlights` reais e concretos suportados pela descrição da experiência "
                "(tipicamente de 2 a 6 bullets, sem inventar ou inflar fatos para preencher espaço), "
                "preservando TODAS as frentes transferíveis do candidato (ex.: atendimento/suporte, administração de acessos, infraestrutura/redes, automação, planilhas/relatórios, dados ou código) "
                "conectadas à vaga, além de incluir todas as formações, cursos relevantes e de 3 a 5 grupos em `skill_groups`."
            )
        else:
            density_rule = (
                "ORÇAMENTO DE 1 PÁGINA A4: selecione de 3 a 5 `highlights` de maior impacto por experiência e priorize os cursos, projetos e competências mais aderentes."
            )
    else:
        density_rule = (
            "ATÉ 2 PÁGINAS A4 PERMITIDAS: apresente histórico detalhado com `highlights` completos, projetos, cursos e certificações relevantes."
        )

    system_prompt = (
        "Você é um Estrategista Sênior de Currículos e Sistemas ATS no Brasil (Gupy, Inhire, Empregare, Greenhouse, Workday).\n"
        "Com base no Currículo Base completo do candidato e nos dados da vaga-alvo, monte um rascunho de currículo personalizado em JSON.\n"
        "REGRAS ESTRITAS DE FIDELIDADE, ESPELHAMENTO ATS E ESTILO:\n"
        "1. ESTRUTURA E ORDENAÇÃO: defina `target_role` alinhado ao cargo da vaga (fiel ao nível real do candidato) e ordene `section_order` "
        "(valores válidos: 'summary', 'experience', 'education', 'projects', 'courses', 'skills', 'languages') colocando os pontos mais fortes primeiro. "
        "Agrupe as competências reais do candidato em 3 a 5 `skill_groups` claros (`{id, label, items}`).\n"
        "2. ESPELHAMENTO TERMINOLÓGICO EXATO PARA ATS (SEM INVENÇÃO): quando a vaga pedir um termo equivalente a algo que JÁ CONSTA no Currículo Base "
        "(ex.: perfil cita 'chamados / Help Desk' e a vaga pede 'Service Desk / atendimento de tickets'; perfil cita 'planilhas de orçamento' e a vaga pede 'controle em Excel'), "
        "use a terminologia exata da vaga nos `highlights`, no `summary` e em `skill_groups`. JAMAIS invente ferramentas, linguagens, empresas, cargos, certificações ou números inexistentes.\n"
        "3. TRANSFORMAÇÃO DE EXPERIÊNCIAS E DATAS LIMPAS: converta o texto livre (`description`) de cada experiência em `highlights` objetivos iniciados por substantivo ou verbo de ação concreto "
        "(deixando `description` como `\"\"` quando preencher `highlights`). Padronize `period` em formato limpo PT-BR (ex.: `Mar/2024 – Set/2024` ou `Jul/2026 – Dez/2028`), sem colar regime de contratação se poluir a data.\n"
        "4. PROIBIÇÃO DE CLICHÊS DE IA: é ESTRITAMENTE PROIBIDO usar expressões vazias ou robóticas como 'altamente motivado', 'apaixonado por tecnologia', "
        "'proativo e dinâmico', 'sinergia', 'focado em resultados', 'mentalidade ágil', 'busca incessante' ou elogios genéricos sem fato concreto.\n"
        "5. PRIVACIDADE E PLACEHOLDERS: preserve todos os tokens `[[EMP_1]]`, `[[INST_1]]`, `[[URL_1]]` EXATAMENTE como recebidos "
        "(em `company`, repasse `company_token` literalmente; em `institution`, repasse `institution_token` literalmente).\n"
        f"6. {density_rule}\n"
        "7. RESUMO PROFISSIONAL: um único parágrafo curto, de 3 a 4 linhas reais em A4, "
        "no máximo 420 caracteres. Condense formação principal, prática relevante e valor específico para a vaga. "
        "Não copie o resumo longo da base nem repita listas de ferramentas já presentes nas competências.\n"
        "8. FORMAÇÃO ACADÊMICA: a formação acadêmica é preservada na ordem recebida e sem descrições, ementas ou notas (details deve ser vazio); "
        "não inclua `education` no JSON de saída, pois é herdada diretamente do perfil base.\n"
        "9. Escreva 100% em Português do Brasil (pt-BR) natural, direto e técnico.\n"
        "Retorne APENAS JSON válido seguindo o schema solicitado."
    )
    user_json = json.dumps(sanitized.model_dump(mode="json"), ensure_ascii=False)
    return system_prompt, user_json


def build_profile_extraction_prompts(masked_text: str) -> tuple[str, str]:
    system_prompt = (
        "Você é um extrator especialista de currículos brasileiros. Analise o documento por BLOCOS VISUAIS E SEMÂNTICOS de linhas próximas, nunca preenchendo campos às cegas.\n"
        "REGRAS OBRIGATÓRIAS DE AGRUPAMENTO:\n"
        "1. FORMAÇÃO (`education`): identifique cada bloco completo vinculando Grau + Instituição + Período no MESMO registro.\n"
        "   - Reconheça graus como `Graduação em...`, `Bacharelado`, `Tecnólogo`, `Licenciatura`, `Curso Técnico em...`, `Especialização`, incluindo status como `- Em andamento`.\n"
        "   - Reconheça siglas e instituições brasileiras como `UNICAP`, `UNINTER`, `UNINASSAU`, `UFPE`, `UFRPE`, `IFPE`, `ETEMAC`, `SENAI`, `SENAC`, `FIAP`, `Universidade`, `Centro Universitário`, `Faculdade`, `Escola Técnica`, preservando complementos como `(via Embarque Digital)` em `details` ou junto à instituição.\n"
        "   - Capture períodos completos como `Início: Jul/2026 · Previsão de conclusão: Dez/2028`, `Concluído em Dez/2025` ou `MM/AAAA` em `period`.\n"
        "2. EXPERIÊNCIAS (`experiences`): agrupe Cargo (`role`), Empresa (`company`), Vínculo/Período (`period`) e consolide integralmente todas as atividades daquela função num único texto corrido coeso em `description`.\n"
        "3. CURSOS E CERTIFICAÇÕES (`courses`): separe corretamente `title` (Título), `institution` (Instituição), `workload` (Carga Horária em horas, ex: `40 horas`), `completion_date` (Conclusão, ex: `2026` ou `Out/2026`) e `description` (descrição prática ou conteúdo).\n"
        "4. PROJETOS (`projects`): extraia apenas `name`, `url` (se houver) e `description`.\n"
        "5. Preserve todos os placeholders `[[EMAIL_1]]`, `[[PHONE_1]]` ou `[[URL_1]]` literalmente e não invente fatos ausentes no texto."
    )
    return system_prompt, masked_text[:60000]


def _make_http_client(
    timeout_seconds: float,
    transport: httpx.AsyncBaseTransport | None = None,
) -> httpx.AsyncClient:
    timeout = httpx.Timeout(timeout_seconds, connect=min(5.0, timeout_seconds))
    if transport is not None:
        return httpx.AsyncClient(transport=transport, timeout=timeout, follow_redirects=False)
    ssl_ctx = truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    return httpx.AsyncClient(verify=ssl_ctx, timeout=timeout, follow_redirects=False)


def _extract_balanced_json_object(text: str) -> str | None:
    start = text.find("{")
    if start == -1:
        return None
    depth = 0
    in_string = False
    escaped = False
    for idx in range(start, len(text)):
        ch = text[idx]
        if in_string:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
        else:
            if ch == '"':
                in_string = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    return text[start : idx + 1]
    return None


def _parse_json_dict(raw_text: str, provider_label: str = "Google") -> dict[str, Any]:
    cleaned = raw_text.strip()
    if cleaned.startswith("```"):
        lines = [ln for ln in cleaned.splitlines() if not ln.strip().startswith("```")]
        cleaned = "\n".join(lines).strip()
    for candidate in (cleaned, _extract_balanced_json_object(cleaned) or ""):
        if not candidate:
            continue
        try:
            parsed = json.loads(candidate)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            continue
    raise LlmAdapterError(f"A resposta da IA ({provider_label}) veio em formato inesperado. Tente novamente.")


class GeminiAdapter:
    provider_name: ProviderName = "gemini"

    def __init__(
        self,
        api_key: str,
        model: str = "gemini-2.5-flash-lite",
        fallback_model: str = "gemini-2.5-flash",
        timeout_seconds: float = 8.0,
        transport: httpx.AsyncBaseTransport | None = None,
        on_model_selected: Callable[[str], None] | None = None,
        total_timeout_seconds: float = 55.0,
        sleep: Callable[[float], Any] | None = None,
    ) -> None:
        if not api_key.strip():
            raise LlmAdapterError(
                "Conecte sua chave gratuita do Google para gerar currículos personalizados."
            )
        self._api_key = api_key.strip()
        self.model_name = model
        self._fallback_model = fallback_model
        self._timeout = timeout_seconds
        self._transport = transport
        self._on_model_selected = on_model_selected
        self._total_timeout = min(55.0, total_timeout_seconds)
        self._sleep = sleep
        self._without_thinking: set[str] = set()

    @staticmethod
    def _valid_model(model: str) -> bool:
        return bool(re.fullmatch(r"gemini-[A-Za-z0-9._-]+", model)) and not any(
            variant in model.lower() for variant in
            ("embedding", "imagen", "veo", "tts", "robotics", "computer-use")
        )

    def _models_to_try(self) -> list[str]:
        return [model for model in dict.fromkeys([
            self.model_name, *DEFAULT_GEMINI_MODELS, self._fallback_model,
        ]) if self._valid_model(model)]

    async def _discover_models(self, client: httpx.AsyncClient) -> list[str]:
        """Read the model catalog without exposing credentials in URLs or logs."""
        try:
            response = await client.get("https://generativelanguage.googleapis.com/v1beta/models",
                                        headers={"x-goog-api-key": self._api_key})
            if response.status_code != 200:
                return []
            models = response.json().get("models", [])
            return list(dict.fromkeys(
                item["name"].removeprefix("models/") for item in models
                if isinstance(item, dict) and isinstance(item.get("name"), str)
                and self._valid_model(item["name"].removeprefix("models/"))
                and "generateContent" in (item.get("supportedGenerationMethods") or [])
            ))[:8]
        except (httpx.HTTPError, ValueError, AttributeError, TypeError):
            return []

    def _remember_model(self, model: str) -> None:
        self.model_name = model
        if self._on_model_selected is not None:
            self._on_model_selected(model)

    def _google_error(self, response: httpx.Response) -> LlmAdapterError:
        try:
            payload = response.json()
            message = payload.get("error", {}).get("message", "")
        except (ValueError, AttributeError, TypeError):
            message = ""
        if not isinstance(message, str):
            message = ""
        safe = message.replace(self._api_key, "[CHAVE OCULTA]").strip()[:500]
        suffix = f" Detalhes do Google: {safe}" if safe else ""
        return LlmAdapterError(
            f"Não foi possível acessar o Google (HTTP {response.status_code}).{suffix}",
            provider="gemini",
            status_code=response.status_code,
            failoverable=response.status_code in {404, 429} or 500 <= response.status_code <= 599,
        )

    async def validate_connection(self) -> str:
        """Validates the Google AI Studio key in real time with zero token cost."""
        models_to_try = self._models_to_try()
        async with _make_http_client(min(8.0, self._timeout), self._transport) as client:
            for candidate_model in models_to_try:
                url = f"https://generativelanguage.googleapis.com/v1beta/models/{candidate_model}"
                try:
                    res = await client.get(url, headers={"x-goog-api-key": self._api_key})
                except httpx.HTTPError as exc:
                    raise LlmAdapterError(
                        f"Não foi possível conectar ao Google no momento ({type(exc).__name__})."
                    ) from exc

                if res.status_code == 200:
                    self._remember_model(candidate_model)
                    return candidate_model
                if res.status_code in {400, 401, 403}:
                    raise self._google_error(res)

            discovered = await self._discover_models(client)
            if discovered:
                self._remember_model(discovered[0])
                return discovered[0]

        raise self._google_error(res)

    async def _call_structured(
        self, sys_prompt: str, user_text: str, schema: dict[str, Any]
    ) -> LlmJsonCallResult:
        models_to_try = self._models_to_try()
        body = {
            "systemInstruction": {"parts": [{"text": sys_prompt}]},
            "contents": [{"role": "user", "parts": [{"text": user_text}]}],
            "generationConfig": {
                "temperature": 0.2,
                "maxOutputTokens": 8192,
                "responseMimeType": "application/json",
                "responseJsonSchema": schema,
            },
        }
        try:
            async with asyncio.timeout(self._total_timeout):
                res, used_model = await self._generate_with_fallback(body, models_to_try)
        except TimeoutError as exc:
            raise LlmAdapterError(
                "O Google não respondeu dentro do prazo, mesmo com modelos alternativos. "
                "Tente novamente em instantes; nenhum currículo foi salvo.",
                provider="gemini",
                failoverable=True,
            ) from exc

        data = res.json()
        try:
            candidate_obj = data["candidates"][0]
            if candidate_obj.get("finishReason") == "MAX_TOKENS":
                raise LlmAdapterError(
                    "O rascunho excedeu o tamanho máximo de resposta da IA. Tente resumir a descrição ou usar 1 página."
                )
            text_out = candidate_obj["content"]["parts"][0]["text"]
        except LlmAdapterError:
            raise
        except (KeyError, IndexError, TypeError) as exc:
            raise LlmAdapterError("A resposta do Google veio vazia.") from exc

        usage_meta = data.get("usageMetadata") or {}
        usage = TokenUsage(
            prompt_tokens=int(usage_meta.get("promptTokenCount") or 0),
            completion_tokens=int(usage_meta.get("candidatesTokenCount") or 0),
            total_tokens=int(usage_meta.get("totalTokenCount") or 0),
        )
        self._remember_model(used_model)
        return LlmJsonCallResult(
            provider="gemini",
            model=used_model,
            data=_parse_json_dict(text_out),
            token_usage=usage,
        )

    async def _generate_with_fallback(
        self, body: dict[str, Any], models: list[str],
    ) -> tuple[httpx.Response, str]:
        deadline = time.monotonic() + self._total_timeout
        attempts: dict[str, int] = {}
        retry_models: list[str] = []
        discovered = False
        failures = 0
        last_error = LlmAdapterError("Nenhum modelo de texto do Google está disponível no momento.")
        queue = list(models)
        async with _make_http_client(min(8.0, self._timeout), self._transport) as client:
            index = 0
            while index < len(queue) or not discovered:
                if index == len(queue):
                    discovered = True
                    dynamic = await self._discover_models(client)
                    queue.extend(model for model in dynamic if model not in attempts)
                    queue.extend(retry_models)
                    if index == len(queue):
                        break
                model = queue[index]
                index += 1
                attempts[model] = attempts.get(model, 0) + 1
                config = dict(body["generationConfig"])
                if model.startswith("gemini-2.5-") and model not in self._without_thinking:
                    config["thinkingConfig"] = {"thinkingBudget": 0}
                request_body = {**body, "generationConfig": config}
                url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
                while True:
                    try:
                        response = await client.post(
                            url, json=request_body, headers={"x-goog-api-key": self._api_key},
                            timeout=httpx.Timeout(max(.01, min(8.0, self._timeout, deadline - time.monotonic()))),
                        )
                    except httpx.RequestError as exc:
                        last_error = LlmAdapterError(
                            f"Falha de rede ou tempo limite ao comunicar com o Google ({type(exc).__name__}).",
                            provider="gemini",
                            failoverable=True,
                        )
                        transient = True
                        break
                    if response.status_code == 200:
                        return response, model
                    # Disable only an explicitly rejected optional field, never retry bad credentials/payloads.
                    error = self._google_error(response)
                    if response.status_code == 400 and "thinkingConfig" in config and any(
                        field in str(error).lower() for field in ("thinkingconfig", "thinking_config", "thinkingbudget", "thinking_budget")
                    ):
                        self._without_thinking.add(model)
                        config.pop("thinkingConfig")
                        continue
                    transient = response.status_code == 429 or 500 <= response.status_code <= 599
                    if not transient and response.status_code != 404:
                        raise error
                    last_error = error
                    break
                if transient:
                    if attempts[model] < 2:
                        if discovered:
                            queue.append(model)
                        else:
                            retry_models.append(model)
                    delay = min(1.5 * 2 ** min(failures, 1), max(0, deadline - time.monotonic()))
                    failures += 1
                    await (self._sleep or asyncio.sleep)(delay)
        raise LlmAdapterError(
            f"Os modelos alternativos do Google foram tentados sem sucesso. {last_error}",
            provider="gemini",
            status_code=last_error.status_code,
            failoverable=True,
        )

    async def generate_tailored_resume(
        self, sanitized: SanitizedResumeGenInput
    ) -> LlmJsonCallResult:
        sys_prompt, user_json = build_resume_generation_prompts(sanitized)
        return await self._call_structured(sys_prompt, user_json, RESUME_GENERATION_JSON_SCHEMA)

    async def extract_profile_from_text(self, masked_text: str) -> LlmJsonCallResult:
        sys_prompt, user_text = build_profile_extraction_prompts(masked_text)
        return await self._call_structured(sys_prompt, user_text, PROFILE_EXTRACT_JSON_SCHEMA)


@dataclass(frozen=True)
class OpenAICompatibleConfig:
    provider_name: ProviderName
    display_name: str
    chat_url: str
    models_url: str | None
    validation_url: str | None
    default_models: tuple[str, ...]
    extra_headers: tuple[tuple[str, str], ...] = ()
    free_only_discovery: bool = False


OPENAI_COMPATIBLE_CONFIGS: dict[str, OpenAICompatibleConfig] = {
    "groq": OpenAICompatibleConfig(
        provider_name="groq",
        display_name="Groq",
        chat_url="https://api.groq.com/openai/v1/chat/completions",
        models_url="https://api.groq.com/openai/v1/models",
        validation_url="https://api.groq.com/openai/v1/models",
        default_models=DEFAULT_GROQ_MODELS,
    ),
    "openrouter": OpenAICompatibleConfig(
        provider_name="openrouter",
        display_name="OpenRouter",
        chat_url="https://openrouter.ai/api/v1/chat/completions",
        models_url="https://openrouter.ai/api/v1/models",
        validation_url="https://openrouter.ai/api/v1/auth/key",
        default_models=DEFAULT_OPENROUTER_MODELS,
        extra_headers=(
            ("X-Title", "Resumatch"),
        ),
        free_only_discovery=True,
    ),
    "github": OpenAICompatibleConfig(
        provider_name="github",
        display_name="GitHub Models",
        chat_url="https://models.github.ai/inference/chat/completions",
        models_url="https://models.github.ai/catalog/models",
        validation_url=None,
        default_models=DEFAULT_GITHUB_MODELS,
    ),
}


class OpenAICompatibleAdapter:
    """Lightweight async adapter for OpenAI-compatible `/chat/completions` providers via `httpx`."""

    def __init__(
        self,
        config: OpenAICompatibleConfig,
        api_key: str,
        model: str | None = None,
        timeout_seconds: float = 8.0,
        transport: httpx.AsyncBaseTransport | None = None,
        on_model_selected: Callable[[str], None] | None = None,
        total_timeout_seconds: float = 55.0,
        sleep: Callable[[float], Any] | None = None,
    ) -> None:
        if not api_key.strip():
            raise LlmAdapterError(
                f"Chave da API de {config.display_name} não configurada.",
                provider=config.provider_name,
                failoverable=False,
            )
        self._cfg = config
        self.provider_name: ProviderName = config.provider_name
        self._api_key = api_key.strip()
        self.model_name = (model or config.default_models[0]).strip() or config.default_models[0]
        self._timeout = timeout_seconds
        self._transport = transport
        self._on_model_selected = on_model_selected
        self._total_timeout = min(55.0, total_timeout_seconds)
        self._sleep = sleep
        self._without_response_format: set[str] = set()

    def _headers(self) -> dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
        }
        for k, v in self._cfg.extra_headers:
            headers[k] = v
        return headers

    def _models_to_try(self) -> list[str]:
        return list(dict.fromkeys([self.model_name, *self._cfg.default_models]))

    def _remember_model(self, model: str) -> None:
        self.model_name = model
        if self._on_model_selected is not None:
            self._on_model_selected(model)

    def _provider_error(self, response: httpx.Response) -> LlmAdapterError:
        message = ""
        try:
            payload = response.json()
            if isinstance(payload, dict):
                err = payload.get("error")
                if isinstance(err, dict):
                    message = str(err.get("message") or "")
                elif isinstance(err, str):
                    message = err
                elif isinstance(payload.get("message"), str):
                    message = payload["message"]
        except (ValueError, AttributeError, TypeError):
            message = ""
        safe = message.replace(self._api_key, "[CHAVE OCULTA]").strip()[:500]
        suffix = f" Detalhes: {safe}" if safe else ""
        status = response.status_code
        name = self._cfg.display_name
        if status in {401, 403}:
            return LlmAdapterError(
                f"Chave inválida ou sem permissão em {name} (HTTP {status}).{suffix}",
                provider=self.provider_name,
                status_code=status,
                failoverable=False,
            )
        if status == 429:
            return LlmAdapterError(
                f"Limite de requisições ou cota atingido em {name} (HTTP 429).{suffix}",
                provider=self.provider_name,
                status_code=429,
                failoverable=True,
            )
        if 500 <= status <= 599:
            return LlmAdapterError(
                f"Erro temporário no servidor de {name} (HTTP {status}).{suffix}",
                provider=self.provider_name,
                status_code=status,
                failoverable=True,
            )
        if status == 404:
            return LlmAdapterError(
                f"Modelo indisponível em {name} (HTTP 404).{suffix}",
                provider=self.provider_name,
                status_code=404,
                failoverable=True,
            )
        return LlmAdapterError(
            f"Não foi possível acessar {name} (HTTP {status}).{suffix}",
            provider=self.provider_name,
            status_code=status,
            failoverable=False,
        )

    async def _discover_models(self, client: httpx.AsyncClient) -> list[str]:
        if not self._cfg.models_url:
            return []
        try:
            res = await client.get(self._cfg.models_url, headers=self._headers())
            if res.status_code != 200:
                return []
            payload = res.json()
            raw_list = payload.get("data", []) if isinstance(payload, dict) else payload
            if not isinstance(raw_list, list):
                return []
            discovered: list[str] = []
            for item in raw_list:
                if not isinstance(item, dict):
                    continue
                mid = item.get("id") or item.get("name")
                if not isinstance(mid, str) or not mid.strip():
                    continue
                low = mid.lower()
                if any(bad in low for bad in ("whisper", "tts", "embed", "moderation", "guard", "vision-preview")):
                    continue
                if self._cfg.free_only_discovery and not (mid.endswith(":free") or mid == "openrouter/free"):
                    continue
                discovered.append(mid)
            return list(dict.fromkeys(discovered))[:8]
        except (httpx.HTTPError, ValueError, AttributeError, TypeError):
            return []

    async def validate_connection(self) -> str:
        """Validates the API key with minimal or zero token usage."""
        async with _make_http_client(min(8.0, self._timeout), self._transport) as client:
            if self._cfg.validation_url:
                try:
                    res = await client.get(self._cfg.validation_url, headers=self._headers())
                except httpx.HTTPError as exc:
                    raise LlmAdapterError(
                        f"Não foi possível conectar a {self._cfg.display_name} ({type(exc).__name__}).",
                        provider=self.provider_name,
                        failoverable=True,
                    ) from exc
                if res.status_code == 200:
                    return self.model_name
                if res.status_code in {400, 401, 403}:
                    raise self._provider_error(res)

            # Minimal 1-token chat completion check (e.g. GitHub Models)
            last_res: httpx.Response | None = None
            for candidate_model in self._models_to_try():
                body = {
                    "model": candidate_model,
                    "messages": [{"role": "user", "content": "ok"}],
                    "max_tokens": 1,
                    "temperature": 0,
                }
                try:
                    res = await client.post(self._cfg.chat_url, json=body, headers=self._headers())
                except httpx.HTTPError as exc:
                    raise LlmAdapterError(
                        f"Não foi possível conectar a {self._cfg.display_name} ({type(exc).__name__}).",
                        provider=self.provider_name,
                        failoverable=True,
                    ) from exc
                last_res = res
                if res.status_code == 200:
                    self._remember_model(candidate_model)
                    return candidate_model
                if res.status_code in {400, 401, 403}:
                    raise self._provider_error(res)
                if res.status_code == 404:
                    continue
                raise self._provider_error(res)

            if last_res is not None:
                raise self._provider_error(last_res)
            raise LlmAdapterError(
                f"Não foi possível validar a conexão com {self._cfg.display_name}.",
                provider=self.provider_name,
                failoverable=True,
            )

    async def _call_structured(
        self, sys_prompt: str, user_text: str, _schema: dict[str, Any]
    ) -> LlmJsonCallResult:
        models_to_try = self._models_to_try()
        messages = [
            {"role": "system", "content": sys_prompt},
            {"role": "user", "content": user_text},
        ]
        try:
            async with asyncio.timeout(self._total_timeout):
                res, used_model = await self._generate_with_fallback(messages, models_to_try)
        except TimeoutError as exc:
            raise LlmAdapterError(
                f"{self._cfg.display_name} não respondeu dentro do prazo.",
                provider=self.provider_name,
                failoverable=True,
            ) from exc

        data = res.json()
        try:
            choice = data["choices"][0]
            content = choice["message"]["content"]
            if choice.get("finish_reason") == "length" and not (isinstance(content, str) and content.strip()):
                raise LlmAdapterError(
                    "O rascunho excedeu o tamanho máximo de resposta da IA. Tente resumir a descrição ou usar 1 página.",
                    provider=self.provider_name,
                    failoverable=False,
                )
            if not isinstance(content, str) or not content.strip():
                raise ValueError("Empty content")
        except LlmAdapterError:
            raise
        except (KeyError, IndexError, TypeError, ValueError) as exc:
            raise LlmAdapterError(
                f"A resposta de {self._cfg.display_name} veio vazia.",
                provider=self.provider_name,
                failoverable=True,
            ) from exc

        usage_meta = data.get("usage") or {}
        usage = TokenUsage(
            prompt_tokens=int(usage_meta.get("prompt_tokens") or 0),
            completion_tokens=int(usage_meta.get("completion_tokens") or 0),
            total_tokens=int(usage_meta.get("total_tokens") or 0),
        )
        self._remember_model(used_model)
        return LlmJsonCallResult(
            provider=self.provider_name,
            model=used_model,
            data=_parse_json_dict(content, self._cfg.display_name),
            token_usage=usage,
        )

    async def _generate_with_fallback(
        self, messages: list[dict[str, str]], models: list[str]
    ) -> tuple[httpx.Response, str]:
        deadline = time.monotonic() + self._total_timeout
        attempts: dict[str, int] = {}
        retry_models: list[str] = []
        discovered = False
        failures = 0
        last_error = LlmAdapterError(
            f"Nenhum modelo disponível em {self._cfg.display_name} no momento.",
            provider=self.provider_name,
            status_code=404,
            failoverable=True,
        )
        queue = list(models)

        async with _make_http_client(min(8.0, self._timeout), self._transport) as client:
            index = 0
            while index < len(queue) or not discovered:
                if index == len(queue):
                    discovered = True
                    dynamic = await self._discover_models(client)
                    queue.extend(m for m in dynamic if m not in attempts)
                    queue.extend(retry_models)
                    if index == len(queue):
                        break
                model = queue[index]
                index += 1
                attempts[model] = attempts.get(model, 0) + 1
                use_json_format = model not in self._without_response_format
                while True:
                    request_body: dict[str, Any] = {
                        "model": model,
                        "messages": messages,
                        "temperature": 0.2,
                        "max_tokens": 4096,
                    }
                    if use_json_format:
                        request_body["response_format"] = {"type": "json_object"}
                    try:
                        response = await client.post(
                            self._cfg.chat_url,
                            json=request_body,
                            headers=self._headers(),
                            timeout=httpx.Timeout(max(0.01, min(8.0, self._timeout, deadline - time.monotonic()))),
                        )
                    except httpx.RequestError as exc:
                        last_error = LlmAdapterError(
                            f"Falha de rede ou tempo limite ao comunicar com {self._cfg.display_name} ({type(exc).__name__}).",
                            provider=self.provider_name,
                            failoverable=True,
                        )
                        transient = True
                        break
                    if response.status_code == 200:
                        return response, model
                    if response.status_code == 400 and use_json_format:
                        self._without_response_format.add(model)
                        use_json_format = False
                        continue
                    error = self._provider_error(response)
                    transient = response.status_code == 429 or 500 <= response.status_code <= 599
                    if not transient and response.status_code != 404:
                        raise error
                    last_error = error
                    break
                if transient:
                    if attempts[model] < 2:
                        if discovered:
                            queue.append(model)
                        else:
                            retry_models.append(model)
                    delay = min(1.0 * 2 ** min(failures, 1), max(0, deadline - time.monotonic()))
                    failures += 1
                    await (self._sleep or asyncio.sleep)(delay)
        raise last_error

    async def generate_tailored_resume(
        self, sanitized: SanitizedResumeGenInput
    ) -> LlmJsonCallResult:
        sys_prompt, user_json = build_resume_generation_prompts(sanitized)
        return await self._call_structured(sys_prompt, user_json, RESUME_GENERATION_JSON_SCHEMA)

    async def extract_profile_from_text(self, masked_text: str) -> LlmJsonCallResult:
        sys_prompt, user_text = build_profile_extraction_prompts(masked_text)
        return await self._call_structured(sys_prompt, user_text, PROFILE_EXTRACT_JSON_SCHEMA)


class FallbackLlmAdapter:
    """Orchestrates primary + configured fallback LLM providers with strict error reporting."""

    def __init__(self, adapters: list[LLMPort]) -> None:
        if not adapters:
            raise LlmAdapterError(
                "Conecte sua chave gratuita do Google ou de uma IA alternativa nas Configurações."
            )
        self._adapters = adapters
        self.provider_name: ProviderName = adapters[0].provider_name
        self.model_name: str = adapters[0].model_name

    async def validate_connection(self) -> str:
        return await self._adapters[0].validate_connection()

    async def _run_with_failover(
        self, fn: Callable[[LLMPort], Any]
    ) -> LlmJsonCallResult:
        errors: list[tuple[str, str]] = []
        for idx, adapter in enumerate(self._adapters):
            try:
                result: LlmJsonCallResult = await fn(adapter)
                self.provider_name = adapter.provider_name
                self.model_name = result.model
                return result
            except LlmAdapterError as exc:
                errors.append((adapter.provider_name, str(exc)))
                has_next = idx < len(self._adapters) - 1
                if not exc.failoverable or not has_next:
                    if len(self._adapters) == 1:
                        raise
                    details = "; ".join(
                        f"{PROVIDER_DISPLAY_NAMES.get(prov, prov)}: {msg}"  # type: ignore[arg-type]
                        for prov, msg in errors
                    )
                    raise LlmAdapterError(
                        f"Falha ao gerar com os provedores de IA configurados. Motivos: {details}",
                        provider=adapter.provider_name,
                        status_code=exc.status_code,
                        failoverable=False,
                    ) from exc
        raise LlmAdapterError("Nenhum provedor de IA disponível.")

    async def generate_tailored_resume(
        self, sanitized: SanitizedResumeGenInput
    ) -> LlmJsonCallResult:
        return await self._run_with_failover(lambda a: a.generate_tailored_resume(sanitized))

    async def extract_profile_from_text(self, masked_text: str) -> LlmJsonCallResult:
        return await self._run_with_failover(lambda a: a.extract_profile_from_text(masked_text))


def build_single_provider_adapter(
    provider: ProviderName,
    api_key: str,
    settings: AppSettings,
    transport: httpx.AsyncBaseTransport | None = None,
) -> LLMPort:
    if provider == "gemini":
        return GeminiAdapter(
            api_key=api_key,
            model=settings.gemini_model,
            fallback_model=settings.gemini_fallback_model,
            timeout_seconds=settings.llm_timeout_seconds,
            transport=transport,
            on_model_selected=lambda model: setattr(settings, "gemini_model", model),
            total_timeout_seconds=settings.llm_total_timeout_seconds,
        )
    cfg = OPENAI_COMPATIBLE_CONFIGS[provider]
    model_attr = {
        "groq": "groq_model",
        "openrouter": "openrouter_model",
        "github": "github_models_model",
    }[provider]
    return OpenAICompatibleAdapter(
        config=cfg,
        api_key=api_key,
        model=getattr(settings, model_attr),
        timeout_seconds=settings.llm_timeout_seconds,
        transport=transport,
        on_model_selected=lambda model: setattr(settings, model_attr, model),
        total_timeout_seconds=settings.llm_total_timeout_seconds,
    )


def build_llm_adapter(
    settings: AppSettings,
    transport: httpx.AsyncBaseTransport | None = None,
) -> LLMPort:
    key_map: dict[ProviderName, str] = {
        "gemini": settings.gemini_api_key.strip(),
        "groq": settings.groq_api_key.strip(),
        "openrouter": settings.openrouter_api_key.strip(),
        "github": settings.github_models_api_key.strip(),
    }
    primary = settings.primary_llm_provider if settings.primary_llm_provider in PROVIDER_ORDER else "gemini"
    ordered: list[ProviderName] = [primary, *[p for p in PROVIDER_ORDER if p != primary]]  # type: ignore[list-item]
    adapters: list[LLMPort] = [
        build_single_provider_adapter(prov, key_map[prov], settings, transport)
        for prov in ordered
        if key_map[prov]
    ]
    if not adapters:
        # Preserve exact GeminiAdapter error when no keys are configured at all.
        return GeminiAdapter(
            api_key="",
            model=settings.gemini_model,
            fallback_model=settings.gemini_fallback_model,
            timeout_seconds=settings.llm_timeout_seconds,
            transport=transport,
            total_timeout_seconds=settings.llm_total_timeout_seconds,
        )
    if len(adapters) == 1:
        return adapters[0]
    return FallbackLlmAdapter(adapters)
