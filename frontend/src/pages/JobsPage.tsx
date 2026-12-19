import React, { useCallback, useEffect, useState } from 'react';
import { api, SERVER_DISCONNECTED_MESSAGE } from '../api/client';
import { handleExternalLinkClick } from '../utils/externalLinks';
import {
  IconAlertTriangle,
  IconCheck,
  IconClose,
  IconExternal,
  IconPlus,
  IconSearch,
  IconSparkles,
} from '../components/Icons';
import { useToast } from '../components/Toast';
import type {
  AssistedImportPayload,
  JobDetailResponse,
  JobListItem,
  SearchCriteria,
} from '../types/api';
import styles from './JobsPage.module.css';

interface Props {
  onAdaptJob: (
    job: JobListItem,
    descriptionText: string,
    opts?: { focusDescription?: boolean }
  ) => Promise<void>;
  onApplicationsChanged?: () => void;
}

const RECENCY_OPTIONS = [
  { value: '14d', label: 'Últimos 14 dias' },
  { value: '7d', label: 'Últimos 7 dias' },
  { value: '24h', label: 'Últimas 24h' },
  { value: 'all', label: 'Todo o histórico' },
];

const AREA_OPTIONS = [
  { value: '', label: 'Todas as áreas' },
  { value: 'ti_geral', label: 'TI Geral / Sistemas' },
  { value: 'suporte', label: 'Suporte & Infraestrutura' },
  { value: 'dev', label: 'Desenvolvimento' },
  { value: 'dados', label: 'Dados & BI' },
  { value: 'cybersec', label: 'Redes & Segurança' },
];

function normalizeLocationDisplay(rawLocation: string | null | undefined): string {
  const loc = (rawLocation || '').trim();
  if (!loc) return '';
  const cleaned = loc.replace(/,\s*Brasil$/i, '').replace(/,\s*Pernambuco$/i, ', PE').trim();
  return cleaned;
}

function buildJobMeta(job: JobListItem): string {
  const parts: string[] = [job.company || 'Empresa não informada'];
  const location = normalizeLocationDisplay(job.location);
  const normalizedLocation = location
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  if (location && normalizedLocation !== 'remoto' && normalizedLocation !== 'remote') {
    parts.push(location);
  }
  const workplace = job.labels?.workplace_label;
  if (job.workplace_mode && workplace && workplace !== 'Modalidade não informada') {
    parts.push(workplace);
  }
  if (job.source_label) {
    parts.push(`Via ${job.source_label}`);
  }
  return parts.join(' · ');
}

function isRecentUnderTwoHours(job: JobListItem): boolean {
  const label = (job.published_ago || '').trim().toLowerCase();
  if (!label) return false;
  if (/\b(agora|instante|min|minuto|minutos)\b/.test(label)) return true;
  const hourMatch = label.match(/(?:h[aá]\s+)?(\d+)\s*(?:h|hora|horas)\b/);
  if (hourMatch) {
    const hours = Number(hourMatch[1]);
    return Number.isFinite(hours) && hours < 2;
  }
  if (label.includes('1 hora')) return true;
  return false;
}

function stripDuplicateLeadingLines(job: {
  title?: string;
  company?: string | null;
  location?: string | null;
  description_text?: string;
}): string {
  const raw = (job.description_text || '').trim();
  if (!raw) return '';
  const titleNorm = (job.title || '').trim().toLowerCase();
  const companyNorm = (job.company || '').trim().toLowerCase();
  const locationNorm = (job.location || '').trim().toLowerCase();

  const lines = raw.split(/\r?\n/);
  let idx = 0;
  while (idx < lines.length) {
    const line = lines[idx].trim();
    if (!line) {
      idx += 1;
      continue;
    }
    const lower = line.toLowerCase();
    const isTitleRepeat = Boolean(titleNorm && lower === titleNorm);
    const isCompanyLine =
      /^empresa\s*:/i.test(line) &&
      (!companyNorm || lower.replace(/^empresa\s*:\s*/i, '').trim() === companyNorm);
    const isLocationLine =
      /^localidade\s*:/i.test(line) &&
      (!locationNorm || lower.replace(/^localidade\s*:\s*/i, '').trim() === locationNorm);
    if (isTitleRepeat || isCompanyLine || isLocationLine) {
      idx += 1;
      continue;
    }
    break;
  }
  return lines.slice(idx).join('\n').trim();
}

export function isIncompleteJobDescription(job: {
  title?: string;
  company?: string | null;
  location?: string | null;
  description_text?: string;
}): boolean {
  const cleaned = stripDuplicateLeadingLines(job);
  if (!cleaned) return true;
  const wordCount = cleaned.split(/\s+/).filter(Boolean).length;
  return cleaned.length < 120 || wordCount < 20;
}

const isValidPortalUrl = (url: string | null | undefined): boolean => {
  if (!url) return false;
  if (url.startsWith('https://manual.resumatch.local/')) return false;
  if (url.includes('vaga-manual.local')) return false;
  return true;
};

export const JobsPage: React.FC<Props> = ({ onAdaptJob, onApplicationsChanged }) => {
  const { showToast } = useToast();
  const [jobs, setJobs] = useState<JobListItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchingSources, setSearchingSources] = useState(false);

  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [recencyFilter, setRecencyFilter] = useState('14d');
  const [areaFilter, setAreaFilter] = useState('');
  const [criteria, setCriteria] = useState<SearchCriteria | null>(null);
  const [remoteActive, setRemoteActive] = useState(true);
  const [savingRemote, setSavingRemote] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<JobDetailResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [savedAppIds, setSavedAppIds] = useState<Set<string>>(new Set());

  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    const clear = () =>
      setNotice((current) => (current === SERVER_DISCONNECTED_MESSAGE ? null : current));
    window.addEventListener('resumatch:api-connected', clear);
    return () => window.removeEventListener('resumatch:api-connected', clear);
  }, []);

  const [showPasteModal, setShowPasteModal] = useState(false);
  const [savingPaste, setSavingPaste] = useState(false);
  const [pasteForm, setPasteForm] = useState<AssistedImportPayload>({
    url: '',
    title: '',
    company: '',
    location: '',
    description: '',
    workplace_mode: null,
  });

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    api
      .listApplications()
      .then((res) => {
        const ids = new Set((res.items || []).map((item) => item.opportunity_id));
        setSavedAppIds(ids);
      })
      .catch(() => {});
  }, []);

  const loadJobs = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      try {
        const res = await api.getJobs(
          {
            search: debouncedSearch || undefined,
            recency: recencyFilter,
            area_id: areaFilter || undefined,
            include_remote: remoteActive ? undefined : false,
            limit: 100,
          },
          signal
        );
        if (signal?.aborted) return;
        setJobs(res.items);
        setSelectedId((current) =>
          res.items.some((j) => j.id === current) ? current : res.items[0]?.id ?? null
        );
      } catch (err) {
        if (!signal?.aborted) {
          setNotice(err instanceof Error ? err.message : 'Não foi possível carregar as vagas.');
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [debouncedSearch, recencyFilter, areaFilter, remoteActive]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadJobs(controller.signal);
    return () => controller.abort();
  }, [loadJobs]);

  useEffect(() => {
    api
      .getCriteria()
      .then((loaded) => {
        setCriteria(loaded);
        setRemoteActive(loaded.include_remote !== false);
      })
      .catch(() => {});
  }, []);

  const handleToggleRemote = async () => {
    const next = !remoteActive;
    setRemoteActive(next);
    setSavingRemote(true);
    try {
      let current = criteria;
      if (!current) {
        current = await api.getCriteria();
      }
      const updated: SearchCriteria = { ...current, include_remote: next };
      await api.saveCriteria(updated);
      setCriteria(updated);
    } catch (err) {
      setRemoteActive(!next);
      setNotice(err instanceof Error ? err.message : 'Não foi possível salvar a preferência.');
    } finally {
      setSavingRemote(false);
    }
  };

  const visibleJobs = remoteActive
    ? jobs
    : jobs.filter((job) => job.workplace_mode !== 'remoto');

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    api
      .getJobDetail(selectedId)
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch(() => {
        if (!cancelled) setDetail(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  const handleRunDiscovery = async () => {
    setSearchingSources(true);
    setNotice(null);
    try {
      const res = await api.runDiscoveryNow(80);
      showToast({
        message:
          res.new_count > 0
            ? `${res.new_count} nova(s) vaga(s) recente(s) encontrada(s).`
            : `Busca concluída (${res.unique_count} vagas verificadas, nenhuma nova).`,
        tone: res.new_count > 0 ? 'success' : 'neutral',
      });
      await loadJobs();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Erro ao buscar vagas.');
    } finally {
      setSearchingSources(false);
    }
  };

  const handleSaveToApplications = async (opportunityId: string) => {
    try {
      await api.enqueueApplication(opportunityId);
      setSavedAppIds((prev) => new Set(prev).add(opportunityId));
      onApplicationsChanged?.();
      showToast({ message: 'Vaga salva em Candidaturas', tone: 'success' });
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Erro ao salvar candidatura.');
    }
  };

  const handlePasteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const adapt = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'adapt';
    setSavingPaste(true);
    try {
      const normalizedUrl = pasteForm.url.trim();
      const textLines = pasteForm.description
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const inferredTitle =
        textLines
          .find((line) => /^(?:cargo|vaga|título)\s*:/i.test(line))
          ?.replace(/^[^:]+:\s*/, '') ||
        textLines[0]?.slice(0, 180) ||
        'Vaga colada';
      const inferredCompany = textLines
        .find((line) => /^empresa\s*:/i.test(line))
        ?.replace(/^[^:]+:\s*/, '');
      const res = await api.importAssistedJob({
        ...pasteForm,
        url: normalizedUrl.startsWith('http://')
          ? normalizedUrl.replace(/^http:\/\//i, 'https://')
          : normalizedUrl,
        title: pasteForm.title?.trim() || inferredTitle,
        company: pasteForm.company?.trim() || inferredCompany,
        location: pasteForm.location?.trim() || undefined,
      });
      setShowPasteModal(false);
      setPasteForm({
        url: '',
        title: '',
        company: '',
        location: '',
        description: '',
        workplace_mode: null,
      });
      setSelectedId(res.opportunity_id);
      await loadJobs();
      if (adapt) {
        const selected = await api.getJobDetail(res.opportunity_id);
        await onAdaptJob(
          selected.opportunity,
          selected.opportunity.description_text || pasteForm.description
        );
      } else {
        showToast({ message: 'Vaga adicionada à lista', tone: 'success' });
      }
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Verifique os dados da vaga colada.');
    } finally {
      setSavingPaste(false);
    }
  };

  const matchedSkills = detail?.analysis?.matched_skills ?? [];
  const cleanedDescription = detail ? stripDuplicateLeadingLines(detail.opportunity) : '';
  const incompleteDescription = detail ? isIncompleteJobDescription(detail.opportunity) : false;
  const isDetailSaved = Boolean(detail && savedAppIds.has(detail.opportunity.id));
  const detailHasUrl = Boolean(detail && isValidPortalUrl(detail.opportunity.original_url));

  const countLabel =
    visibleJobs.length === 1
      ? '1 vaga encontrada'
      : `${visibleJobs.length} vagas encontradas`;

  return (
    <div className={styles.page}>
      {/* Single-row desktop toolbar */}
      <div className={styles.toolbar}>
        <div className={styles.searchWrap}>
          <span className={styles.searchIcon}>
            <IconSearch size={15} />
          </span>
          <input
            className={`input ${styles.searchInput}`}
            placeholder="Buscar por cargo, empresa ou cidade..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search && (
            <button
              type="button"
              className={styles.clearSearchBtn}
              aria-label="Limpar busca"
              title="Limpar busca"
              onClick={() => setSearch('')}
            >
              <IconClose size={13} />
            </button>
          )}
        </div>

        <select
          className={`select ${styles.toolbarSelect}`}
          value={recencyFilter}
          onChange={(e) => setRecencyFilter(e.target.value)}
          aria-label="Filtrar por data de publicação"
        >
          {RECENCY_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        <select
          className={`select ${styles.toolbarSelect}`}
          value={areaFilter}
          onChange={(e) => setAreaFilter(e.target.value)}
          aria-label="Filtrar por área"
        >
          {AREA_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        <button
          type="button"
          className={`${styles.remotePill} ${remoteActive ? styles.remotePillActive : ''}`}
          aria-pressed={remoteActive}
          aria-label={remoteActive ? 'Vagas remotas incluídas. Clique para ocultar.' : 'Vagas remotas ocultas. Clique para incluir.'}
          disabled={savingRemote}
          onClick={() => void handleToggleRemote()}
          title={remoteActive ? 'Vagas remotas ativadas — clique para ocultar' : 'Vagas remotas desativadas — clique para incluir'}
        >
          <span className={styles.remoteDot} aria-hidden="true" />
          <span>Remotas</span>
        </button>

        <button
          type="button"
          className="btn-secondary"
          disabled={searchingSources}
          onClick={() => void handleRunDiscovery()}
        >
          <span>{searchingSources ? 'Buscando...' : 'Buscar'}</span>
        </button>

        <button
          type="button"
          className="btn-secondary"
          onClick={() => setShowPasteModal(true)}
        >
          <IconPlus size={14} />
          <span>Colar Vaga</span>
        </button>
      </div>

      {/* Results metadata bar */}
      <div className={styles.metaBar}>
        <div className={styles.metaLeft}>
          <span>{loading || searchingSources ? 'Atualizando vagas...' : countLabel}</span>
          <span className={styles.metaSep}>·</span>
          <span>Filtros aplicados ao vivo</span>
        </div>
      </div>

      {notice && (
        <div className="noticeBar" role="status">
          <span>{notice}</span>
          <button
            type="button"
            className="btn-icon"
            onClick={() => setNotice(null)}
            aria-label="Fechar aviso"
            title="Fechar aviso"
          >
            <IconClose size={15} />
          </button>
        </div>
      )}

      {/* Master-Detail Split */}
      <div className={styles.split}>
        <div className={styles.listPanel}>
          {(loading || searchingSources) && visibleJobs.length === 0 ? (
            Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className={styles.skeletonCard} aria-hidden="true">
                <div className={styles.skeletonLine} style={{ width: '72%' }} />
                <div className={styles.skeletonLine} style={{ width: '48%', height: 10 }} />
              </div>
            ))
          ) : visibleJobs.length === 0 ? (
            <div className={`panel ${styles.empty}`}>
              <p>Nenhuma vaga listada para este filtro.</p>
              <div className={styles.emptyActions}>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    setSearch('');
                    setAreaFilter('');
                    setRecencyFilter('14d');
                  }}
                >
                  Limpar filtros
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => void handleRunDiscovery()}
                >
                  Buscar novas vagas
                </button>
              </div>
            </div>
          ) : (
            visibleJobs.map((job) => {
              const isRecent = isRecentUnderTwoHours(job);
              return (
                <button
                  key={job.id}
                  type="button"
                  className={`${styles.jobItem} ${
                    selectedId === job.id ? styles.jobItemActive : ''
                  }`}
                  onClick={() => setSelectedId(job.id)}
                >
                  <div className={styles.jobRowTop}>
                    <span className={styles.jobTitle}>{job.title}</span>
                    {job.published_ago && (
                      <span className={isRecent ? styles.badgeRecent : styles.badgeNeutral}>
                        {job.published_ago}
                      </span>
                    )}
                  </div>
                  <div className={styles.jobSub}>{buildJobMeta(job)}</div>
                </button>
              );
            })
          )}
        </div>

        <div className={styles.detailPanel}>
          {loadingDetail ? (
            <div className={styles.empty}>Carregando detalhes...</div>
          ) : !detail ? (
            <div className={styles.empty}>Selecione uma vaga para ler os detalhes.</div>
          ) : (
            <>
              <div className={styles.detailHeader}>
                <h2 className={styles.detailTitle}>{detail.opportunity.title}</h2>
                <div className={styles.detailMeta}>
                  {detail.opportunity.published_ago && (
                    <span
                      className={
                        isRecentUnderTwoHours(detail.opportunity)
                          ? styles.badgeRecent
                          : styles.badgeNeutral
                      }
                    >
                      {detail.opportunity.published_ago}
                    </span>
                  )}
                  <span>{buildJobMeta(detail.opportunity)}</span>
                </div>

                <div className={styles.ctaRow}>
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() =>
                      void onAdaptJob(
                        detail.opportunity,
                        cleanedDescription || detail.opportunity.description_text || ''
                      ).catch((err) =>
                        setNotice(err instanceof Error ? err.message : 'Erro ao salvar candidatura.')
                      )
                    }
                  >
                    <IconSparkles size={15} />
                    <span>Adaptar no Estúdio</span>
                  </button>

                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={isDetailSaved}
                    onClick={() => void handleSaveToApplications(detail.opportunity.id)}
                  >
                    {isDetailSaved && <IconCheck size={14} />}
                    <span>{isDetailSaved ? 'Salvo' : 'Salvar em Candidaturas'}</span>
                  </button>

                  {detailHasUrl && (
                    <a
                      href={detail.opportunity.original_url}
                      onClick={(e) => handleExternalLinkClick(e, detail.opportunity.original_url)}
                      rel="noreferrer"
                      className="btn-ghost"
                    >
                      <span>Link original</span>
                      <IconExternal size={14} />
                    </a>
                  )}
                </div>
              </div>

              {matchedSkills.length > 0 && (
                <div className={styles.matchedBlock}>
                  <span className="label">Competências identificadas no seu perfil</span>
                  <div className={styles.tagsWrap}>
                    {matchedSkills.map((sk) => (
                      <span key={sk} className="tag">
                        {sk}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {incompleteDescription ? (
                <div className={styles.warningCallout} role="status">
                  <div className={styles.warningHead}>
                    <span className={styles.warningIcon}>
                      <IconAlertTriangle size={16} />
                    </span>
                    <span>
                      Descrição incompleta capturada do portal. Cole o texto completo no Estúdio
                      antes de gerar com IA para evitar um currículo genérico.
                    </span>
                  </div>
                  <div className={styles.warningActions}>
                    <button
                      type="button"
                      className="btn-secondary btnSmall"
                      onClick={() =>
                        void onAdaptJob(
                          detail.opportunity,
                          cleanedDescription || detail.opportunity.description_text || '',
                          { focusDescription: true }
                        ).catch((err) =>
                          setNotice(err instanceof Error ? err.message : 'Erro ao abrir o Estúdio.')
                        )
                      }
                    >
                      Colar texto completo
                    </button>
                    {detailHasUrl && (
                      <a
                        href={detail.opportunity.original_url}
                        onClick={(e) => handleExternalLinkClick(e, detail.opportunity.original_url)}
                        rel="noreferrer"
                        className="btn-ghost btnSmall"
                      >
                        <span>Ver no portal</span>
                        <IconExternal size={13} />
                      </a>
                    )}
                  </div>
                </div>
              ) : (
                <div className={styles.descriptionText}>{cleanedDescription}</div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Paste Job Modal */}
      {showPasteModal && (
        <div className="overlay" onClick={() => setShowPasteModal(false)}>
          <form
            className="modal"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handlePasteSubmit}
          >
            <div className="modalHeader">
              <h2 className="modalTitle">Colar Vaga</h2>
              <button
                type="button"
                className="btn-icon"
                onClick={() => setShowPasteModal(false)}
                aria-label="Fechar"
                title="Fechar"
              >
                <IconClose size={16} />
              </button>
            </div>

            <div className={styles.grid2}>
              <div className="field">
                <label className="label">Cargo</label>
                <input
                  className="input"
                  placeholder="Ex.: Desenvolvedor Júnior"
                  value={pasteForm.title ?? ''}
                  onChange={(e) => setPasteForm({ ...pasteForm, title: e.target.value })}
                />
              </div>
              <div className="field">
                <label className="label">Empresa</label>
                <input
                  className="input"
                  placeholder="Nome da empresa"
                  value={pasteForm.company ?? ''}
                  onChange={(e) => setPasteForm({ ...pasteForm, company: e.target.value })}
                />
              </div>
            </div>

            <div className={styles.grid2}>
              <div className="field">
                <label className="label">Localização</label>
                <input
                  className="input"
                  placeholder="Ex.: São Paulo, SP ou Remoto"
                  value={pasteForm.location ?? ''}
                  onChange={(e) => setPasteForm({ ...pasteForm, location: e.target.value })}
                />
              </div>
              <div className="field">
                <label className="label">Link da vaga (https://)</label>
                <input
                  type="url"
                  className="input"
                  placeholder="Opcional: https://..."
                  value={pasteForm.url}
                  onChange={(e) => setPasteForm({ ...pasteForm, url: e.target.value })}
                />
              </div>
            </div>

            <div className="field">
              <label className="label">Descrição da vaga</label>
              <textarea
                required
                rows={6}
                className="textarea"
                placeholder="Cole aqui as atividades e os requisitos da vaga..."
                value={pasteForm.description}
                onChange={(e) => setPasteForm({ ...pasteForm, description: e.target.value })}
              />
            </div>

            <div className="modalFooter">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setShowPasteModal(false)}
              >
                Cancelar
              </button>
              <button type="submit" value="add" className="btn-secondary" disabled={savingPaste}>
                {savingPaste ? 'Salvando...' : 'Adicionar Vaga'}
              </button>
              <button type="submit" value="adapt" className="btn-primary" disabled={savingPaste}>
                Adicionar e Adaptar Currículo
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
