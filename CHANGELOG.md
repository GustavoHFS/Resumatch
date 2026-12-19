# Changelog

Todas as mudanças relevantes do **Resumatch** são documentadas neste arquivo.
O projeto segue versionamento semântico (`MAJOR.MINOR.PATCH`).

## [2.5.0] - 2026-12-19

Release consolidando todas as melhorias de interface, privacidade, foco em vagas de TI, estabilidade, documentação e organização desde a `v2.4.0`.

### Adicionado
- **Launcher em janela independente (app-mode):** o `Resumatch.exe` agora abre a aplicação em janela dedicada sem depender de aba comum do navegador (`8180b16`).
- **Sistema visual e acessibilidade:** tokens de design, alternância de contraste, navbar alinhada, consistência de ícones e componente de notificações (`Toast`) (`659f92a`).
- **Filtro 100% focado em TI na coleta automática:** allowlist positiva (`TECH_ROLE_TERMS`) e ampliação de `NON_TECH_ROLE_TERMS` em `backend/app/domain/triage_engine.py`, barrando automaticamente vagas não técnicas e docentes (ex.: *Professor de Programação*, *Jardinagem*, *Marketing*, *Finanças*, *Mecânico* e *Instalador*). Vagas coladas manualmente seguem sempre preservadas.
- **Proteção reforçada de PII na importação de currículo:** `strip_pii_for_profile_import` passou a mascarar também CPF, CEP e linhas rotuladas de identificadores (nome, endereço, empresa, instituição, CPF e RG) antes de acionar qualquer provedor de IA.
- **Suporte a cancelamento e retentativas seguras no frontend:** `AbortSignal` / `AbortController` em `getJobDetail` (`ResumeStudioPage.tsx`), diferenciação entre cancelamento do chamador e timeout interno (408) e retentativas com backoff para requisições `GET` em `frontend/src/api/client.ts`.
- **Otimização do SQLite WAL:** adicionados `PRAGMA temp_store=MEMORY` e `PRAGMA cache_size=-64000` em `backend/app/core/database.py`.
- **Nova vitrine no `README.md`:** apresentação reorganizada para RH e Devs, destacando IA multiprovedor, automação e privacidade com analogias simples (como o `PIIStripper` descrito como *"envelope tarjado"*), requisito `Python 3.11+` e remoção da nota desatualizada sobre a primeira tag `v*`.
- **Vitrine estática (GitHub Pages):** atualização em tema dark com destaques de IA/automação e seção de Q&A técnica (`6ebb6a2`).

### Alterado
- **Segurança de chaves de API:** todas as gravações em `llm_settings.json` agora usam `create_backup=False` (evitando cópias de segredos em `user_data/backups/`), e os endpoints de desconexão limpam backups antigos desse arquivo via `purge_backups_for_stem`.
- **Fontes de busca mais limpas:** `glassdoor_br`, `indeed_br` e `trabalha_brasil` desativados por padrão em `backend/tests/fixtures/demo_examples/sources.example.json` (mantendo definições disponíveis para quem quiser reativar).
- **Extração factual de experiências pela IA:** prompt em `backend/app/adapters/llm/providers.py` flexibilizado para gerar apenas destaques reais suportados pela fonte (tipicamente 2 a 6 bullets), sem inflar fatos para preencher espaço.
- **Redesign de páginas e navegação:**
  - **Candidaturas (Kanban):** novos cards, prevenção de overflow, trilho retrátil de arquivadas e toast de desfazer (`7361127`).
  - **Currículo Base:** travamento de ações repetíveis, grids proporcionais e barra sticky de salvamento (`515b8f8`).
  - **Vagas:** destaque do card ativo, badges de recência, painel sticky, alerta de descrição incompleta (`ca1434a`), rótulo explícito **"Remotas"** e preservação da lista visível durante nova busca.
  - **Estúdio:** altura equalizada, resumo da base, ajustes de zoom, estados desabilitados (`6d3e784`), estabilização da scrollbar/largura das abas e correção do wireframe A4 (`c47de6d`).
  - **Navbar:** extremidades fixas, indicador animado de aba e transição suave entre páginas (`6aa25bf`).
- **Unificação de versão e limites:**
  - Versão sincronizada em `2.5.0` em `pyproject.toml`, `backend/app/core/config.py`, `scripts/start_app.py`, `scripts/build_launcher_exe.py` e `backend/app/connectors/sources.py`.
  - Limite `MAX_REQUESTS_BUDGET_LIMIT = 200` unificado em `backend/app/api/jobs_routes.py`.
- **Organização de scripts:** migrações históricas movidas de `scripts/` para `scripts/migrations/` (`migrate_legacy_workspace.py`, `migrate_profile_v2.py` e `migrate_sources_and_db_v21.py`), com ajuste de `REPO_ROOT` para `parents[2]` e atualização do import em `backend/tests/test_phase0_schemas_and_privacy.py`.

### Corrigido
- **CI (TypeScript):** corrigido `tone: 'error'` para `tone: 'danger'` em `frontend/src/pages/ApplicationsKanbanPage.tsx` (compatível com `ToastTone`), restaurando o build no `ubuntu-latest` e `windows-latest`.
- **Timeout na geração de PDF:** `page.pdf(...)` protegido por `asyncio.wait_for` em `backend/app/adapters/pdf/browser_manager.py`.
- **Lifecycle e desligamento seguro:** `lifecycle_status` expõe `"busy"` quando uma coleta está em andamento; `scripts/start_app.py` respeita esse estado antes de encerrar; beacon duplicado de `beforeunload` removido em `frontend/src/App.tsx`.
- **Contagem de expurgo na reconciliação:** `reconcile_triage_in_sqlite` agora classifica lixo de portal (`is_garbage_job_candidate`) antes de `is_non_tech_role`, mantendo métricas corretas.
- **Variações de cargos de suporte na allowlist de TI:** incluídas `analista de suporte`, `tecnico de suporte`, `estagio em suporte`, `auxiliar de suporte` e `suporte n1/n2/n3` em `TECH_ROLE_TERMS`.
- **Parsing de datas:** `bool` deixa de ser interpretado como timestamp e a regex de datas relativas passa a exigir prefixo ou sufixo temporal em `backend/app/domain/date_utils.py`.
- **Estado do Estúdio e exclusão no Kanban:** reset de `draftOpportunityId` ao trocar de vaga no Estúdio e notificação via toast caso uma exclusão pendente falhe ao desmontar o Kanban.
- **Atualização de critérios de busca:** evita recalcular toda a triagem no SQLite quando apenas `include_remote` muda e ignora gravações idênticas (`skip_if_unchanged=True`).
