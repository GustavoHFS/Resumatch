"""Core REST API endpoints (`/api/health`, `/api/profile`, `/api/config/*`) with atomic writes."""

from __future__ import annotations

import json
import ipaddress
import socket
import time
import webbrowser
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import func, text
from sqlmodel import Session, select

from app.adapters.llm.providers import (
    GeminiAdapter,
    LlmAdapterError,
    PROVIDER_ORDER,
    ProviderName,
    build_single_provider_adapter,
)
from app.core.config import AppSettings
from app.core.database import get_db_session
from app.models import (
    ApplicationTracking,
    BlockedCompaniesConfig,
    DiscoveryRun,
    JobOpportunity,
    JobSourcesConfig,
    MasterProfile,
    ResumeVersion,
    SearchCriteria,
)
from app.models.profile_schema import StrictModel
from app.services.config_service import atomic_write_validated_json, purge_backups_for_stem
from app.services.profile_import_service import (
    ProfileImportError,
    import_profile_from_uploaded_file,
)
from app.services.discovery_service import reconcile_triage_in_sqlite

router = APIRouter(prefix="/api", tags=["core"])

# Long inactivity window: the launcher must never kill the backend because of a short
# ping delay (minimized window, sleeping laptop, reload, network blip). Only a real
# close beacon or a full 30-minute silence triggers shutdown.
CLIENT_INACTIVITY_SECONDS = 30 * 60.0
BOOT_GRACE_SECONDS = 120.0
CLOSE_GRACE_SECONDS = 10.0


class GoogleConnectRequest(StrictModel):
    api_key: str = Field(min_length=10, max_length=300)


class PrimaryLlmProviderRequest(StrictModel):
    provider: ProviderName


class LifecyclePingRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    client_id: str = Field(default="default", min_length=1, max_length=120)


class PersistedLlmSettings(BaseModel):
    """Tolerates legacy fields via extra='ignore' while persisting Gemini + optional fallbacks."""

    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)

    primary_provider: ProviderName = "gemini"
    gemini_api_key: str = ""
    gemini_model: str = "gemini-2.5-flash-lite"
    groq_api_key: str = ""
    groq_model: str = "openai/gpt-oss-20b"
    openrouter_api_key: str = ""
    openrouter_model: str = "openrouter/free"
    github_models_api_key: str = ""
    github_models_model: str = "openai/gpt-4o-mini"


def _mask_api_key(raw: str) -> str | None:
    cleaned = raw.strip()
    if not cleaned:
        return None
    if len(cleaned) <= 8:
        return "*" * len(cleaned)
    return f"{cleaned[:4]}...{cleaned[-4:]}"


def _persisted_from_settings(settings: AppSettings) -> PersistedLlmSettings:
    primary = settings.primary_llm_provider if settings.primary_llm_provider in PROVIDER_ORDER else "gemini"
    return PersistedLlmSettings(
        primary_provider=primary,  # type: ignore[arg-type]
        gemini_api_key=settings.gemini_api_key,
        gemini_model=settings.gemini_model,
        groq_api_key=settings.groq_api_key,
        groq_model=settings.groq_model,
        openrouter_api_key=settings.openrouter_api_key,
        openrouter_model=settings.openrouter_model,
        github_models_api_key=settings.github_models_api_key,
        github_models_model=settings.github_models_model,
    )


def serialize_masked_llm_settings(settings: AppSettings) -> dict[str, Any]:
    """Serializes AI connection status without ever exposing raw keys."""
    primary = settings.primary_llm_provider if settings.primary_llm_provider in PROVIDER_ORDER else "gemini"
    model_by_provider = {
        "gemini": settings.gemini_model,
        "groq": settings.groq_model,
        "openrouter": settings.openrouter_model,
        "github": settings.github_models_model,
    }
    key_by_provider = {
        "gemini": settings.gemini_api_key,
        "groq": settings.groq_api_key,
        "openrouter": settings.openrouter_api_key,
        "github": settings.github_models_api_key,
    }
    return {
        "connected": settings.ai_connected,
        "model": model_by_provider[primary],
        "primary_provider": primary,
        "providers": {
            prov: {
                "configured": bool(key_by_provider[prov].strip()),
                "masked_key": _mask_api_key(key_by_provider[prov]),
                "model": model_by_provider[prov],
            }
            for prov in PROVIDER_ORDER
        },
    }


def get_app_settings(request: Request) -> AppSettings:
    return request.app.state.settings


def _load_validated_json(path: Path, schema_cls: Any, resource_name: str) -> Any:
    if not path.is_file():
        raise HTTPException(
            status_code=404,
            detail=f"{resource_name} file not found in local workspace.",
        )
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        return schema_cls.model_validate(payload)
    except (OSError, ValueError, ValidationError) as exc:
        raise HTTPException(
            status_code=422,
            detail=f"Invalid {resource_name} schema: {exc}",
        ) from exc


@router.get("/health")
def health_check(
    request: Request,
    session: Session = Depends(get_db_session),
    settings: AppSettings = Depends(get_app_settings),
) -> dict[str, Any]:
    journal_mode = str(
        session.exec(text("PRAGMA journal_mode")).scalar() or ""
    ).lower()
    opportunities_count = session.exec(
        select(func.count()).select_from(JobOpportunity)
    ).one()
    versions_count = session.exec(
        select(func.count()).select_from(ResumeVersion)
    ).one()
    tracking_count = session.exec(
        select(func.count()).select_from(ApplicationTracking)
    ).one()
    runs_count = session.exec(
        select(func.count()).select_from(DiscoveryRun)
    ).one()

    return {
        "status": "ok",
        "project": settings.project_name,
        "version": settings.version,
        "sqlite_journal_mode": journal_mode,
        "scheduler_enabled": settings.scheduler_enabled,
        "ai_connected": settings.ai_connected,
        "bootstrapped_demo": bool(getattr(request.app.state, "bootstrapped_demo", False)),
        "counts": {
            "opportunities": opportunities_count,
            "resume_versions": versions_count,
            "tracked_applications": tracking_count,
            "discovery_runs": runs_count,
        },
    }


@router.get("/profile", response_model=MasterProfile)
def read_master_profile(
    settings: AppSettings = Depends(get_app_settings),
) -> MasterProfile:
    return _load_validated_json(settings.profile_path, MasterProfile, "MasterProfile")


def _profile_skills_signature(profile: MasterProfile) -> tuple[str, ...]:
    return tuple(sorted(s.strip().lower() for s in profile.skills if s.strip()))


def _should_reconcile_profile_triage(
    previous_skills: tuple[str, ...] | None,
    payload: MasterProfile,
    session: Session,
) -> bool:
    if previous_skills is None or previous_skills != _profile_skills_signature(payload):
        return True
    has_unscored = session.exec(
        select(JobOpportunity.id)
        .where(JobOpportunity.professional_compatibility.is_(None))  # type: ignore[union-attr]
        .limit(1)
    ).first()
    return has_unscored is not None


@router.put("/profile")
def update_master_profile(
    payload: MasterProfile,
    request: Request,
    session: Session = Depends(get_db_session),
    settings: AppSettings = Depends(get_app_settings),
) -> dict[str, Any]:
    previous_skills: tuple[str, ...] | None = None
    if settings.profile_path.is_file():
        try:
            prev_profile = MasterProfile.model_validate(
                json.loads(settings.profile_path.read_text(encoding="utf-8"))
            )
            previous_skills = _profile_skills_signature(prev_profile)
        except (OSError, ValueError, ValidationError):
            previous_skills = None

    backup_name = atomic_write_validated_json(
        target_path=settings.profile_path,
        validated_model=payload,
        backups_dir=settings.backups_dir,
        max_backups=settings.max_config_backups,
    )
    if _should_reconcile_profile_triage(previous_skills, payload, session):
        reconcile_triage_in_sqlite(request.app.state.engine, settings, create_backup=False, fast=True)
    return {
        "status": "updated",
        "backup_snapshot": backup_name,
        "profile": payload.model_dump(mode="json"),
    }


@router.post("/profile/import-file")
async def import_master_profile_file(
    request: Request,
    file: UploadFile = File(...),
    settings: AppSettings = Depends(get_app_settings),
) -> dict[str, Any]:
    llm_transport = getattr(request.app.state, "llm_transport", None)
    raw_bytes = await file.read()
    try:
        return await import_profile_from_uploaded_file(
            filename=file.filename or "",
            raw_bytes=raw_bytes,
            settings=settings,
            llm_transport=llm_transport,
        )
    except ProfileImportError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/config/criteria", response_model=SearchCriteria)
def read_search_criteria(
    settings: AppSettings = Depends(get_app_settings),
) -> SearchCriteria:
    return _load_validated_json(settings.criteria_path, SearchCriteria, "SearchCriteria")


@router.put("/config/criteria")
def update_search_criteria(
    payload: SearchCriteria,
    request: Request,
    settings: AppSettings = Depends(get_app_settings),
) -> dict[str, Any]:
    previous_dump: dict[str, Any] | None = None
    if settings.criteria_path.is_file():
        try:
            previous_dump = SearchCriteria.model_validate(
                json.loads(settings.criteria_path.read_text(encoding="utf-8"))
            ).model_dump(mode="json")
        except (OSError, ValueError, ValidationError):
            previous_dump = None
    next_dump = payload.model_dump(mode="json")
    changed_keys = (
        {k for k in set(previous_dump) | set(next_dump) if previous_dump.get(k) != next_dump.get(k)}
        if previous_dump is not None
        else None
    )
    backup_name = atomic_write_validated_json(
        target_path=settings.criteria_path,
        validated_model=payload,
        backups_dir=settings.backups_dir,
        max_backups=settings.max_config_backups,
        skip_if_unchanged=True,
    )
    if changed_keys is None or (changed_keys and changed_keys != {"include_remote"}):
        reconcile_triage_in_sqlite(request.app.state.engine, settings, create_backup=False, fast=True)
    return {
        "status": "updated",
        "backup_snapshot": backup_name,
        "criteria": next_dump,
    }


@router.get("/config/blocked", response_model=BlockedCompaniesConfig)
def read_blocked_companies(
    settings: AppSettings = Depends(get_app_settings),
) -> BlockedCompaniesConfig:
    return _load_validated_json(
        settings.blocked_companies_path,
        BlockedCompaniesConfig,
        "BlockedCompaniesConfig",
    )


@router.put("/config/blocked")
def update_blocked_companies(
    payload: BlockedCompaniesConfig,
    request: Request,
    settings: AppSettings = Depends(get_app_settings),
) -> dict[str, Any]:
    backup_name = atomic_write_validated_json(
        target_path=settings.blocked_companies_path,
        validated_model=payload,
        backups_dir=settings.backups_dir,
        max_backups=settings.max_config_backups,
    )
    reconcile_triage_in_sqlite(request.app.state.engine, settings, create_backup=False, fast=True)
    return {
        "status": "updated",
        "backup_snapshot": backup_name,
        "blocked": payload.model_dump(mode="json"),
    }


@router.get("/config/sources", response_model=JobSourcesConfig)
def read_job_sources(
    settings: AppSettings = Depends(get_app_settings),
) -> JobSourcesConfig:
    return _load_validated_json(settings.sources_path, JobSourcesConfig, "JobSourcesConfig")


@router.put("/config/sources")
def update_job_sources(
    payload: JobSourcesConfig,
    settings: AppSettings = Depends(get_app_settings),
) -> dict[str, Any]:
    backup_name = atomic_write_validated_json(
        target_path=settings.sources_path,
        validated_model=payload,
        backups_dir=settings.backups_dir,
        max_backups=settings.max_config_backups,
    )
    return {
        "status": "updated",
        "backup_snapshot": backup_name,
        "sources": payload.model_dump(mode="json"),
    }


class OpenExternalRequest(BaseModel):
    url: str


_BLOCKED_HOST_SUFFIXES = (".localhost", ".local", ".internal", ".lan", ".home.arpa")


def _validate_external_url(raw_url: str) -> str:
    url = raw_url.strip()
    if not url or len(url) > 2048:
        raise HTTPException(status_code=400, detail="URL inválida.")

    parts = urlsplit(url)
    if parts.scheme not in {"http", "https"}:
        raise HTTPException(
            status_code=400,
            detail="Apenas URLs http:// ou https:// são permitidas.",
        )
    if parts.username or parts.password:
        raise HTTPException(status_code=400, detail="URL com credenciais não é permitida.")

    host = (parts.hostname or "").strip().lower().rstrip(".")
    if not host:
        raise HTTPException(status_code=400, detail="URL sem host válido.")
    if host == "localhost" or any(host.endswith(suffix) for suffix in _BLOCKED_HOST_SUFFIXES):
        raise HTTPException(status_code=400, detail="Endereços locais não são permitidos.")

    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None

    if ip is not None:
        if (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_multicast
            or ip.is_reserved
            or ip.is_unspecified
        ):
            raise HTTPException(status_code=400, detail="IPs locais ou privados não são permitidos.")
    else:
        if "." not in host:
            raise HTTPException(status_code=400, detail="Host externo inválido.")
        try:
            packed = socket.inet_aton(host)
            ipv4 = ipaddress.IPv4Address(packed)
        except OSError:
            ipv4 = None
        if ipv4 is not None and (
            ipv4.is_private
            or ipv4.is_loopback
            or ipv4.is_link_local
            or ipv4.is_multicast
            or ipv4.is_reserved
            or ipv4.is_unspecified
        ):
            raise HTTPException(status_code=400, detail="IPs locais ou privados não são permitidos.")

    return url


@router.post("/system/open-external")
def open_external_url(payload: OpenExternalRequest) -> dict[str, Any]:
    safe_url = _validate_external_url(payload.url)
    opened = webbrowser.open(safe_url, new=2)
    return {"status": "opened", "opened": bool(opened), "url": safe_url}


@router.get("/config/llm")
def read_llm_settings(
    settings: AppSettings = Depends(get_app_settings),
) -> dict[str, Any]:
    return serialize_masked_llm_settings(settings)


@router.post("/config/llm/connect")
async def connect_google_ai(
    request: Request,
    payload: GoogleConnectRequest,
    settings: AppSettings = Depends(get_app_settings),
) -> dict[str, Any]:
    candidate_key = payload.api_key.strip()
    llm_transport = getattr(request.app.state, "llm_transport", None)
    adapter = GeminiAdapter(
        api_key=candidate_key,
        model=settings.gemini_model,
        fallback_model=settings.gemini_fallback_model,
        timeout_seconds=settings.llm_timeout_seconds,
        transport=llm_transport,
    )
    try:
        verified_model = await adapter.validate_connection()
    except LlmAdapterError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    settings.gemini_api_key = candidate_key
    settings.gemini_model = verified_model
    persisted = _persisted_from_settings(settings)
    backup_name = atomic_write_validated_json(
        target_path=settings.llm_settings_path,
        validated_model=persisted,
        backups_dir=settings.backups_dir,
        max_backups=settings.max_config_backups,
        create_backup=False,
    )

    return {
        "status": "connected",
        "backup_snapshot": backup_name,
        "llm": serialize_masked_llm_settings(settings),
    }


@router.delete("/config/llm")
def disconnect_google_ai(
    settings: AppSettings = Depends(get_app_settings),
) -> dict[str, Any]:
    settings.gemini_api_key = ""
    if settings.primary_llm_provider == "gemini" and not settings.ai_connected:
        settings.primary_llm_provider = "gemini"
    persisted = _persisted_from_settings(settings)
    atomic_write_validated_json(
        target_path=settings.llm_settings_path,
        validated_model=persisted,
        backups_dir=settings.backups_dir,
        max_backups=settings.max_config_backups,
        create_backup=False,
    )
    purge_backups_for_stem(settings.backups_dir, settings.llm_settings_path.stem)
    return {
        "status": "disconnected",
        "llm": serialize_masked_llm_settings(settings),
    }


@router.put("/config/llm/primary")
def set_primary_llm_provider(
    payload: PrimaryLlmProviderRequest,
    settings: AppSettings = Depends(get_app_settings),
) -> dict[str, Any]:
    settings.primary_llm_provider = payload.provider
    persisted = _persisted_from_settings(settings)
    backup_name = atomic_write_validated_json(
        target_path=settings.llm_settings_path,
        validated_model=persisted,
        backups_dir=settings.backups_dir,
        max_backups=settings.max_config_backups,
        create_backup=False,
    )
    return {
        "status": "updated",
        "backup_snapshot": backup_name,
        "llm": serialize_masked_llm_settings(settings),
    }


@router.post("/config/llm/provider/{provider}/connect")
async def connect_llm_provider(
    provider: ProviderName,
    request: Request,
    payload: GoogleConnectRequest,
    settings: AppSettings = Depends(get_app_settings),
) -> dict[str, Any]:
    candidate_key = payload.api_key.strip()
    llm_transport = getattr(request.app.state, "llm_transport", None)
    adapter = build_single_provider_adapter(
        provider=provider,
        api_key=candidate_key,
        settings=settings,
        transport=llm_transport,
    )
    try:
        verified_model = await adapter.validate_connection()
    except LlmAdapterError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    key_attr, model_attr = {
        "gemini": ("gemini_api_key", "gemini_model"),
        "groq": ("groq_api_key", "groq_model"),
        "openrouter": ("openrouter_api_key", "openrouter_model"),
        "github": ("github_models_api_key", "github_models_model"),
    }[provider]
    setattr(settings, key_attr, candidate_key)
    setattr(settings, model_attr, verified_model)

    persisted = _persisted_from_settings(settings)
    backup_name = atomic_write_validated_json(
        target_path=settings.llm_settings_path,
        validated_model=persisted,
        backups_dir=settings.backups_dir,
        max_backups=settings.max_config_backups,
        create_backup=False,
    )
    return {
        "status": "connected",
        "backup_snapshot": backup_name,
        "llm": serialize_masked_llm_settings(settings),
    }


@router.delete("/config/llm/provider/{provider}")
def disconnect_llm_provider(
    provider: ProviderName,
    settings: AppSettings = Depends(get_app_settings),
) -> dict[str, Any]:
    key_attr = {
        "gemini": "gemini_api_key",
        "groq": "groq_api_key",
        "openrouter": "openrouter_api_key",
        "github": "github_models_api_key",
    }[provider]
    setattr(settings, key_attr, "")
    if settings.primary_llm_provider == provider:
        settings.primary_llm_provider = "gemini"

    persisted = _persisted_from_settings(settings)
    atomic_write_validated_json(
        target_path=settings.llm_settings_path,
        validated_model=persisted,
        backups_dir=settings.backups_dir,
        max_backups=settings.max_config_backups,
        create_backup=False,
    )
    purge_backups_for_stem(settings.backups_dir, settings.llm_settings_path.stem)
    return {
        "status": "disconnected",
        "llm": serialize_masked_llm_settings(settings),
    }


def _get_lifecycle_state(request: Request) -> dict[str, Any]:
    state = getattr(request.app.state, "lifecycle", None)
    if state is None:
        state = {
            "active_clients": {},
            "booted_at": time.monotonic(),
            "ever_connected": False,
            "last_seen_at": None,
            "close_requested_at": None,
            "closed_signal": False,
        }
        request.app.state.lifecycle = state
    return state


@router.post("/lifecycle/ping")
def lifecycle_ping(
    request: Request,
    payload: LifecyclePingRequest | None = None,
) -> dict[str, Any]:
    state = _get_lifecycle_state(request)
    cid = (payload.client_id if payload else "default").strip() or "default"
    now = time.monotonic()
    active: dict[str, float] = state["active_clients"]
    active[cid] = now
    # Prune tabs only after the long inactivity window (never a short ping delay).
    for k in [k for k, ts in active.items() if now - ts > CLIENT_INACTIVITY_SECONDS]:
        active.pop(k, None)
    state["ever_connected"] = True
    state["last_seen_at"] = now
    state["closed_signal"] = False
    state["close_requested_at"] = None
    return {"status": "ok", "active_clients": len(active)}


@router.post("/lifecycle/close")
async def lifecycle_close(request: Request) -> dict[str, Any]:
    state = _get_lifecycle_state(request)
    cid = "default"
    try:
        raw_body = await request.body()
        if raw_body:
            parsed = json.loads(raw_body.decode("utf-8", errors="replace"))
            if isinstance(parsed, dict) and parsed.get("client_id"):
                cid = str(parsed["client_id"]).strip()
    except Exception:
        pass
    active: dict[str, float] = state["active_clients"]
    active.pop(cid, None)
    if not active:
        state["closed_signal"] = True
        state["close_requested_at"] = time.monotonic()
    return {"status": "closing", "active_clients": len(active)}


@router.get("/lifecycle/status")
def lifecycle_status(request: Request) -> dict[str, Any]:
    state = _get_lifecycle_state(request)
    now = time.monotonic()
    active: dict[str, float] = state["active_clients"]
    for k in [k for k, ts in active.items() if now - ts > CLIENT_INACTIVITY_SECONDS]:
        active.pop(k, None)
    last_seen = state.get("last_seen_at")
    seconds_since = round(now - last_seen, 2) if isinstance(last_seen, (int, float)) else None
    boot_age = now - state["booted_at"]
    close_requested_at = state["close_requested_at"]
    scheduler = getattr(request.app.state, "scheduler", None)
    is_busy = bool(scheduler is not None and scheduler.run_lock.locked())
    shutdown_ready = boot_age >= BOOT_GRACE_SECONDS and not is_busy and (
        (close_requested_at is not None and now - close_requested_at >= CLOSE_GRACE_SECONDS and not active)
        or (last_seen is not None and now - last_seen >= CLIENT_INACTIVITY_SECONDS and not active)
        or (last_seen is None and boot_age >= CLIENT_INACTIVITY_SECONDS)
    )
    return {
        "ever_connected": bool(state["ever_connected"]),
        "active_clients": len(active),
        "busy": is_busy,
        "seconds_since_last_seen": seconds_since,
        "inactivity_timeout_seconds": int(CLIENT_INACTIVITY_SECONDS),
        "boot_grace_seconds": int(BOOT_GRACE_SECONDS),
        "close_grace_seconds": int(CLOSE_GRACE_SECONDS),
        "close_requested_at": close_requested_at,
        "shutdown_ready": shutdown_ready,
        "closed_signal": bool(state["closed_signal"]),
    }
