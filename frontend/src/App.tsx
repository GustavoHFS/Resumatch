import React, { useCallback, useEffect, useState } from 'react';
import { api } from './api/client';
import styles from './App.module.css';
import {
  IconBoardCheck,
  IconBriefcase,
  IconGear,
  IconStudioDoc,
  IconUserDoc,
} from './components/Icons';
import { SettingsDrawer } from './components/SettingsDrawer';
import { ApplicationsKanbanPage } from './pages/ApplicationsKanbanPage';
import { BaseResumePage } from './pages/BaseResumePage';
import { JobsPage } from './pages/JobsPage';
import { ResumeStudioPage } from './pages/ResumeStudioPage';
import type { ApplicationCard, HealthResponse, JobListItem, MasterProfile } from './types/api';

type NavTab = 'jobs' | 'studio' | 'applications' | 'profile';

const NAV_ITEMS: Array<{ key: NavTab; label: string; Icon: React.FC<{ size?: number }> }> = [
  { key: 'jobs', label: 'Vagas', Icon: IconBriefcase },
  { key: 'applications', label: 'Candidaturas', Icon: IconBoardCheck },
  { key: 'studio', label: 'Estúdio', Icon: IconStudioDoc },
  { key: 'profile', label: 'Currículo Base', Icon: IconUserDoc },
];

const isActiveApplication = (card: ApplicationCard): boolean => {
  const s = (card.stage || '').toLowerCase();
  if (s === 'arquivada' || s === 'archived' || s === 'rejeitada' || s === 'descartada') {
    return false;
  }
  return true;
};

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<NavTab>('jobs');
  const [settingsOpen, setSettingsOpen] = useState(false);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [profile, setProfile] = useState<MasterProfile | null>(null);
  const [activeAppsCount, setActiveAppsCount] = useState<number>(0);

  const [studioJob, setStudioJob] = useState<JobListItem | null>(null);
  const [studioJobDescription, setStudioJobDescription] = useState<string>('');
  const [studioFocusDescription, setStudioFocusDescription] = useState<number>(0);

  const refreshHealth = useCallback(() => {
    api
      .getHealth()
      .then(setHealth)
      .catch(() => {});
  }, []);

  const refreshProfile = useCallback(() => {
    api
      .getProfile()
      .then(setProfile)
      .catch(() => {});
  }, []);

  const refreshActiveAppsCount = useCallback(() => {
    api
      .listApplications()
      .then((res) => {
        const items = Array.isArray(res.items) ? res.items : [];
        setActiveAppsCount(items.filter(isActiveApplication).length);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    refreshHealth();
    refreshProfile();
    refreshActiveAppsCount();
  }, [refreshHealth, refreshProfile, refreshActiveAppsCount]);

  useEffect(() => {
    const clientId =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `tab_${Math.random().toString(36).slice(2, 10)}`;

    const ping = () => { void api.pingLifecycle(clientId).catch(() => {}); };
    ping();
    const hbTimer = window.setInterval(() => {
      ping();
    }, 15000);
    const onVisibility = () => { if (document.visibilityState === 'visible') ping(); };
    window.addEventListener('focus', ping);
    document.addEventListener('visibilitychange', onVisibility);

    const handlePageHide = () => {
      try {
        const blob = new Blob([JSON.stringify({ client_id: clientId })], {
          type: 'application/json',
        });
        navigator.sendBeacon('/api/lifecycle/close', blob);
      } catch {
        // ignore unload errors
      }
    };

    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handlePageHide);
    return () => {
      window.clearInterval(hbTimer);
      window.removeEventListener('focus', ping);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handlePageHide);
    };
  }, []);

  const handleAdaptJob = async (
    job: JobListItem,
    descriptionText: string,
    opts?: { focusDescription?: boolean }
  ) => {
    await api.enqueueApplication(job.id);
    refreshActiveAppsCount();
    setStudioJob(job);
    setStudioJobDescription(descriptionText);
    if (opts?.focusDescription) {
      setStudioFocusDescription((n) => n + 1);
    }
    setActiveTab('studio');
  };

  const handleProfileSaved = useCallback((updated: MasterProfile) => setProfile(updated), []);

  const isFormWidth = activeTab === 'profile';

  return (
    <div className={styles.appShell}>
      <header className={styles.topBar}>
        <div
          className={`${styles.topBarInner} ${
            isFormWidth ? styles.containerForm : styles.containerWorkspace
          }`}
        >
          <button
            type="button"
            className={styles.wordmark}
            onClick={() => setActiveTab('jobs')}
          >
            <img
              src="/logo-chibi.svg"
              alt=""
              width={28}
              height={28}
              className={styles.brandLogo}
            />
            <span className={styles.wordmarkText}>Resumatch</span>
          </button>

          <nav className={styles.navLinks} aria-label="Navegação principal">
            {NAV_ITEMS.map(({ key, label, Icon }) => (
              <button
                key={key}
                type="button"
                className={`${styles.navLink} ${
                  activeTab === key ? styles.navLinkActive : ''
                }`}
                onClick={() => setActiveTab(key)}
              >
                <Icon size={16} />
                <span>{label}</span>
                {key === 'applications' && activeAppsCount > 0 && (
                  <span className={styles.navBadge} aria-label={`${activeAppsCount} candidaturas ativas`}>
                    {activeAppsCount}
                  </span>
                )}
              </button>
            ))}
          </nav>

          <div className={styles.rightSlot}>
            <button
              type="button"
              className={styles.gearBtn}
              title="Configurações"
              aria-label="Configurações"
              onClick={() => setSettingsOpen(true)}
            >
              <IconGear size={18} />
            </button>
          </div>
        </div>
      </header>

      <main className={styles.mainContent}>
        <div className={styles.pageStage}>
          {activeTab === 'jobs' && (
            <JobsPage
              onAdaptJob={handleAdaptJob}
              onApplicationsChanged={refreshActiveAppsCount}
            />
          )}

          <div hidden={activeTab !== 'studio'}>
            <ResumeStudioPage
              active={activeTab === 'studio'}
              aiConnected={Boolean(health?.ai_connected)}
              initialJob={studioJob}
              initialJobDescription={studioJobDescription}
              focusDescriptionSignal={studioFocusDescription}
              profile={profile}
              onOpenProfile={() => setActiveTab('profile')}
              onAiConnected={refreshHealth}
              onApplicationsChanged={refreshActiveAppsCount}
            />
          </div>

          {activeTab === 'applications' && (
            <ApplicationsKanbanPage
              onAdaptJob={handleAdaptJob}
              onActiveCountChange={setActiveAppsCount}
            />
          )}

          <div hidden={activeTab !== 'profile'}>
            <BaseResumePage
              profile={profile}
              onProfileSaved={handleProfileSaved}
            />
          </div>
        </div>
      </main>

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onLlmUpdated={refreshHealth}
      />
    </div>
  );
};
