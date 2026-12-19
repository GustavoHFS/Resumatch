import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, SERVER_DISCONNECTED_MESSAGE } from '../api/client';
import { handleExternalLinkClick } from '../utils/externalLinks';
import {
  IconCheck,
  IconClose,
  IconExternal,
  IconFile,
  IconGripVertical,
  IconPencil,
  IconSparkles,
  IconTrash,
} from '../components/Icons';
import { useToast } from '../components/Toast';
import type { ApplicationCard, JobListItem, KanbanStage } from '../types/api';
import styles from './ApplicationsKanbanPage.module.css';

type ColumnBucket = 'prep' | 'ready' | 'sent' | 'archived';

const COLUMNS: Array<{
  key: ColumnBucket;
  title: string;
  stages: KanbanStage[];
  targetStage: KanbanStage;
}> = [
  {
    key: 'prep',
    title: 'A preparar',
    stages: ['descoberta', 'candidatura_a_preparar'],
    targetStage: 'candidatura_a_preparar',
  },
  {
    key: 'ready',
    title: 'Currículo pronto',
    stages: ['curriculo_preparado', 'aguardando_envio_manual'],
    targetStage: 'curriculo_preparado',
  },
  {
    key: 'sent',
    title: 'Enviada',
    stages: ['enviada_manualmente'],
    targetStage: 'enviada_manualmente',
  },
  {
    key: 'archived',
    title: 'Arquivada',
    stages: ['encerrada_ou_descartada'],
    targetStage: 'encerrada_ou_descartada',
  },
];

const MONTHS_PT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

const bucketForStage = (stage: KanbanStage): ColumnBucket => {
  for (const col of COLUMNS) {
    if (col.stages.includes(stage)) return col.key;
  }
  return 'prep';
};

const isValidExternalUrl = (url: string | null | undefined): boolean => {
  if (!url) return false;
  if (url.startsWith('https://manual.resumatch.local/')) return false;
  if (url.includes('vaga-manual.local')) return false;
  return true;
};

const formatContextualDate = (card: ApplicationCard, bucket: ColumnBucket): string | null => {
  let raw: string | null | undefined = card.updated_at;
  let prefix = 'Salva em';
  if (bucket === 'sent') {
    raw = card.user_confirmed_at || card.updated_at;
    prefix = 'Enviada em';
  } else if (bucket === 'ready') {
    raw = card.resume_version?.created_at || card.updated_at;
    prefix = 'Pronta em';
  } else if (bucket === 'archived') {
    raw = card.updated_at;
    prefix = 'Arquivada em';
  }
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  const day = parsed.getDate();
  const month = MONTHS_PT[parsed.getMonth()];
  if (!month) return null;
  return `${prefix} ${day} ${month}`;
};

const formatActiveSummary = (count: number): string => {
  if (count === 0) return '0 candidaturas ativas · Arraste cards entre colunas';
  if (count === 1) return '1 ativa · Arraste cards entre colunas';
  return `${count} ativas · Arraste cards entre colunas`;
};

const SELECT_MIN_WIDTH: Record<ColumnBucket, string> = {
  prep: '122px',
  ready: '112px',
  sent: '112px',
  archived: '118px',
};

export const ApplicationsKanbanPage: React.FC<{
  onAdaptJob: (
    job: JobListItem,
    description: string,
    opts?: { focusDescription?: boolean }
  ) => Promise<void>;
  onActiveCountChange?: (count: number) => void;
}> = ({ onAdaptJob, onActiveCountChange }) => {
  const { showToast } = useToast();
  const [cards, setCards] = useState<ApplicationCard[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [archiveExpanded, setArchiveExpanded] = useState(false);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<ColumnBucket | null>(null);
  const [editingCompanyId, setEditingCompanyId] = useState<string | null>(null);
  const [companyDraft, setCompanyDraft] = useState('');
  const pendingDeletesRef = useRef<Map<string, number>>(new Map());
  const archiveInitializedRef = useRef(false);

  useEffect(() => {
    const clear = () =>
      setNotice((current) => (current === SERVER_DISCONNECTED_MESSAGE ? null : current));
    window.addEventListener('resumatch:api-connected', clear);
    return () => window.removeEventListener('resumatch:api-connected', clear);
  }, []);

  const syncCounts = useCallback(
    (items: ApplicationCard[]) => {
      const activeCount = items.filter((c) => bucketForStage(c.stage) !== 'archived').length;
      onActiveCountChange?.(activeCount);
    },
    [onActiveCountChange]
  );

  const loadCards = useCallback(async () => {
    try {
      const res = await api.listApplications();
      const filtered = res.items.filter((c) => !pendingDeletesRef.current.has(c.opportunity_id));
      setCards(filtered);
      syncCounts(filtered);
      if (!archiveInitializedRef.current) {
        archiveInitializedRef.current = true;
        const hasArchived = filtered.some((c) => bucketForStage(c.stage) === 'archived');
        if (hasArchived) setArchiveExpanded(true);
      }
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Erro ao carregar candidaturas.');
    }
  }, [syncCounts]);

  useEffect(() => {
    void loadCards();
  }, [loadCards]);

  useEffect(() => {
    return () => {
      pendingDeletesRef.current.forEach((timerId, oppId) => {
        window.clearTimeout(timerId);
        void api.deleteApplication(oppId).catch((err) => {
          showToast({
            message: err instanceof Error ? err.message : 'Não foi possível concluir a exclusão da candidatura.',
            tone: 'danger',
          });
        });
      });
      pendingDeletesRef.current.clear();
    };
  }, [showToast]);

  const handleMoveStage = useCallback(
    async (opportunityId: string, nextBucket: ColumnBucket) => {
      const col = COLUMNS.find((c) => c.key === nextBucket);
      if (!col) return;
      if (nextBucket === 'archived') {
        setArchiveExpanded(true);
      }
      try {
        await api.transitionStage(opportunityId, {
          stage: col.targetStage,
          confirm_manual_submission: col.targetStage === 'enviada_manualmente',
        });
        await loadCards();
      } catch (err) {
        setNotice(err instanceof Error ? err.message : 'Não foi possível alterar o status.');
      }
    },
    [loadCards]
  );

  const handleDelete = (card: ApplicationCard) => {
    const oppId = card.opportunity_id;
    const originalIndex = cards.findIndex((c) => c.opportunity_id === oppId);
    if (originalIndex === -1) return;

    const updated = cards.filter((c) => c.opportunity_id !== oppId);
    setCards(updated);
    syncCounts(updated);

    const existingTimer = pendingDeletesRef.current.get(oppId);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
    }

    const timerId = window.setTimeout(() => {
      pendingDeletesRef.current.delete(oppId);
      void api.deleteApplication(oppId).catch((err) => {
        setNotice(err instanceof Error ? err.message : 'Erro ao excluir candidatura.');
        void loadCards();
      });
    }, 6000);

    pendingDeletesRef.current.set(oppId, timerId);

    showToast({
      message: 'Candidatura removida',
      tone: 'neutral',
      actionLabel: 'Desfazer',
      durationMs: 6000,
      onAction: () => {
        const activeTimer = pendingDeletesRef.current.get(oppId);
        if (activeTimer !== undefined) {
          window.clearTimeout(activeTimer);
          pendingDeletesRef.current.delete(oppId);
        }
        setCards((prev) => {
          if (prev.some((c) => c.opportunity_id === oppId)) return prev;
          const next = [...prev];
          const insertAt = Math.min(Math.max(0, originalIndex), next.length);
          next.splice(insertAt, 0, card);
          syncCounts(next);
          return next;
        });
      },
    });
  };

  const startEditCompany = (card: ApplicationCard) => {
    setEditingCompanyId(card.opportunity_id);
    setCompanyDraft(card.job.company || '');
  };

  const commitCompanyEdit = (opportunityId: string) => {
    const trimmed = companyDraft.trim();
    setCards((prev) =>
      prev.map((c) =>
        c.opportunity_id === opportunityId
          ? { ...c, job: { ...c.job, company: trimmed || null } }
          : c
      )
    );
    setEditingCompanyId(null);
  };

  const handleDragStart = (e: React.DragEvent, opportunityId: string) => {
    setDraggingId(opportunityId);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', opportunityId);
  };

  const handleDragEnd = () => {
    setDraggingId(null);
    setDragOverCol(null);
  };

  const handleColumnDragOver = (e: React.DragEvent, bucket: ColumnBucket) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dragOverCol !== bucket) {
      setDragOverCol(bucket);
    }
  };

  const handleColumnDrop = (e: React.DragEvent, bucket: ColumnBucket) => {
    e.preventDefault();
    const oppId = e.dataTransfer.getData('text/plain') || draggingId;
    setDragOverCol(null);
    setDraggingId(null);
    if (!oppId) return;
    const card = cards.find((c) => c.opportunity_id === oppId);
    if (!card || bucketForStage(card.stage) === bucket) return;
    if (bucket === 'archived') {
      setArchiveExpanded(true);
    }
    void handleMoveStage(oppId, bucket);
  };

  const archivedCount = cards.filter((c) => bucketForStage(c.stage) === 'archived').length;
  const activeCount = cards.length - archivedCount;

  const openStudioForCard = async (card: ApplicationCard) => {
    try {
      const detail = await api.getJobDetail(card.opportunity_id);
      await onAdaptJob(detail.opportunity, detail.opportunity.description_text || '');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Não foi possível abrir o Estúdio.');
    }
  };

  return (
    <div className={styles.page}>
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

      <div className={styles.boardToolbar}>
        <span className={styles.summaryText}>{formatActiveSummary(activeCount)}</span>
        <button
          type="button"
          className={`${styles.archiveToggle} ${archiveExpanded ? styles.archiveToggleActive : ''}`}
          aria-pressed={archiveExpanded}
          onClick={() => setArchiveExpanded((prev) => !prev)}
        >
          <span>Arquivada ({archivedCount})</span>
        </button>
      </div>

      <div
        className={`${styles.board} ${archiveExpanded ? styles.boardExpanded : styles.boardCollapsed}`}
      >
        {COLUMNS.map((col) => {
          const colCards = cards.filter((c) => col.stages.includes(c.stage));
          const isDropTarget = dragOverCol === col.key;

          if (col.key === 'archived' && !archiveExpanded) {
            return (
              <button
                key={col.key}
                type="button"
                className={`${styles.archiveRail} ${isDropTarget ? styles.dropActive : ''}`}
                aria-label="Expandir coluna Arquivada"
                title="Expandir coluna Arquivada"
                onClick={() => setArchiveExpanded(true)}
                onDragOver={(e) => handleColumnDragOver(e, 'archived')}
                onDragLeave={() => setDragOverCol((prev) => (prev === 'archived' ? null : prev))}
                onDrop={(e) => handleColumnDrop(e, 'archived')}
              >
                <span className={styles.colCount}>{archivedCount}</span>
                <span className={styles.archiveRailLabel}>Arquivada</span>
              </button>
            );
          }

          return (
            <section
              key={col.key}
              className={`${styles.column} ${isDropTarget ? styles.dropActive : ''}`}
              onDragOver={(e) => handleColumnDragOver(e, col.key)}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setDragOverCol((prev) => (prev === col.key ? null : prev));
                }
              }}
              onDrop={(e) => handleColumnDrop(e, col.key)}
            >
              <div className={styles.colHead}>
                <h2 className={styles.colTitle}>{col.title}</h2>
                <span className={styles.colCount}>{colCards.length}</span>
              </div>

              <div className={styles.cardsList}>
                {colCards.length === 0 ? (
                  <div className={styles.emptyCol}>Nenhuma candidatura</div>
                ) : (
                  colCards.map((card) => {
                    const hasPdf = Boolean(card.resume_version?.export_rel_path);
                    const hasUrl = isValidExternalUrl(card.job.original_url);
                    const showMoveSelect = col.key === 'ready';
                    const hasLevel2 = hasPdf || hasUrl || showMoveSelect;
                    const dateLabel = formatContextualDate(card, col.key);
                    const isEditingCompany = editingCompanyId === card.opportunity_id;
                    const companyMissing = !card.job.company?.trim();

                    return (
                      <article
                        key={card.opportunity_id}
                        className={`${styles.card} ${
                          draggingId === card.opportunity_id ? styles.cardDragging : ''
                        }`}
                        draggable={!isEditingCompany}
                        onDragStart={(e) => handleDragStart(e, card.opportunity_id)}
                        onDragEnd={handleDragEnd}
                      >
                        {/* 1. Cabeçalho */}
                        <div className={styles.cardHeader}>
                          <span className={styles.gripHandle} aria-hidden="true">
                            <IconGripVertical size={14} />
                          </span>
                          <div className={styles.cardTitle}>{card.job.title}</div>
                          <button
                            type="button"
                            className={styles.deleteBtn}
                            aria-label="Remover candidatura"
                            title="Remover candidatura"
                            onClick={() => handleDelete(card)}
                          >
                            <IconTrash size={14} />
                          </button>
                        </div>

                        {/* 2. Metadados (empresa editável inline + localidade) */}
                        <div className={styles.cardMeta}>
                          {isEditingCompany ? (
                            <input
                              type="text"
                              className={styles.inlineCompanyInput}
                              value={companyDraft}
                              autoFocus
                              placeholder="Nome da empresa"
                              aria-label="Editar empresa"
                              onChange={(e) => setCompanyDraft(e.target.value)}
                              onBlur={() => commitCompanyEdit(card.opportunity_id)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  commitCompanyEdit(card.opportunity_id);
                                } else if (e.key === 'Escape') {
                                  setEditingCompanyId(null);
                                }
                              }}
                            />
                          ) : (
                            <button
                              type="button"
                              className={`${styles.companyBtn} ${
                                companyMissing ? styles.companyMissing : ''
                              }`}
                              title="Clique para editar empresa"
                              onClick={() => startEditCompany(card)}
                            >
                              <span>{card.job.company?.trim() || 'Empresa não informada'}</span>
                              <IconPencil size={12} className={styles.pencilIcon} />
                            </button>
                          )}
                          {card.job.location && (
                            <span className={styles.locationText}> · {card.job.location}</span>
                          )}
                        </div>

                        {/* 3. Data contextual */}
                        {dateLabel && <div className={styles.cardDate}>{dateLabel}</div>}

                        {/* 4. Divisor + 5. Rodapé em 2 níveis */}
                        <div className={styles.cardDivider}>
                          <div className={styles.footerLevel1}>
                            {col.key === 'ready' ? (
                              <>
                                <button
                                  type="button"
                                  className="btn-primary btnSmall"
                                  onClick={() => void handleMoveStage(card.opportunity_id, 'sent')}
                                >
                                  <IconCheck size={14} />
                                  <span>Já enviei</span>
                                </button>
                                <button
                                  type="button"
                                  className="btn-secondary btnSmall"
                                  onClick={() => void openStudioForCard(card)}
                                >
                                  <IconSparkles size={14} />
                                  <span>Abrir no Estúdio</span>
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="btn-secondary btnSmall"
                                  onClick={() => void openStudioForCard(card)}
                                >
                                  <IconSparkles size={14} />
                                  <span>Abrir no Estúdio</span>
                                </button>
                                <select
                                  className={`select ${styles.stageSelect}`}
                                  style={{ minWidth: SELECT_MIN_WIDTH[col.key] }}
                                  value={bucketForStage(card.stage)}
                                  aria-label="Mover status"
                                  onChange={(e) =>
                                    void handleMoveStage(
                                      card.opportunity_id,
                                      e.target.value as ColumnBucket
                                    )
                                  }
                                >
                                  {COLUMNS.map((opt) => (
                                    <option key={opt.key} value={opt.key}>
                                      {opt.title}
                                    </option>
                                  ))}
                                </select>
                              </>
                            )}
                          </div>

                          {hasLevel2 && (
                            <div className={styles.footerLevel2}>
                              <div className={styles.utilLeft}>
                                {hasPdf && card.resume_version && (
                                  <a
                                    href={`/api/resumes/versions/${encodeURIComponent(
                                      card.resume_version.id
                                    )}/pdf`}
                                    target="_blank"
                                    rel="noreferrer"
                                    className={styles.pdfPill}
                                    title="Abrir PDF pronto"
                                  >
                                    <IconFile size={13} />
                                    <span>PDF pronto</span>
                                  </a>
                                )}
                              </div>

                              <div className={styles.utilRight}>
                                {showMoveSelect && (
                                  <select
                                    className={styles.compactMoveSelect}
                                    value=""
                                    aria-label="Mover candidatura"
                                    onChange={(e) => {
                                      const val = e.target.value as ColumnBucket;
                                      if (val) void handleMoveStage(card.opportunity_id, val);
                                    }}
                                  >
                                    <option value="">Mover ▾</option>
                                    <option value="prep">A preparar</option>
                                    <option value="sent">Enviada</option>
                                    <option value="archived">Arquivada</option>
                                  </select>
                                )}

                                {hasUrl && (
                                  <a
                                    href={card.job.original_url}
                                    onClick={(e) => handleExternalLinkClick(e, card.job.original_url)}
                                    rel="noreferrer"
                                    className={styles.externalLink}
                                    aria-label="Abrir vaga original"
                                    title="Abrir vaga original"
                                  >
                                    <span>Vaga</span>
                                    <IconExternal size={13} />
                                  </a>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      </article>
                    );
                  })
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
};
