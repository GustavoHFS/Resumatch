import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, createEmptyMasterProfile, normalizeMasterProfile, SERVER_DISCONNECTED_MESSAGE } from '../api/client';
import {
  IconCheck,
  IconChevronDown,
  IconClose,
  IconFile,
  IconPlus,
  IconTrash,
  IconUpload,
} from '../components/Icons';
import { useToast } from '../components/Toast';
import { EducationOrderButtons } from '../components/EducationOrderButtons';
import type { MasterProfile } from '../types/api';
import styles from './BaseResumePage.module.css';

interface Props {
  profile: MasterProfile | null;
  onProfileSaved: (updated: MasterProfile) => void;
}

type SectionKey =
  | 'personal'
  | 'summary'
  | 'experiences'
  | 'education'
  | 'courses'
  | 'projects'
  | 'skills'
  | 'languages';

const ANCHOR_ITEMS: Array<{ key: SectionKey; label: string }> = [
  { key: 'personal', label: 'Dados' },
  { key: 'summary', label: 'Resumo' },
  { key: 'experiences', label: 'Experiência' },
  { key: 'education', label: 'Formação' },
  { key: 'courses', label: 'Cursos' },
  { key: 'projects', label: 'Projetos' },
  { key: 'skills', label: 'Competências' },
  { key: 'languages', label: 'Idiomas' },
];

interface AccordionProps {
  id: string;
  title: string;
  meta: string;
  isOpen: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}

const AccordionBox: React.FC<AccordionProps> = ({ id, title, meta, isOpen, onToggle, children }) => (
  <section id={id} className={styles.accordion}>
    <button
      type="button"
      className={styles.accordionTrigger}
      aria-expanded={isOpen}
      onClick={onToggle}
    >
      <div className={styles.accordionLeft}>
        <h2 className={styles.accordionTitle}>{title}</h2>
        <span className={styles.countBadge}>{meta}</span>
      </div>
      <span className={`chevron ${isOpen ? 'chevronOpen' : ''}`}>
        <IconChevronDown size={16} />
      </span>
    </button>
    <div className={`accordionCollapse ${isOpen ? 'accordionCollapseOpen' : ''}`}>
      <div className="accordionCollapseInner">
        <div className={styles.accordionBody}>{children}</div>
      </div>
    </div>
  </section>
);

const makeId = (prefix: string) => `${prefix}_${Math.random().toString(36).slice(2, 9)}`;

const cleanUrlForDisplay = (url: string): string => {
  const trimmed = (url || '').trim();
  return trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
};

function validSaveDraft(draft: MasterProfile): MasterProfile | null {
  if (draft.header.full_name.trim().length < 2 || draft.header.full_name.length > 140) return null;
  if (draft.header.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(draft.header.email)) return null;
  if (draft.header.links.some((link) => !link.label.trim() || !/^https:\/\/[^\s.]+\.[^\s]+$/.test(link.url))) return null;
  if (draft.projects.some((prj) => prj.url && !/^https:\/\/[^\s.]+\.[^\s]+$/.test(prj.url))) return null;
  const required = [
    ...draft.experiences.map((x) => [x.role, x.company, x.period, x.location, x.description]),
    ...draft.education.map((x) => [x.degree, x.institution, x.period, x.details]),
    ...draft.courses.map((x) => [x.title, x.institution, x.workload, x.completion_date, x.description]),
    ...draft.projects.map((x) => [x.name, x.url ?? '', x.description]),
    ...draft.languages.map((x) => [x.language, x.proficiency]),
  ];
  if (required.some(([title, ...rest]) => !title.trim() && rest.some((x) => x.trim()))) return null;
  return {
    ...draft,
    experiences: draft.experiences.filter((x) => x.role.trim()),
    education: draft.education.filter((x) => x.degree.trim()),
    courses: draft.courses.filter((x) => x.title.trim()),
    projects: draft.projects.filter((x) => x.name.trim()),
    languages: draft.languages.filter((x) => x.language.trim()),
  };
}

export const BaseResumePage: React.FC<Props> = ({ profile, onProfileSaved }) => {
  const { showToast } = useToast();
  const [draft, setDraft] = useState<MasterProfile | null>(
    profile ? normalizeMasterProfile(profile) : null
  );
  const [loading, setLoading] = useState<boolean>(!profile);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [openSections, setOpenSections] = useState<Record<SectionKey, boolean>>({
    personal: true,
    summary: true,
    experiences: true,
    education: true,
    courses: false,
    projects: false,
    skills: true,
    languages: false,
  });
  const [expandedLinkDisplay, setExpandedLinkDisplay] = useState<Record<number, boolean>>({});
  const [newSkillText, setNewSkillText] = useState('');
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importingFileName, setImportingFileName] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastSavedSnapshot, setLastSavedSnapshot] = useState(
    profile ? JSON.stringify(normalizeMasterProfile(profile)) : ''
  );

  const currentDraftRef = useRef(draft);
  currentDraftRef.current = draft;
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const clear = () =>
      setNotice((current) => (current === SERVER_DISCONNECTED_MESSAGE ? null : current));
    window.addEventListener('resumatch:api-connected', clear);
    return () => window.removeEventListener('resumatch:api-connected', clear);
  }, []);

  const fetchProfileDirectly = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const fresh = await api.getProfile();
      if (!currentDraftRef.current) setDraft(fresh);
      setLastSavedSnapshot(JSON.stringify(fresh));
      onProfileSaved(fresh);
    } catch (err) {
      setLoadError(
        err instanceof Error
          ? err.message
          : 'Não foi possível carregar o Currículo Base local.'
      );
    } finally {
      setLoading(false);
    }
  }, [onProfileSaved]);

  useEffect(() => {
    if (profile) {
      const normalized = normalizeMasterProfile(profile);
      if (!currentDraftRef.current) {
        setDraft(normalized);
        setLastSavedSnapshot(JSON.stringify(normalized));
      }
      setLoadError(null);
      setLoading(false);
    } else if (!currentDraftRef.current) {
      void fetchProfileDirectly();
    }
  }, [profile, fetchProfileDirectly]);

  const currentSnapshot = useMemo(() => (draft ? JSON.stringify(draft) : ''), [draft]);
  const isDirty = Boolean(draft && lastSavedSnapshot && currentSnapshot !== lastSavedSnapshot);

  useEffect(() => {
    if (!isDirty) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  const handleSave = useCallback(async () => {
    const activeDraft = currentDraftRef.current;
    if (!activeDraft || saving) return;
    const savable = validSaveDraft(activeDraft);
    if (!savable) {
      setNotice('Preencha o nome completo e os títulos dos itens iniciados antes de salvar.');
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const res = await api.saveProfile(savable);
      const savedNormalized = normalizeMasterProfile(res.profile);
      setLastSavedSnapshot(JSON.stringify(savedNormalized));
      setDraft(savedNormalized);
      onProfileSaved(savedNormalized);
      showToast({ message: 'Currículo Base salvo', tone: 'success' });
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Verifique os campos preenchidos.');
    } finally {
      setSaving(false);
    }
  }, [onProfileSaved, saving, showToast]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleSave]);

  const removeItem = (
    key: 'experiences' | 'education' | 'courses' | 'projects' | 'languages',
    idx: number
  ) => {
    if (!draft) return;
    const previousDraft = draft;
    const item = draft[key][idx];
    const filled = Object.entries(item).some(([field, value]) => field !== 'id' && Boolean(value));
    setDraft({ ...draft, [key]: draft[key].filter((_, i) => i !== idx) });
    if (filled) {
      showToast({
        message: 'Item removido do rascunho',
        tone: 'neutral',
        actionLabel: 'Desfazer',
        durationMs: 6000,
        onAction: () => {
          setDraft(previousDraft);
        },
      });
    }
  };

  const toggleSection = (key: SectionKey) => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const jumpToSection = (key: SectionKey) => {
    setOpenSections((prev) => ({ ...prev, [key]: true }));
    window.requestAnimationFrame(() => {
      document.getElementById(`resume-sec-${key}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const handleUploadFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setImporting(true);
    setImportingFileName(file.name);
    setNotice(null);
    try {
      const res = await api.importProfileFile(file);
      setDraft(res.profile_draft);
      setOpenSections({
        personal: true,
        summary: true,
        experiences: true,
        education: true,
        courses: false,
        projects: res.profile_draft.projects.length > 0,
        skills: true,
        languages: res.profile_draft.languages.length > 0,
      });
      const warnSuffix = res.warnings.length > 0 ? ` (${res.warnings[0]})` : '';
      setNotice(
        `Blocos importados de "${file.name}". Revise os campos abaixo e salve as alterações.${warnSuffix}`
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Falha ao importar o arquivo.');
    } finally {
      setImporting(false);
      setImportingFileName(null);
    }
  };

  const addSkillTag = () => {
    if (!draft) return;
    const rawParts = newSkillText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (rawParts.length === 0) return;

    const existingLower = new Set(draft.skills.map((s) => s.toLowerCase()));
    const nextSkills = [...draft.skills];
    for (const item of rawParts) {
      if (!existingLower.has(item.toLowerCase())) {
        existingLower.add(item.toLowerCase());
        nextSkills.push(item);
      }
    }
    setDraft({ ...draft, skills: nextSkills });
    setNewSkillText('');
  };

  if (loading && !draft) {
    return (
      <div className={styles.page}>
        <div className={`panel ${styles.statusCard}`}>
          <p>Carregando Currículo Base...</p>
        </div>
      </div>
    );
  }

  if (!draft) {
    return (
      <div className={styles.page}>
        <div className={`panel ${styles.statusCard}`}>
          <h2 className={styles.importTitle}>Não foi possível carregar o Currículo Base</h2>
          <p className={styles.importDesc}>
            {loadError ?? 'Verifique se o servidor local do Resumatch está ativo.'}
          </p>
          <div className={styles.headerActions}>
            <button
              type="button"
              className="btn-primary"
              onClick={() => void fetchProfileDirectly()}
            >
              Tentar novamente
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setLoadError(null);
                const empty = createEmptyMasterProfile();
                setDraft(empty);
                setLastSavedSnapshot(JSON.stringify(empty));
              }}
            >
              Iniciar currículo em branco
            </button>
          </div>
        </div>
      </div>
    );
  }

  const safeLinks = draft.header?.links ?? [];
  const safeExperiences = draft.experiences ?? [];
  const safeEducation = draft.education ?? [];
  const safeCourses = draft.courses ?? [];
  const safeProjects = draft.projects ?? [];
  const safeSkills = draft.skills ?? [];
  const safeLanguages = draft.languages ?? [];

  const isResumeEmpty =
    !draft.header?.full_name?.trim() &&
    !draft.summary?.trim() &&
    safeExperiences.length === 0 &&
    safeEducation.length === 0 &&
    safeCourses.length === 0 &&
    safeSkills.length === 0;

  return (
    <div className={styles.page}>
      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,.docx"
        className={styles.hiddenFile}
        onChange={handleUploadFile}
      />

      {/* Sticky Top Bar */}
      <div className={styles.resumeStickyBar}>
        <div className={styles.stickyLeft}>
          <h1 className={styles.pageTitle}>Currículo Base</h1>
          <nav className={styles.anchorNav} aria-label="Atalhos das seções">
            {ANCHOR_ITEMS.map(({ key, label }) => (
              <button
                key={key}
                type="button"
                className={styles.anchorPill}
                onClick={() => jumpToSection(key)}
              >
                {label}
              </button>
            ))}
          </nav>
        </div>

        <div className={styles.headerActions}>
          <button
            type="button"
            className="btn-secondary btnSmall"
            disabled={importing}
            onClick={() => fileInputRef.current?.click()}
          >
            <IconUpload size={14} />
            <span>{importing ? 'Lendo...' : 'Importar PDF/DOCX'}</span>
          </button>

          {isDirty ? (
            <>
              <span className={styles.dirtyIndicator} role="status" aria-live="polite">
                • Não salvo
              </span>
              <button
                type="button"
                className="btn-primary"
                disabled={saving}
                onClick={() => void handleSave()}
              >
                {saving ? 'Salvando...' : 'Salvar alterações'}
              </button>
            </>
          ) : (
            <button
              type="button"
              className={styles.savedBtn}
              disabled={saving}
              onClick={() => void handleSave()}
              title="Salvo (Ctrl+S)"
            >
              <span className={styles.savedIcon}>
                <IconCheck size={14} />
              </span>
              <span>{saving ? 'Salvando...' : 'Salvo'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Large Import Banner — shown only when empty */}
      {isResumeEmpty && (
        <div className={styles.importBanner}>
          <div className={styles.importInfo}>
            <span className={styles.importIconWrap}>
              <IconFile size={18} />
            </span>
            <div>
              <h2 className={styles.importTitle}>
                {importing
                  ? `Agrupando blocos de "${importingFileName}"...`
                  : 'Importar Currículo Existente (.PDF ou .DOCX)'}
              </h2>
              <p className={styles.importDesc}>
                {importing
                  ? 'Identificando formação acadêmica, experiências, cursos, competências e contatos em blocos completos.'
                  : 'Envie seu arquivo atual para preencher automaticamente formação, experiências, cursos e competências.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="btn-secondary"
            disabled={importing}
            onClick={() => fileInputRef.current?.click()}
          >
            <IconUpload size={15} />
            <span>{importing ? 'Lendo blocos...' : 'Selecionar PDF ou DOCX'}</span>
          </button>
        </div>
      )}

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

      <div className={styles.accordionList}>
        {/* 1. DADOS PESSOAIS */}
        <AccordionBox
          id="resume-sec-personal"
          title="Dados Pessoais"
          meta={`${safeLinks.length} link(s)`}
          isOpen={openSections.personal}
          onToggle={() => toggleSection('personal')}
        >
          <div className={styles.personalRow1}>
            <div className="field">
              <label className="label">Nome completo</label>
              <input
                className="input"
                value={draft.header.full_name}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    header: { ...draft.header, full_name: e.target.value },
                  })
                }
              />
            </div>
            <div className="field">
              <label className="label">E-mail</label>
              <input
                className="input"
                placeholder="Opcional"
                value={draft.header.email}
                onChange={(e) =>
                  setDraft({ ...draft, header: { ...draft.header, email: e.target.value } })
                }
              />
            </div>
            <div className="field">
              <label className="label">Telefone</label>
              <input
                className="input"
                placeholder="Opcional"
                value={draft.header.phone}
                onChange={(e) =>
                  setDraft({ ...draft, header: { ...draft.header, phone: e.target.value } })
                }
              />
            </div>
          </div>

          <div className={styles.personalRow2}>
            <div className="field">
              <label className="label">Cidade</label>
              <input
                className="input"
                value={draft.header.city}
                onChange={(e) =>
                  setDraft({ ...draft, header: { ...draft.header, city: e.target.value } })
                }
              />
            </div>
            <div className="field">
              <label className="label">Estado/UF</label>
              <input
                className="input"
                maxLength={2}
                value={draft.header.state}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    header: { ...draft.header, state: e.target.value.toUpperCase() },
                  })
                }
              />
            </div>
            <div className="field">
              <label className="label">Bairro (opcional)</label>
              <input
                className="input"
                placeholder="Opcional"
                value={draft.header.neighborhood ?? ''}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    header: { ...draft.header, neighborhood: e.target.value || null },
                  })
                }
              />
            </div>
          </div>

          <div className={styles.sectionActionRow}>
            <span className="label">Links (GitHub, LinkedIn, Portfólio)</span>
            <button
              type="button"
              className={`btn-secondary btnSmall ${styles.addRightBtn}`}
              onClick={() =>
                setDraft({
                  ...draft,
                  header: {
                    ...draft.header,
                    links: [
                      ...draft.header.links,
                      {
                        label: 'LinkedIn',
                        url: 'https://linkedin.com/in/seu-perfil',
                        display_text: 'linkedin.com/in/seu-perfil',
                      },
                    ],
                  },
                })
              }
            >
              <IconPlus size={14} />
              <span>Adicionar link</span>
            </button>
          </div>

          {safeLinks.map((lnk, idx) => {
            const cleanUrl = cleanUrlForDisplay(lnk.url);
            const hasCustomText = Boolean(lnk.display_text.trim() && lnk.display_text.trim() !== cleanUrl);
            const showDisplayField = hasCustomText || Boolean(expandedLinkDisplay[idx]);

            return (
              <div key={idx} className={styles.itemBlock}>
                <div className={styles.repeatableHeader}>
                  <span className={styles.repeatableTitle}>Link {idx + 1}</span>
                </div>
                <div className={styles.linkGrid}>
                  <div className="field">
                    <label className="label">Nome</label>
                    <input
                      className="input"
                      value={lnk.label}
                      onChange={(e) => {
                        const next = [...draft.header.links];
                        next[idx] = { ...lnk, label: e.target.value };
                        setDraft({ ...draft, header: { ...draft.header, links: next } });
                      }}
                    />
                  </div>
                  <div className="field">
                    <label className="label">URL (https://)</label>
                    <input
                      className="input"
                      value={lnk.url}
                      onChange={(e) => {
                        const next = [...draft.header.links];
                        next[idx] = { ...lnk, url: e.target.value };
                        setDraft({ ...draft, header: { ...draft.header, links: next } });
                      }}
                    />
                    <div className={styles.linkHelper}>
                      <span>Exibido no PDF como: {cleanUrl || '—'}</span>
                      {!hasCustomText && (
                        <button
                          type="button"
                          className={styles.inlineLinkBtn}
                          onClick={() =>
                            setExpandedLinkDisplay((prev) => ({
                              ...prev,
                              [idx]: !prev[idx],
                            }))
                          }
                        >
                          {showDisplayField ? 'Ocultar texto' : 'Personalizar texto'}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className={styles.linkRemoveSlot}>
                    <button
                      type="button"
                      className={styles.repeatableActionBtn}
                      aria-label={`Excluir link ${idx + 1}`}
                      title="Excluir link"
                      onClick={() =>
                        setDraft({
                          ...draft,
                          header: {
                            ...draft.header,
                            links: draft.header.links.filter((_, i) => i !== idx),
                          },
                        })
                      }
                    >
                      <IconTrash size={14} />
                    </button>
                  </div>
                </div>

                {showDisplayField && (
                  <div className="field">
                    <label className="label">Texto exibido</label>
                    <input
                      className="input"
                      value={lnk.display_text}
                      placeholder={cleanUrl}
                      onChange={(e) => {
                        const next = [...draft.header.links];
                        next[idx] = { ...lnk, display_text: e.target.value };
                        setDraft({ ...draft, header: { ...draft.header, links: next } });
                      }}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </AccordionBox>

        {/* 2. RESUMO GERAL */}
        <AccordionBox
          id="resume-sec-summary"
          title="Resumo Geral"
          meta={draft.summary.trim() ? 'Preenchido' : 'Vazio'}
          isOpen={openSections.summary}
          onToggle={() => toggleSection('summary')}
        >
          <div className={styles.sectionActionRow}>
            <span className="label">Apresentação livre sobre sua trajetória e objetivos</span>
            {draft.summary && (
              <button
                type="button"
                className={styles.repeatableActionBtn}
                aria-label="Limpar resumo"
                title="Limpar resumo"
                onClick={() => setDraft({ ...draft, summary: '' })}
              >
                <IconTrash size={14} />
              </button>
            )}
          </div>
          <textarea
            rows={4}
            className="textarea"
            placeholder="Descreva sua área, formação e principais pontos fortes..."
            value={draft.summary}
            onChange={(e) => setDraft({ ...draft, summary: e.target.value })}
          />
        </AccordionBox>

        {/* 3. EXPERIÊNCIAS PROFISSIONAIS */}
        <AccordionBox
          id="resume-sec-experiences"
          title="Experiências Profissionais"
          meta={String(safeExperiences.length)}
          isOpen={openSections.experiences}
          onToggle={() => toggleSection('experiences')}
        >
          <div className={styles.sectionActionRow}>
            <button
              type="button"
              className={`btn-secondary btnSmall ${styles.addRightBtn}`}
              onClick={() =>
                setDraft({
                  ...draft,
                  experiences: [
                    {
                      id: makeId('exp'),
                      role: '',
                      company: '',
                      period: '',
                      location: '',
                      description: '',
                    },
                    ...draft.experiences,
                  ],
                })
              }
            >
              <IconPlus size={14} />
              <span>Adicionar experiência</span>
            </button>
          </div>

          {safeExperiences.map((exp, idx) => (
            <div key={exp.id} className={styles.itemBlock}>
              <div className={styles.repeatableHeader}>
                <span className={styles.repeatableTitle}>Experiência {idx + 1}</span>
                <div className={styles.repeatableActions}>
                  <button
                    type="button"
                    className={styles.repeatableActionBtn}
                    aria-label={`Excluir experiência ${idx + 1}`}
                    title="Excluir experiência"
                    onClick={() => removeItem('experiences', idx)}
                  >
                    <IconTrash size={14} />
                  </button>
                </div>
              </div>

              <div className={styles.expRow1}>
                <div className="field">
                  <label className="label">Cargo</label>
                  <input
                    className="input"
                    placeholder="Ex.: Analista de Suporte"
                    value={exp.role}
                    onChange={(e) => {
                      const next = [...draft.experiences];
                      next[idx] = { ...exp, role: e.target.value };
                      setDraft({ ...draft, experiences: next });
                    }}
                  />
                </div>
                <div className="field">
                  <label className="label">Empresa</label>
                  <input
                    className="input"
                    placeholder="Nome da empresa"
                    value={exp.company}
                    onChange={(e) => {
                      const next = [...draft.experiences];
                      next[idx] = { ...exp, company: e.target.value };
                      setDraft({ ...draft, experiences: next });
                    }}
                  />
                </div>
              </div>

              <div className={styles.expRow2}>
                <div className="field">
                  <label className="label">Período</label>
                  <input
                    className="input"
                    placeholder="Ex.: Jan/2024 – Atual"
                    value={exp.period}
                    onChange={(e) => {
                      const next = [...draft.experiences];
                      next[idx] = { ...exp, period: e.target.value };
                      setDraft({ ...draft, experiences: next });
                    }}
                  />
                </div>
                <div className="field">
                  <label className="label">Local</label>
                  <input
                    className="input"
                    placeholder="Ex.: São Paulo, SP ou Remoto"
                    value={exp.location}
                    onChange={(e) => {
                      const next = [...draft.experiences];
                      next[idx] = { ...exp, location: e.target.value };
                      setDraft({ ...draft, experiences: next });
                    }}
                  />
                </div>
              </div>

              <div className="field">
                <label className="label">
                  O que você fazia na função (descreva livremente suas rotinas, ferramentas e entregas)
                </label>
                <textarea
                  className={`textarea ${styles.richTextarea}`}
                  placeholder="Conte em texto corrido tudo o que realizava, ferramentas usadas e resultados alcançados..."
                  value={exp.description}
                  onChange={(e) => {
                    const next = [...draft.experiences];
                    next[idx] = { ...exp, description: e.target.value };
                    setDraft({ ...draft, experiences: next });
                  }}
                />
              </div>
            </div>
          ))}
        </AccordionBox>

        {/* 4. FORMAÇÃO ACADÊMICA */}
        <AccordionBox
          id="resume-sec-education"
          title="Formação Acadêmica"
          meta={String(safeEducation.length)}
          isOpen={openSections.education}
          onToggle={() => toggleSection('education')}
        >
          <div className={styles.sectionActionRow}>
            <button
              type="button"
              className={`btn-secondary btnSmall ${styles.addRightBtn}`}
              onClick={() =>
                setDraft({
                  ...draft,
                  education: [
                    ...draft.education,
                    { id: makeId('edu'), degree: '', institution: '', period: '', details: '' },
                  ],
                })
              }
            >
              <IconPlus size={14} />
              <span>Adicionar formação</span>
            </button>
          </div>

          {safeEducation.map((edu, idx) => (
            <div key={edu.id} className={styles.itemBlock}>
              <div className={styles.repeatableHeader}>
                <span className={styles.repeatableTitle}>Formação {idx + 1}</span>
                <div className={styles.repeatableActions}>
                  <EducationOrderButtons
                    index={idx}
                    count={safeEducation.length}
                    buttonClassName={styles.repeatableActionBtn}
                    onMove={(delta) => {
                      const education = [...draft.education];
                      [education[idx], education[idx + delta]] = [education[idx + delta], education[idx]];
                      setDraft({ ...draft, education, education_order_manual: true });
                    }}
                  />
                  <button
                    type="button"
                    className={styles.repeatableActionBtn}
                    aria-label={`Excluir formação ${idx + 1}`}
                    title="Excluir formação"
                    onClick={() => removeItem('education', idx)}
                  >
                    <IconTrash size={14} />
                  </button>
                </div>
              </div>

              <div className={styles.eduRow1}>
                <div className="field">
                  <label className="label">Curso / Grau</label>
                  <input
                    className="input"
                    value={edu.degree}
                    onChange={(e) => {
                      const next = [...draft.education];
                      next[idx] = { ...edu, degree: e.target.value };
                      setDraft({ ...draft, education: next });
                    }}
                  />
                </div>
                <div className="field">
                  <label className="label">Período / Situação</label>
                  <input
                    className="input"
                    value={edu.period}
                    onChange={(e) => {
                      const next = [...draft.education];
                      next[idx] = { ...edu, period: e.target.value };
                      setDraft({ ...draft, education: next });
                    }}
                  />
                </div>
                <div className={`field ${styles.fullSpan}`}>
                  <label className="label">Instituição</label>
                  <input
                    className="input"
                    value={edu.institution}
                    onChange={(e) => {
                      const next = [...draft.education];
                      next[idx] = { ...edu, institution: e.target.value };
                      setDraft({ ...draft, education: next });
                    }}
                  />
                </div>
              </div>
            </div>
          ))}
        </AccordionBox>

        {/* 5. CURSOS E CERTIFICAÇÕES */}
        <AccordionBox
          id="resume-sec-courses"
          title="Cursos e Certificações"
          meta={String(safeCourses.length)}
          isOpen={openSections.courses}
          onToggle={() => toggleSection('courses')}
        >
          <div className={styles.sectionActionRow}>
            <button
              type="button"
              className={`btn-secondary btnSmall ${styles.addRightBtn}`}
              onClick={() =>
                setDraft({
                  ...draft,
                  courses: [
                    ...draft.courses,
                    {
                      id: makeId('crs'),
                      title: '',
                      institution: '',
                      workload: '',
                      completion_date: '',
                      description: '',
                    },
                  ],
                })
              }
            >
              <IconPlus size={14} />
              <span>Adicionar curso ou certificação</span>
            </button>
          </div>

          {safeCourses.map((crs, idx) => (
            <div key={crs.id} className={styles.itemBlock}>
              <div className={styles.repeatableHeader}>
                <span className={styles.repeatableTitle}>Curso {idx + 1}</span>
                <div className={styles.repeatableActions}>
                  <button
                    type="button"
                    className={styles.repeatableActionBtn}
                    aria-label={`Excluir curso ${idx + 1}`}
                    title="Excluir curso"
                    onClick={() => removeItem('courses', idx)}
                  >
                    <IconTrash size={14} />
                  </button>
                </div>
              </div>

              <div className={styles.eduRow1}>
                <div className="field">
                  <label className="label">Título</label>
                  <input
                    className="input"
                    value={crs.title}
                    onChange={(e) => {
                      const next = [...draft.courses];
                      next[idx] = { ...crs, title: e.target.value };
                      setDraft({ ...draft, courses: next });
                    }}
                  />
                </div>
                <div className="field">
                  <label className="label">Instituição</label>
                  <input
                    className="input"
                    value={crs.institution}
                    onChange={(e) => {
                      const next = [...draft.courses];
                      next[idx] = { ...crs, institution: e.target.value };
                      setDraft({ ...draft, courses: next });
                    }}
                  />
                </div>
              </div>

              <div className={styles.grid2}>
                <div className="field">
                  <label className="label">Carga Horária</label>
                  <input
                    className="input"
                    placeholder="Ex.: 40 horas"
                    value={crs.workload}
                    onChange={(e) => {
                      const next = [...draft.courses];
                      next[idx] = { ...crs, workload: e.target.value };
                      setDraft({ ...draft, courses: next });
                    }}
                  />
                </div>
                <div className="field">
                  <label className="label">Conclusão</label>
                  <input
                    className="input"
                    placeholder="Ex.: Out/2026 ou 2026"
                    value={crs.completion_date}
                    onChange={(e) => {
                      const next = [...draft.courses];
                      next[idx] = { ...crs, completion_date: e.target.value };
                      setDraft({ ...draft, courses: next });
                    }}
                  />
                </div>
              </div>

              <div className="field">
                <label className="label">Descrição</label>
                <textarea
                  rows={2}
                  className="textarea"
                  style={{ minHeight: 68 }}
                  placeholder="Conteúdos estudados, tecnologias aplicadas ou projeto prático desenvolvido..."
                  value={crs.description}
                  onChange={(e) => {
                    const next = [...draft.courses];
                    next[idx] = { ...crs, description: e.target.value };
                    setDraft({ ...draft, courses: next });
                  }}
                />
              </div>
            </div>
          ))}
        </AccordionBox>

        {/* 6. PROJETOS */}
        <AccordionBox
          id="resume-sec-projects"
          title="Projetos"
          meta={String(safeProjects.length)}
          isOpen={openSections.projects}
          onToggle={() => toggleSection('projects')}
        >
          <div className={styles.sectionActionRow}>
            <button
              type="button"
              className={`btn-secondary btnSmall ${styles.addRightBtn}`}
              onClick={() =>
                setDraft({
                  ...draft,
                  projects: [
                    ...draft.projects,
                    {
                      id: makeId('prj'),
                      name: '',
                      url: null,
                      description: '',
                    },
                  ],
                })
              }
            >
              <IconPlus size={14} />
              <span>Adicionar projeto</span>
            </button>
          </div>

          {safeProjects.map((prj, idx) => (
            <div key={prj.id} className={styles.itemBlock}>
              <div className={styles.repeatableHeader}>
                <span className={styles.repeatableTitle}>Projeto {idx + 1}</span>
                <div className={styles.repeatableActions}>
                  <button
                    type="button"
                    className={styles.repeatableActionBtn}
                    aria-label={`Excluir projeto ${idx + 1}`}
                    title="Excluir projeto"
                    onClick={() => removeItem('projects', idx)}
                  >
                    <IconTrash size={14} />
                  </button>
                </div>
              </div>

              <div className={styles.eduRow1}>
                <div className="field">
                  <label className="label">Nome do projeto</label>
                  <input
                    className="input"
                    value={prj.name}
                    onChange={(e) => {
                      const next = [...draft.projects];
                      next[idx] = { ...prj, name: e.target.value };
                      setDraft({ ...draft, projects: next });
                    }}
                  />
                </div>
                <div className="field">
                  <label className="label">Link opcional (https://)</label>
                  <input
                    className="input"
                    placeholder="https://github.com/..."
                    value={prj.url ?? ''}
                    onChange={(e) => {
                      const next = [...draft.projects];
                      next[idx] = { ...prj, url: e.target.value.trim() || null };
                      setDraft({ ...draft, projects: next });
                    }}
                  />
                </div>
              </div>

              <div className="field">
                <label className="label">Descrição do projeto</label>
                <textarea
                  rows={3}
                  className="textarea"
                  value={prj.description}
                  onChange={(e) => {
                    const next = [...draft.projects];
                    next[idx] = { ...prj, description: e.target.value };
                    setDraft({ ...draft, projects: next });
                  }}
                />
              </div>
            </div>
          ))}
        </AccordionBox>

        {/* 7. COMPETÊNCIAS */}
        <AccordionBox
          id="resume-sec-skills"
          title="Competências"
          meta={String(safeSkills.length)}
          isOpen={openSections.skills}
          onToggle={() => toggleSection('skills')}
        >
          <div className={styles.tagInputRow}>
            <input
              className="input"
              placeholder="Digite competências separadas por vírgula e pressione Enter (ex.: Python, SQL, Active Directory)..."
              value={newSkillText}
              onChange={(e) => setNewSkillText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addSkillTag();
                }
              }}
            />
            <button type="button" className="btn-secondary" onClick={addSkillTag}>
              Adicionar
            </button>
          </div>

          {safeSkills.length > 0 && (
            <div className={styles.tagsGrid}>
              {safeSkills.map((skill, idx) => (
                <span key={`${skill}-${idx}`} className={styles.skillChip}>
                  <span>{skill}</span>
                  <button
                    type="button"
                    className={styles.chipRemove}
                    aria-label={`Remover ${skill}`}
                    title={`Remover ${skill}`}
                    onClick={() =>
                      setDraft({
                        ...draft,
                        skills: draft.skills.filter((_, i) => i !== idx),
                      })
                    }
                  >
                    <IconClose size={13} />
                  </button>
                </span>
              ))}
            </div>
          )}
        </AccordionBox>

        {/* 8. IDIOMAS */}
        <AccordionBox
          id="resume-sec-languages"
          title="Idiomas"
          meta={String(safeLanguages.length)}
          isOpen={openSections.languages}
          onToggle={() => toggleSection('languages')}
        >
          <div className={styles.sectionActionRow}>
            <button
              type="button"
              className={`btn-secondary btnSmall ${styles.addRightBtn}`}
              onClick={() =>
                setDraft({
                  ...draft,
                  languages: [
                    ...draft.languages,
                    { id: makeId('lng'), language: '', proficiency: '' },
                  ],
                })
              }
            >
              <IconPlus size={14} />
              <span>Adicionar idioma</span>
            </button>
          </div>

          {safeLanguages.map((lng, idx) => (
            <div key={lng.id} className={styles.itemBlock}>
              <div className={styles.repeatableHeader}>
                <span className={styles.repeatableTitle}>Idioma {idx + 1}</span>
                <div className={styles.repeatableActions}>
                  <button
                    type="button"
                    className={styles.repeatableActionBtn}
                    aria-label={`Excluir idioma ${idx + 1}`}
                    title="Excluir idioma"
                    onClick={() => removeItem('languages', idx)}
                  >
                    <IconTrash size={14} />
                  </button>
                </div>
              </div>
              <div className={styles.grid2}>
                <div className="field">
                  <label className="label">Idioma</label>
                  <input
                    className="input"
                    placeholder="Ex.: Inglês"
                    value={lng.language}
                    onChange={(e) => {
                      const next = [...draft.languages];
                      next[idx] = { ...lng, language: e.target.value };
                      setDraft({ ...draft, languages: next });
                    }}
                  />
                </div>
                <div className="field">
                  <label className="label">Nível</label>
                  <input
                    className="input"
                    placeholder="Ex.: Avançado"
                    value={lng.proficiency}
                    onChange={(e) => {
                      const next = [...draft.languages];
                      next[idx] = { ...lng, proficiency: e.target.value };
                      setDraft({ ...draft, languages: next });
                    }}
                  />
                </div>
              </div>
            </div>
          ))}
        </AccordionBox>
      </div>
    </div>
  );
};
