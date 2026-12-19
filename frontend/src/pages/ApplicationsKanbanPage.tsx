import React, { useCallback, useEffect, useState } from 'react';
import { api, SERVER_DISCONNECTED_MESSAGE } from '../api/client';
import { handleExternalLinkClick } from '../utils/externalLinks';
import { IconCheck, IconClose, IconExternal, IconFile, IconSparkles, IconTrash } from '../components/Icons';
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

const bucketForStage = (stage: KanbanStage): ColumnBucket => {
  for (const col of COLUMNS) {
    if (col.stages.includes(stage)) return col.key;
  }
  return 'prep';
};

export const ApplicationsKanbanPage: React.FC<{
  onAdaptJob: (job: JobListItem, description: string) => Promise<void>;
  onActiveCountChange?: (count: number) => void;
}> = ({ onAdaptJob }) => {
  const [cards, setCards] = useState<ApplicationCard[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    const clear = () => setNotice((current) => current === SERVER_DISCONNECTED_MESSAGE ? null : current);
    window.addEventListener('resumatch:api-connected', clear);
    return () => window.removeEventListener('resumatch:api-connected', clear);
  }, []);

  const loadCards = useCallback(async () => {
    try {
      const res = await api.listApplications();
      setCards(res.items);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Erro ao carregar candidaturas.');
    }
  }, []);

  useEffect(() => {
    void loadCards();
  }, [loadCards]);

  const handleMoveStage = async (opportunityId: string, nextBucket: ColumnBucket) => {
    const col = COLUMNS.find((c) => c.key === nextBucket);
    if (!col) return;
    try {
      await api.transitionStage(opportunityId, {
        stage: col.targetStage,
        confirm_manual_submission: col.targetStage === 'enviada_manualmente',
      });
      await loadCards();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Não foi possível alterar o status.');
    }
  };

  const handleDelete = async (opportunityId: string) => {
    try {
      await api.deleteApplication(opportunityId);
      setCards((prev) => prev.filter((c) => c.opportunity_id !== opportunityId));
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Erro ao excluir candidatura.');
    }
  };

  return (
    <div className={styles.page}>
      {notice && (
        <div className="noticeBar" role="status">
          <span>{notice}</span>
          <button
            type="button"
            className="iconBtn"
            onClick={() => setNotice(null)}
            aria-label="Fechar aviso"
          >
            <IconClose size={15} />
          </button>
        </div>
      )}

      <div className={styles.board}>
        {COLUMNS.map((col) => {
          const colCards = cards.filter((c) => col.stages.includes(c.stage));
          return (
            <section key={col.key} className={styles.column}>
              <div className={styles.colHead}>
                <h2 className={styles.colTitle}>{col.title}</h2>
                <span className={styles.colCount}>{colCards.length}</span>
              </div>

              <div className={styles.cardsList}>
                {colCards.length === 0 ? (
                  <div className={styles.emptyCol}>Nenhuma candidatura</div>
                ) : (
                  colCards.map((card) => (
                    <article key={card.opportunity_id} className={styles.card}>
                      <div className={styles.cardTop}>
                        <div>
                          <div className={styles.cardTitle}>{card.job.title}</div>
                          <div className={styles.cardCompany}>
                            {card.job.company || 'Empresa não informada'}
                            {card.job.location ? ` · ${card.job.location}` : ''}
                          </div>
                        </div>

                        <button
                          type="button"
                          className="iconBtn"
                          title="Remover candidatura"
                          onClick={() => void handleDelete(card.opportunity_id)}
                        >
                          <IconTrash size={14} />
                        </button>
                      </div>

                      <div className={styles.cardFooter}>
                        <button type="button" className="btnSubtle btnSmall" onClick={async () => {
                          try {
                            const detail = await api.getJobDetail(card.opportunity_id);
                            await onAdaptJob(detail.opportunity, detail.opportunity.description_text || '');
                          } catch (err) {
                            setNotice(err instanceof Error ? err.message : 'Não foi possível abrir o Estúdio.');
                          }
                        }}>
                          <IconSparkles size={14} />
                          <span>Abrir no Estúdio</span>
                        </button>
                        {col.key === 'ready' && (
                          <div className={styles.quickActions}>
                            {card.job.original_url && !card.job.original_url.startsWith('https://manual.resumatch.local/') && !card.job.original_url.includes('vaga-manual.local') && (
                              <a
                                href={card.job.original_url}
                                onClick={(e) => handleExternalLinkClick(e, card.job.original_url)}
                                rel="noreferrer"
                                className="btnSubtle btnSmall"
                              >
                                <span>Abrir Vaga</span>
                                <IconExternal size={13} />
                              </a>
                            )}
                            <button type="button" className="btnGhost btnSmall" onClick={() => void handleMoveStage(card.opportunity_id, 'sent')}>
                              <IconCheck size={14} />
                              <span>Já enviei</span>
                            </button>
                          </div>
                        )}
                        <select
                          className={`select ${styles.stageSelect}`}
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

                        <div className={styles.linksGroup}>
                          {card.resume_version?.export_rel_path && (
                            <a
                              href={`/api/resumes/versions/${encodeURIComponent(
                                card.resume_version.id
                              )}/pdf`}
                              target="_blank"
                              rel="noreferrer"
                              className="iconBtn"
                              title="Abrir PDF vinculado"
                            >
                              <IconFile size={15} />
                            </a>
                          )}

                          {card.job.original_url && (
                            <a
                              href={card.job.original_url}
                              onClick={(e) => handleExternalLinkClick(e, card.job.original_url)}
                              rel="noreferrer"
                              className="iconBtn"
                              title="Abrir anúncio original"
                            >
                              <IconExternal size={15} />
                            </a>
                          )}
                        </div>
                      </div>
                    </article>
                  ))
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
};
