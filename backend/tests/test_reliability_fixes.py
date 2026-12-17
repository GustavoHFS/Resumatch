"""Testes de confiabilidade: integridade FK na reconciliação, backup WAL e scheduler."""

from __future__ import annotations

import asyncio
import time
from pathlib import Path

from sqlmodel import Session

from app.api.routes import _profile_skills_signature, _should_reconcile_profile_triage
from app.core.config import AppSettings
from app.core.database import create_sqlite_wal_engine, init_db_schema
from app.domain.triage_engine import DeterministicTriageEngine, RawJobInput
from app.models import ApplicationTracking, BlockedCompaniesConfig, JobOpportunity, MasterProfile, ResumeVersion, SearchCriteria
from app.services.discovery_service import _build_xportal_index, reconcile_triage_in_sqlite, upsert_and_triage_job
from app.services.scheduler_service import DiscoverySchedulerManager

EXAMPLES_DIR = Path(__file__).resolve().parent / "fixtures" / "demo_examples"


def _bootstrap_settings(tmp_path: Path) -> AppSettings:
    data_dir = tmp_path / "workspace"
    for sub in ("profile", "config", "db", "exports", "backups"):
        (data_dir / sub).mkdir(parents=True, exist_ok=True)
    (data_dir / "profile" / "master_profile.json").write_text(
        (EXAMPLES_DIR / "master_profile.example.json").read_text(encoding="utf-8"),
        encoding="utf-8",
    )
    (data_dir / "config" / "search_criteria.json").write_text(
        (EXAMPLES_DIR / "search_criteria.example.json").read_text(encoding="utf-8"),
        encoding="utf-8",
    )
    (data_dir / "config" / "blocked_companies.json").write_text(
        (EXAMPLES_DIR / "blocked_companies.example.json").read_text(encoding="utf-8"),
        encoding="utf-8",
    )
    (data_dir / "config" / "sources.json").write_text(
        (EXAMPLES_DIR / "sources.example.json").read_text(encoding="utf-8"),
        encoding="utf-8",
    )
    return AppSettings(data_dir=data_dir, examples_dir=EXAMPLES_DIR)


def test_reconcile_purge_respects_fk_order_and_rotates_wal_backups(tmp_path: Path) -> None:
    settings = _bootstrap_settings(tmp_path)
    engine = create_sqlite_wal_engine(settings.db_path)
    init_db_schema(engine)

    with Session(engine) as session:
        session.add(
            JobOpportunity(
                id="purge-fk-job",
                discovered_at="2026-11-18T12:00:00+00:00",
                last_seen_at="2026-11-18T12:00:00+00:00",
                title="Auxiliar Administrativo",
                company="Empresa Fictícia",
                primary_source="rss_local:exemplo",
                original_url="https://jobs.example.com/purge-fk",
                canonical_url="https://jobs.example.com/purge-fk",
                classification="aprovada",
                description_text="Vaga não técnica para teste de expurgo.",
            )
        )
        session.add(
            JobOpportunity(
                id="null-source-job",
                discovered_at="2026-11-18T12:00:00+00:00",
                last_seen_at="2026-11-18T12:00:00+00:00",
                title="Analista de Suporte Júnior",
                company="Empresa Fictícia",
                primary_source=None,
                original_url="https://jobs.example.com/null-source",
                canonical_url="https://jobs.example.com/null-source",
                classification="pendente",
                description_text="Suporte técnico com Python e SQL.",
            )
        )
        session.flush()
        session.add(
            ResumeVersion(
                id="rv-purge-1",
                opportunity_id="purge-fk-job",
                created_at="2026-11-18T12:05:00+00:00",
                status="exported",
                description_sha256="a" * 64,
            )
        )
        session.flush()
        session.add(
            ApplicationTracking(
                opportunity_id="purge-fk-job",
                updated_at="2026-11-18T12:05:00+00:00",
                stage="candidatura_a_preparar",
                resume_version_id="rv-purge-1",
            )
        )
        session.commit()

    # Pre-seed 3 older backups to test rotation down to 3 files total
    for idx in range(3):
        (settings.backups_dir / f"app.2026010{idx}T000000Z.bak.sqlite3").write_bytes(b"old")

    summary = reconcile_triage_in_sqlite(engine, settings, create_backup=True, fast=False)
    assert summary["purged_non_tech_count"] == 1
    assert summary["recalculated_count"] == 1

    backups = list(settings.backups_dir.glob("app.*.bak.sqlite3"))
    assert len(backups) == 3

    with Session(engine) as session:
        assert session.get(JobOpportunity, "purge-fk-job") is None
        assert session.get(ApplicationTracking, "purge-fk-job") is None
        assert session.get(ResumeVersion, "rv-purge-1") is None
        assert session.get(JobOpportunity, "null-source-job") is not None

    engine.dispose()


def test_scheduler_tick_captures_exception_without_crashing(tmp_path: Path, monkeypatch) -> None:
    settings = _bootstrap_settings(tmp_path)
    engine = create_sqlite_wal_engine(settings.db_path)
    init_db_schema(engine)
    mgr = DiscoverySchedulerManager(db_engine=engine, settings=settings)

    async def _boom(**_kwargs):
        raise RuntimeError("falha simulada de rede")

    monkeypatch.setattr("app.services.scheduler_service.execute_discovery_run", _boom)

    class _ImmediateLock:
        def locked(self) -> bool:
            return False

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

    mgr.run_lock = _ImmediateLock()  # type: ignore[assignment]
    asyncio.run(mgr._scheduled_tick())  # noqa: FBT003 - unit test check
    assert mgr.last_error == "RuntimeError: falha simulada de rede"
    assert mgr.status()["last_error"] == "RuntimeError: falha simulada de rede"
    engine.dispose()


def test_empty_allowed_cities_marks_geography_pending_instead_of_outside() -> None:
    root = Path(__file__).resolve().parents[2] / "examples"
    criteria = SearchCriteria.model_validate_json((root / "search_criteria.example.json").read_text(encoding="utf-8"))
    profile = MasterProfile.model_validate_json((root / "master_profile.example.json").read_text(encoding="utf-8"))
    engine = DeterministicTriageEngine(
        criteria=criteria,
        blocked=BlockedCompaniesConfig(),
        profile=profile,
    )
    assert engine.evaluate_geography("São Paulo - SP") == ("pending", None)
    assert engine.evaluate_geography("Recife, PE") == ("pending", None)


def test_profile_triage_skips_reconcile_when_skills_unchanged_and_no_unscored_jobs(tmp_path: Path) -> None:
    settings = _bootstrap_settings(tmp_path)
    engine = create_sqlite_wal_engine(settings.db_path)
    init_db_schema(engine)
    profile = MasterProfile.model_validate_json(settings.profile_path.read_text(encoding="utf-8"))
    prev_sig = _profile_skills_signature(profile)

    with Session(engine) as session:
        assert _should_reconcile_profile_triage(prev_sig, profile, session) is False
        changed = profile.model_copy(update={"skills": [*profile.skills, "Rust"]})
        assert _should_reconcile_profile_triage(prev_sig, changed, session) is True

        session.add(
            JobOpportunity(
                id="unscored-1",
                discovered_at="2026-11-18T12:00:00+00:00",
                last_seen_at="2026-11-18T12:00:00+00:00",
                title="Analista de Suporte Júnior",
                company="Empresa Fictícia",
                primary_source="rss_local:exemplo",
                original_url="https://jobs.example.com/unscored-1",
                canonical_url="https://jobs.example.com/unscored-1",
                classification="aprovada",
                professional_compatibility=None,
            )
        )
        session.commit()
        assert _should_reconcile_profile_triage(prev_sig, profile, session) is True

    engine.dispose()


def test_xportal_index_deduplicates_across_portals_without_full_scans(tmp_path: Path) -> None:
    settings = _bootstrap_settings(tmp_path)
    engine = create_sqlite_wal_engine(settings.db_path)
    init_db_schema(engine)
    profile = MasterProfile.model_validate_json(settings.profile_path.read_text(encoding="utf-8"))
    criteria = SearchCriteria.model_validate_json(settings.criteria_path.read_text(encoding="utf-8"))
    triage_engine = DeterministicTriageEngine(
        criteria=criteria,
        blocked=BlockedCompaniesConfig(),
        profile=profile,
    )

    with Session(engine) as session:
        xportal_index = _build_xportal_index(session)
        job_a = RawJobInput(
            source="rss_local:portal_a",
            source_id="a1",
            title="Desenvolvedor Python Júnior",
            company="Empresa Alpha",
            url="https://portala.example.com/vagas/1",
            description="Vaga CLT com Python e SQL em modelo remoto.",
            workplace_mode="remoto",
        )
        opp1, _, created1 = upsert_and_triage_job(session, triage_engine, job_a, xportal_index=xportal_index)
        assert created1 is True

        job_b = RawJobInput(
            source="html_board:portal_b",
            source_id="b99",
            title="Desenvolvedor Python Júnior",
            company="Empresa Alpha",
            url="https://portalb.example.com/oportunidades/99",
            description="Outra descrição resumida da mesma vaga remota.",
            workplace_mode="remoto",
        )
        opp2, _, created2 = upsert_and_triage_job(session, triage_engine, job_b, xportal_index=xportal_index)
        assert created2 is False
        assert opp2.id == opp1.id

    engine.dispose()


def test_semicolon_geography_and_equal_hour_bounds() -> None:
    fixtures_dir = Path(__file__).resolve().parent / "fixtures" / "demo_examples"
    criteria = SearchCriteria.model_validate_json((fixtures_dir / "search_criteria.example.json").read_text(encoding="utf-8"))
    profile = MasterProfile.model_validate_json((fixtures_dir / "master_profile.example.json").read_text(encoding="utf-8"))
    engine = DeterministicTriageEngine(
        criteria=criteria,
        blocked=BlockedCompaniesConfig(),
        profile=profile,
    )
    assert engine.evaluate_geography("Pernambuco; Brasil") == ("pending", None)
    assert engine.evaluate_geography("São Paulo - SP; Rio de Janeiro - RJ") == ("outside", None)
    res = engine.evaluate(
        RawJobInput(
            source="rss_local:exemplo",
            title="Analista de Suporte Júnior",
            url="https://jobs.example.com/123",
            location="Recife - PE",
            workplace_mode="presencial",
            contract_hint="CLT",
            description="Horário 08:00 a 08:00 erro de digitação, atuação CLT com Python e SQL.",
        )
    )
    assert "Jornada alcança horário noturno/madrugada" not in res.hard_incompatibilities


def test_resume_generation_schema_omits_discarded_education_output() -> None:
    from app.adapters.llm.providers import RESUME_GENERATION_JSON_SCHEMA

    assert "education" not in RESUME_GENERATION_JSON_SCHEMA["properties"]
    assert "education" not in RESUME_GENERATION_JSON_SCHEMA["required"]




