<div align="center">
<img src="docs/assets/logo.svg" width="88" alt="Logo Resumatch">

# Resumatch

**Menos ruído na busca. Mais intenção em cada candidatura.**

Estúdio local de vagas de Tecnologia, currículos A4 e acompanhamento de candidaturas — feito com foco em **IA aplicada, automação e privacidade real**.

[![CI](https://github.com/GustavoHFS/Resumatch/actions/workflows/ci-and-release.yml/badge.svg)](https://github.com/GustavoHFS/Resumatch/actions)
[![Python](https://img.shields.io/badge/Python-3.11+-3776AB?logo=python&logoColor=white)](https://python.org)
[![React](https://img.shields.io/badge/React-TypeScript-3178C6?logo=react)](frontend/)
[![MIT](https://img.shields.io/badge/Licença-MIT-eeeeee)](LICENSE)
[![Local first](https://img.shields.io/badge/Dados-local--first-262626)](#privacidade)

[**Experimentar a demonstração →**](https://gustavohfs.github.io/Resumatch/) · [**Baixar para Windows ↓**](https://github.com/GustavoHFS/Resumatch/releases/latest/download/Resumatch-Windows.zip)
</div>

## Por que este projeto existe?

O Resumatch nasceu de uma **necessidade real de uso próprio**: centralizar a busca por vagas para **iniciantes, estágios, trainees, bootcamps e posições júnior na área de Tecnologia**. Entre portais cheios de anúncios repetidos, cargos fora do foco e dezenas de versões de currículo, faltava uma ferramenta leve para organizar oportunidades e preparar uma candidatura por vez.

A ideia é simples: deixar a parte repetitiva com a automação e a IA, e manter as decisões com você. A IA ajuda a **organizar fatos reais** com clareza para recrutadores e sistemas ATS — sem inventar qualificações. A revisão final e o envio continuam sempre manuais.

## O que diferencia o Resumatch?

- **Triagem determinística (filtro sem chute):** antes de qualquer IA entrar em cena, o motor de regras analisa cada vaga automaticamente — descarta áreas fora de TI na coleta automática, respeita critérios de região/remoto e elimina duplicatas entre portais. Vagas coladas manualmente sempre são preservadas.
- **Privacidade por design ("envelope tarjado"):** pense no `PIIStripper` como um envelope com tarjas pretas. Antes de enviar o currículo para a IA, ele substitui nome, contatos, localização, CPF/CEP, empresas e instituições por códigos temporários (como `[[EMP_1]]` e `[[INST_1]]`). Quando o texto volta, o app preenche seus dados reais **localmente**, no seu próprio computador.
- **IA multiprovedor e resiliente:** suporte nativo a **Google Gemini**, **Groq**, **OpenRouter** e **GitHub Models** (além de fallback automático de modelos no Gemini). Se um serviço oscilar ou atingir cota, você não fica travado.
- **Validação ATS real:** todo PDF exportado em A4 passa por uma verificação automática com `pypdf` e gera hash SHA-256 antes de ficar vinculado ao cartão da vaga.

## Comece em 2 passos — Windows

**Pré-requisito:** Python 3.11+ instalado com “Add Python to PATH” e internet na primeira instalação. O launcher usa .NET Framework 4.x, normalmente já presente no Windows.

1. **[Baixe o ZIP da Release](https://github.com/GustavoHFS/Resumatch/releases/latest), extraia tudo e abra `Instalar.bat`.** Aguarde a instalação do ambiente Python e do Chromium para PDF. A Release já traz a interface compilada: **não precisa de Node.js**.
2. **Abra `Resumatch.exe`.** Preencha ou importe seu Currículo Base em PDF/DOCX, ajuste seus critérios e conecte uma chave de IA (Google Gemini, Groq, OpenRouter ou GitHub Models) se quiser adaptar currículos automaticamente.

> Não execute o aplicativo de dentro do ZIP. Para atualizar, feche o app, mantenha a pasta `user_data/` intacta e extraia os arquivos novos na mesma pasta — o instalador não apaga seus dados.

## Um fluxo, quatro abas

| Aba | O que você faz |
| --- | --- |
| **Vagas** | Busca, filtra ou cola anúncios. Foco em TI na coleta automática, com controle de remotas e ordem cronológica. |
| **Candidaturas** | Salva o que interessa em **A preparar** e acompanha cada etapa no Kanban até o envio manual. |
| **Estúdio** | Seleciona vagas salvas ou cola uma descrição avulsa. Adapta, revisa, escolhe a tipografia e exporta em A4 validado. |
| **Currículo Base** | Mantém sua fonte única de verdade, com importação direta de PDF/DOCX (com mascaramento local de PII) e edição. |

**Adaptar no Estúdio** salva a vaga antes de abrir o editor. Exportar um PDF validado vincula a versão ao cartão e muda **A preparar → Currículo pronto**. Marcar **Enviada** exige confirmação manual — nada de disparos em massa.

## Arquitetura

```mermaid
flowchart LR
    PORTAIS["Fontes públicas HTTPS"] --> TRI["Triagem determinística e deduplicação"]
    TRI --> DB[("SQLite WAL local")]
    DB --> K["Candidaturas salvas"]
    BASE["Currículo Base JSON"] --> P["PIIStripper local (envelope tarjado)"]
    K --> P
    P -->|"Texto mascarado"| G["IA multiprovedor (Gemini, Groq, OpenRouter, GitHub Models)"]
    G --> R["Reidratação local + revisão humana"]
    R --> A["HTML semântico A4 / Chromium"]
    A --> PDF["pypdf: validação ATS + SHA-256"]
    PDF --> K
    UI["React + TypeScript"] <--> API["FastAPI / SQLModel"]
    API <--> DB
```

**Stack:** Python 3.11+, FastAPI, Pydantic v2, SQLModel, SQLite WAL, httpx/truststore, selectolax, APScheduler, React 18, TypeScript, Vite, CSS Modules, Jinja2, Playwright e pypdf. O launcher C# abre o navegador padrão sem terminal visível. As integrações de IA usam HTTP leve, sem SDKs pesados.

## Privacidade

- **Local-first de verdade:** perfil, banco SQLite, configurações, backups e PDFs ficam em `user_data/`, totalmente ignorado pelo Git. Nunca publique essa pasta nem o arquivo `.env`.
- **Chaves fora dos backups:** alterações em `llm_settings.json` não entram nos backups automáticos em `user_data/backups/`, e desconectar um provedor limpa cópias antigas desse arquivo.
- **`PIIStripper` unificado:** tanto a adaptação de currículo quanto a importação de PDF/DOCX aplicam mascaramento determinístico de contatos, CPF/CEP, linhas rotuladas e identificadores antes de acionar qualquer IA externa. A reidratação ocorre apenas localmente.
- **Transparência de rede:** a coleta consulta portais públicos e a IA recebe apenas conteúdo mascarado. Ainda assim, revise descrições livres antes de enviar e consulte os termos do provedor de IA escolhido.
- **Barreira de publicação:** `scripts/check_privacy.py` bloqueia contatos, segredos, documentos, bancos e dados locais antes de qualquer commit.
- **Sem candidatura automática:** o foco é qualidade, não volume. Nenhum formulário é preenchido ou enviado sem ação manual.

O primeiro arranque usa **exemplos vazios** em `examples/`. Dados sintéticos ficam somente nos testes e na [vitrine estática](docs/), que funciona sem backend, sem IA e sem analytics.

## Desenvolvimento

Para compilar do código-fonte, instale também Node.js 22+ e execute `Instalar.bat`. Para rodar testes e validações:

```powershell
python -m venv .venv
.venv\Scripts\python -m pip install -e ".[dev]"
.venv\Scripts\python -m playwright install chromium-headless-shell
npm --prefix frontend ci
npm --prefix frontend run build
.venv\Scripts\pytest -v
.venv\Scripts\python scripts/check_privacy.py
```

Opcional: instale a proteção de commit com `.venv\Scripts\python scripts/install_hooks.py`. Para iniciar por terminal: `.venv\Scripts\python scripts/start_app.py`. A documentação interativa da API local fica em `/docs`.

### Docker

```sh
docker compose -f infra/docker-compose.yml up --build
```

Acesse `http://localhost:8000`. O volume aponta para `./user_data` na raiz. Para encerrar: `docker compose -f infra/docker-compose.yml down`.

### Estrutura

```text
Instalar.bat           instalação guiada para Windows
assets/                ícone do launcher
backend/app/           API, domínio, conectores, IA, privacidade e PDF A4
backend/tests/         testes isolados com dados sintéticos
frontend/              interface React/TypeScript
examples/              configurações iniciais neutras (sem dados pessoais)
infra/                 Dockerfile, Compose e regras de isolamento
scripts/               launcher, scanner de privacidade e empacotamento
docs/                  demonstração autocontida para GitHub Pages
.github/workflows/     CI e Release automática por tags v*
user_data/             PRIVADO, nunca versionado
Resumatch.exe          gerado localmente, nunca versionado
```

## CI, Releases e GitHub Pages

Pushes e PRs em `main` executam verificação de privacidade, testes e build da interface no Windows. Publicar uma tag `v*` (como `v2.5.0`) gera automaticamente o pacote `Resumatch-Windows.zip` contendo apenas arquivos públicos permitidos e a interface compilada.

Para publicar a vitrine: **Settings → Pages → Deploy from a branch → `main` → `/docs`**. Ela também abre diretamente em `docs/index.html`, sem servidor.

## Autoria e licença

Desenvolvido por **Gustavo Henrique Francisco da Silva**. [Licença MIT](LICENSE), Copyright © 2026. As fontes incluídas preservam sua [licença SIL Open Font License](docs/assets/fonts/LICENSE-OFL.txt).
