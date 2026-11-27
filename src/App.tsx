/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState, useCallback, useMemo } from 'react';
import {
  ActiveTab,
  Navigation,
} from './components/Navigation';
import { MyDayView } from './components/MyDayView';
import { QuotationsView } from './components/QuotationsView';
import { ClientsView } from './components/ClientsView';
import { CalendarView } from './components/CalendarView';
import { SettingsView } from './components/SettingsView';
import { FollowUpDoneModal } from './components/FollowUpDoneModal';
import { RescheduleModal } from './components/RescheduleModal';
import { NewFollowUpModal } from './components/NewFollowUpModal';
import { QuotationDetailModal } from './components/QuotationDetailModal';
import { NewQuotationModal } from './components/NewQuotationModal';
import { OfflineIndicator } from './components/OfflineIndicator';
import { SwitchUserModal } from './components/SwitchUserModal';
import { useToast } from './components/Toast';
import { GoogleCalendarButton } from './components/GoogleCalendarButton';
import { ReminderCenter } from './components/ReminderCenter';
import {
  isGoogleCalendarConnected,
  syncFollowUpToGoogleCalendar,
  signInWithGoogleCalendar,
} from './services/googleCalendar';
import {
  DashboardMetrics,
  Quotation,
  FollowUp,
  Client,
  SyncRun,
  WorkspaceSettings,
  FollowUpOutcome,
  FollowUpType,
  ActiveUser,
  matchesActiveUser,
  isTrialRecord,
  AppStatus,
  Temperature,
} from './types';
import { api } from './services/api';
import { formatIndianCurrency, normalizeClientBaseName } from '../server/normalizer';
import { formatDDMMYYYY } from './utils/dateUtils';
import { RotateCw, Search, Plus, CheckCircle2, Layers, Lock } from 'lucide-react';

export default function App() {
  const { showToast } = useToast();
  useEffect(() => {
    // The server reports it already applied this exact request earlier: say so, never show a silent success.
    const onReplayed = (e: Event) => {
      const d: any = (e as CustomEvent).detail || {};
      showToast(d.message || 'Already saved earlier.', 'info', 9000, {
        action: { label: 'Do it again', onClick: () => { d.treatAsNew?.(); showToast('Ready. Tap the action once more to repeat it.', 'info'); } },
      });
    };
    window.addEventListener('crm:replayed', onReplayed);
    return () => window.removeEventListener('crm:replayed', onReplayed);
  }, [showToast]);
  const [activeTab, setActiveTab] = useState<ActiveTab>('today');
  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);

  // Data states
  const [metrics, setMetrics] = useState<DashboardMetrics | null>(null);
  const [quotations, setQuotations] = useState<Quotation[]>([]);
  const [filterOptions, setFilterOptions] = useState<{
    poolTypes: string[];
    senders: string[];
  }>({ poolTypes: [], senders: [] });
  const [followups, setFollowups] = useState<FollowUp[]>([]);
  const [clients, setClients] = useState<Client[]>([]);
  const [latestSync, setLatestSync] = useState<SyncRun | null>(null);
  const [syncHistory, setSyncHistory] = useState<SyncRun[]>([]);
  const [settings, setSettings] = useState<WorkspaceSettings>({
    id: '',
    workspace_id: '',
    sheet_id: '1ReM-fqeHpFqetNa4vPhfDhk4uapexmKKwwZMGPuJR84',
    sheet_gid: '409600100',
    auto_sync_interval: 'manual',
    followup_days: '3, 7, 14, 21, 30',
    default_time: '10:30',
    updated_at: '',
  });
  const [supabaseStatus, setSupabaseStatus] = useState<{
    connected: boolean;
    url: string | null;
    hasKey: boolean;
  }>({ connected: false, url: null, hasKey: false });

  // Modals state
  const [selectedQuotationId, setSelectedQuotationId] = useState<string | null>(null);
  const [doneModalFollowup, setDoneModalFollowup] = useState<FollowUp | null>(null);
  const [rescheduleModalFollowup, setRescheduleModalFollowup] = useState<FollowUp | null>(null);
  const [newFollowUpModalOpen, setNewFollowUpModalOpen] = useState(false);
  const [newFollowUpInitialQuotationId, setNewFollowUpInitialQuotationId] = useState<string | null>(null);
  const [isNewQuotationModalOpen, setIsNewQuotationModalOpen] = useState(false);
  const [newQuotationInitialClientId, setNewQuotationInitialClientId] = useState<string | undefined>(undefined);

  const handleOpenNewQuotation = (clientId?: string) => {
    setNewQuotationInitialClientId(clientId);
    setIsNewQuotationModalOpen(true);
  };

  const handleNewQuotationSuccess = (quotation: Quotation) => {
    loadData(true);
    setSelectedQuotationId(quotation.id);
  };

  // User Profile Switcher (Pranjal is open default; Shubham is locked behind PIN 5678)
  const [activeUser, setActiveUser] = useState<ActiveUser>(() => {
    const saved = localStorage.getItem('crm_active_user');
    const unlocked = sessionStorage.getItem('crm_shubham_unlocked') === 'true';
    if (saved === 'Shubham' && unlocked) {
      return 'Shubham';
    }
    return 'Pranjal';
  });
  const [targetSwitchUser, setTargetSwitchUser] = useState<'Pranjal' | 'Shubham' | null>(null);

  // Global Escape key fallback listener to close active modals
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        if (targetSwitchUser) {
          setTargetSwitchUser(null);
          return;
        }
        if (doneModalFollowup) {
          setDoneModalFollowup(null);
          return;
        }
        if (rescheduleModalFollowup) {
          setRescheduleModalFollowup(null);
          return;
        }
        if (newFollowUpModalOpen) {
          setNewFollowUpModalOpen(false);
          setNewFollowUpInitialQuotationId(null);
          return;
        }
        if (isNewQuotationModalOpen) {
          setIsNewQuotationModalOpen(false);
          return;
        }
        if (selectedQuotationId) {
          setSelectedQuotationId(null);
          return;
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    targetSwitchUser,
    doneModalFollowup,
    rescheduleModalFollowup,
    newFollowUpModalOpen,
    isNewQuotationModalOpen,
    selectedQuotationId,
  ]);

  // Load all app data
  const loadData = useCallback(async (silent = false) => {
    if (!silent) setIsRefreshing(true);
    try {
      const [
        dashboardRes,
        quotesRes,
        followupsRes,
        clientsRes,
        syncStatusRes,
        syncHistoryRes,
        settingsRes,
      ] = await Promise.all([
        api.getDashboard(),
        api.getQuotations(),
        api.getFollowUps(),
        api.getClients(),
        api.getSyncStatus(),
        api.getSyncHistory(),
        api.getSettings(),
      ]);

      setMetrics(dashboardRes);
      setQuotations(
        (quotesRes.quotations || []).filter(
          (q) => !isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw)
        )
      );
      setFilterOptions(quotesRes.filterOptions);
      setFollowups(
        (followupsRes || []).filter(
          (f) => !isTrialRecord(f.quotation?.client_name, f.quotation?.contact_number)
        )
      );
      setClients(
        (clientsRes || []).filter(
          (c) => !isTrialRecord(c.name, c.phone, c.contact_number_raw)
        )
      );
      setLatestSync(syncStatusRes.latestRun);
      setSyncHistory(syncHistoryRes);
      setSettings(settingsRes.settings);
      setSupabaseStatus(settingsRes.supabase);
    } catch (err: any) {
      console.error('Failed to load CRM data:', err);
    } finally {
      setLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Quick Trigger Sheet Sync
  const handleTriggerSync = async () => {
    setIsSyncing(true);
    try {
      const run = await api.runSync();
      setLatestSync(run);
      await loadData(true);
    } catch (err: any) {
      showToast(err.message || 'Synchronization failed', 'error');
    } finally {
      setIsSyncing(false);
    }
  };

  // Follow-up completion handler
  const handleCompleteFollowUp = async (data: {
    outcome: FollowUpOutcome;
    notes?: string;
    temperature?: Temperature;
    app_status?: AppStatus;
    nextAction?: {
      type: 'tomorrow' | '3_days' | '7_days' | 'custom' | 'none';
      customDate?: string;
      customTime?: string;
      followupType?: FollowUpType;
    };
  }) => {
    if (!doneModalFollowup) return;
    try {
      const result = await api.completeFollowUp(doneModalFollowup.id, data);
      await loadData(true);

      if (result.nextFollowup) {
        const quote = quotations.find((q) => q.id === result.nextFollowup?.quotation_id);
        if (isGoogleCalendarConnected()) {
          const syncRes = await syncFollowUpToGoogleCalendar(result.nextFollowup, quote);
          if (syncRes.success) {
            showToast(
              `Follow-up marked complete & next date auto-added to Google Calendar!`,
              'success',
              5000,
              syncRes.link ? { link: { label: 'View in Calendar ↗', url: syncRes.link } } : undefined
            );
            await loadData(true);
            return;
          }
        }
        showToast(
          `Follow-up saved & next follow-up set for ${formatDDMMYYYY(result.nextFollowup.scheduled_date)}`,
          'success'
        );
      } else {
        showToast(`Follow-up marked done: ${data.outcome}`, 'success');
      }
    } catch (err: any) {
      showToast(err.message || 'Failed to complete follow-up', 'error');
    }
  };

  // Reschedule handler
  const handleRescheduleFollowUp = async (
    id: string,
    newDate: string,
    newTime: string
  ) => {
    try {
      const updated = await api.rescheduleFollowUp(id, newDate, newTime);
      await loadData(true);

      const quote = quotations.find((q) => q.id === updated.quotation_id);
      if (isGoogleCalendarConnected()) {
        const syncRes = await syncFollowUpToGoogleCalendar(updated, quote);
        if (syncRes.success) {
          showToast(
            `Rescheduled to ${formatDDMMYYYY(newDate)} & auto-synced to Google Calendar!`,
            'success',
            5000,
            syncRes.link ? { link: { label: 'View in Calendar ↗', url: syncRes.link } } : undefined
          );
          await loadData(true);
          return;
        }
      }
      showToast(
        `Follow-up rescheduled to ${formatDDMMYYYY(newDate)}${newTime ? ` at ${newTime}` : ''}`,
        'success'
      );
    } catch (err: any) {
      showToast(err.message || 'Failed to reschedule follow-up', 'error');
    }
  };

  // Create new follow up
  const handleCreateFollowUp = async (data: {
    quotation_id: string;
    scheduled_date: string;
    scheduled_time: string;
    type: FollowUpType;
    notes?: string;
  }) => {
    try {
      const newFollowup = await api.createFollowUp(data);
      await loadData(true);

      const quote = quotations.find((q) => q.id === data.quotation_id);
      if (isGoogleCalendarConnected()) {
        const syncRes = await syncFollowUpToGoogleCalendar(newFollowup, quote);
        if (syncRes.success) {
          showToast(
            `Follow-up date scheduled & added to Google Calendar!`,
            'success',
            5000,
            syncRes.link ? { link: { label: 'View in Calendar ↗', url: syncRes.link } } : undefined
          );
          await loadData(true);
          return;
        }
      } else {
        showToast(
          `Follow-up scheduled for ${formatDDMMYYYY(data.scheduled_date)}! Connect Calendar to auto-sync.`,
          'info',
          6000,
          {
            action: {
              label: 'Connect Calendar',
              onClick: async () => {
                try {
                  const res = await signInWithGoogleCalendar();
                  if (res) {
                    const syncRes = await syncFollowUpToGoogleCalendar(newFollowup, quote);
                    showToast(
                      'Google Calendar connected & event synced!',
                      'success',
                      5000,
                      syncRes.link
                        ? { link: { label: 'View in Calendar ↗', url: syncRes.link } }
                        : undefined
                    );
                    await loadData(true);
                  }
                } catch (e: any) {
                  console.error(e);
                }
              },
            },
          }
        );
      }
    } catch (err: any) {
      showToast(err.message || 'Failed to schedule follow-up', 'error');
    }
  };

  const handleOpenNewFollowUp = (quotationId?: string) => {
    setNewFollowUpInitialQuotationId(quotationId || null);
    setNewFollowUpModalOpen(true);
  };

  // Filter quotations and followups by current active user (Pranjal vs Shubham), strictly excluding trial records
  const userQuotations = useMemo(
    () =>
      quotations.filter(
        (q) =>
          !isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw) &&
          matchesActiveUser(q.sender_name, activeUser)
      ),
    [quotations, activeUser]
  );

  const userFollowups = useMemo(
    () =>
      followups.filter(
        (f) =>
          !isTrialRecord(f.quotation?.client_name, f.quotation?.contact_number) &&
          matchesActiveUser(f.quotation?.sender_name, activeUser)
      ),
    [followups, activeUser]
  );

  // Also filter clients that have quotations belonging to this user
  const userClientNames = useMemo(
    () => new Set(userQuotations.map((q) => q.client_name.toLowerCase().trim())),
    [userQuotations]
  );
  const userClients = useMemo(
    () => clients.filter((c) => userClientNames.has(c.name.toLowerCase().trim())),
    [clients, userClientNames]
  );

  const todayStr = new Date().toISOString().split('T')[0];

  // Single deduplicated active follow-ups list per quotation so Header, Sidebar, MyDayView & Reminders all agree 100%
  const dedupActiveFollowups = useMemo(() => {
    const map = new Map<string, FollowUp>();
    for (const f of userFollowups) {
      if (!['Scheduled', 'Due', 'Overdue'].includes(f.status)) continue;
      if (
        f.quotation?.app_status === 'Won' ||
        f.quotation?.app_status === 'Lost' ||
        f.quotation?.app_status === 'Cancelled'
      ) {
        continue;
      }
      const existing = map.get(f.quotation_id);
      if (!existing) {
        map.set(f.quotation_id, f);
      } else {
        const fFuture = f.scheduled_date > todayStr ? 1 : 0;
        const exFuture = existing.scheduled_date > todayStr ? 1 : 0;
        if (fFuture !== exFuture) {
          if (fFuture > exFuture) map.set(f.quotation_id, f);
        } else if (
          (f.updated_at || f.created_at || '').localeCompare(
            existing.updated_at || existing.created_at || ''
          ) > 0
        ) {
          map.set(f.quotation_id, f);
        }
      }
    }
    return Array.from(map.values());
  }, [userFollowups, todayStr]);

  const overdueCount = useMemo(
    () => dedupActiveFollowups.filter((f) => f.status === 'Overdue').length,
    [dedupActiveFollowups]
  );
  const dueTodayCount = useMemo(
    () => dedupActiveFollowups.filter((f) => f.status === 'Due').length,
    [dedupActiveFollowups]
  );
  const activeStatuses: AppStatus[] = ['New', 'Active', 'In Discussion', 'Waiting for Client', 'On Hold'];
  const noNextActionCount = useMemo(
    () =>
      userQuotations.filter((q) => {
        if (!activeStatuses.includes(q.app_status)) return false;
        const hasFuture = userFollowups.some(
          (f) => f.quotation_id === q.id && ['Scheduled', 'Due', 'Overdue'].includes(f.status)
        );
        if (hasFuture) return false;
        const hasCompleted = userFollowups.some(
          (f) => f.quotation_id === q.id && f.status === 'Completed'
        );
        return !hasCompleted && !q.has_action_taken;
      }).length,
    [userQuotations, userFollowups]
  );

  // Accurately compute user-specific dashboard metrics with unique-client pipeline deduplication
  // (prevents multiple quotes for the same client from inflating pipeline value)
  const userMetrics = useMemo<DashboardMetrics>(() => {
    const activeQuotations = userQuotations.filter((q) => activeStatuses.includes(q.app_status));
    const wonQuotations = userQuotations.filter((q) => q.app_status === 'Won');
    const lostQuotations = userQuotations.filter((q) => q.app_status === 'Lost' || q.app_status === 'Cancelled');

    // Deduplicate active pipeline by unique client (keeping latest active quote per client)
    const activeByClient = new Map<string, Quotation>();
    for (const q of activeQuotations) {
      const digits = (q.contact_number || '').replace(/\D/g, '');
      const key =
        digits.length >= 10
          ? `p:${digits.slice(-10)}`
          : `n:${normalizeClientBaseName(q.client_name) || q.id}`;
      const existing = activeByClient.get(key);
      if (!existing || (q.quotation_date || '') >= (existing.quotation_date || '')) {
        activeByClient.set(key, q);
      }
    }
    const uniqueActiveQuotes = Array.from(activeByClient.values());

    const activeQuotedValue = uniqueActiveQuotes.reduce((sum, q) => sum + (q.quotation_price || 0), 0);
    const wonQuotedValue = wonQuotations.reduce((sum, q) => sum + (q.quotation_price || 0), 0);

    const hotValue = uniqueActiveQuotes
      .filter((q) => q.temperature === 'hot')
      .reduce((sum, q) => sum + (q.quotation_price || 0), 0);
    const warmValue = uniqueActiveQuotes
      .filter((q) => q.temperature === 'warm')
      .reduce((sum, q) => sum + (q.quotation_price || 0), 0);
    const coldValue = uniqueActiveQuotes
      .filter((q) => q.temperature === 'cold')
      .reduce((sum, q) => sum + (q.quotation_price || 0), 0);

    const upcomingCount = dedupActiveFollowups.filter(
      (f) => f.status === 'Scheduled' && f.scheduled_date > todayStr
    ).length;

    return {
      totalQuotations: userQuotations.length,
      activeCount: activeQuotations.length,
      uniqueActiveClients: uniqueActiveQuotes.length,
      wonCount: wonQuotations.length,
      lostCount: lostQuotations.length,
      dueTodayCount,
      overdueCount,
      noNextActionCount,
      upcomingCount,
      activeQuotedValue,
      wonQuotedValue,
      hotValue,
      warmValue,
      coldValue,
      activeQuotedValueFormatted: formatIndianCurrency(activeQuotedValue),
      hotValueFormatted: formatIndianCurrency(hotValue),
      warmValueFormatted: formatIndianCurrency(warmValue),
      coldValueFormatted: formatIndianCurrency(coldValue),
    };
  }, [userQuotations, dedupActiveFollowups, dueTodayCount, overdueCount, noNextActionCount, todayStr]);

  const handleSwitchUserSuccess = (newUser: 'Pranjal' | 'Shubham') => {
    setActiveUser(newUser);
    localStorage.setItem('crm_active_user', newUser);
    if (newUser === 'Shubham') {
      sessionStorage.setItem('crm_shubham_unlocked', 'true');
    }
    setTargetSwitchUser(null);
  };

  return (
    <div className="flex h-screen h-[100dvh] w-screen overflow-hidden bg-slate-50 font-sans text-slate-800 antialiased selection:bg-teal-500 selection:text-white">
        {/* Offline Alert Indicator */}
      <OfflineIndicator />

      {/* Navigation (Sidebar on Desktop, Bottom bar on Mobile) */}
      <Navigation
        activeTab={activeTab}
        onTabChange={setActiveTab}
        onOpenNewFollowUp={() => handleOpenNewFollowUp()}
        onQuickSync={handleTriggerSync}
        isSyncing={isSyncing}
        latestSync={latestSync}
        overdueCount={overdueCount}
        dueTodayCount={dueTodayCount}
        noNextActionCount={noNextActionCount}
        activeUser={activeUser}
        onRequestSwitchUser={(target) => {
          if (target === 'Shubham') {
            setTargetSwitchUser('Shubham');
          } else {
            handleSwitchUserSuccess('Pranjal');
          }
        }}
      />

      {/* Main View Area */}
      <main className="flex-1 overflow-y-auto bg-slate-50 px-3 py-3 sm:px-8 sm:py-6 md:pb-8">
        <div className="mx-auto max-w-7xl">
          {/* Mobile Sticky Top Header (md:hidden) - Apple Glass Bar */}
          <div className="md:hidden sticky top-0 z-40 -mx-3 -mt-3 mb-3 bg-white/90 backdrop-blur-md px-3.5 py-2.5 border-b border-black/[0.06] shadow-xs pt-safe">
            <div className="flex items-center justify-between gap-2.5">
              {/* Brand Logo & User switcher */}
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white border border-slate-200/90 p-1 shadow-2xs overflow-hidden">
                  <img
                    src="/assets/aistudio/Screenshot_2026-11-10_at_16.56.12_a07b5ae4.png"
                    alt="Aston GmbH"
                    className="h-full w-full object-contain"
                  />
                </div>
                <div className="flex flex-col min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[12px] font-black tracking-tight text-slate-900 uppercase">
                      ASTON
                    </span>
                    <span className="text-[10px] text-slate-400 font-medium">CRM</span>
                  </div>
                  <div className="flex items-center gap-1 mt-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        if (activeUser === 'Pranjal') {
                          setTargetSwitchUser('Shubham');
                        } else {
                          handleSwitchUserSuccess('Pranjal');
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-full bg-slate-100 hover:bg-slate-200/80 px-2 py-0.5 text-[10px] font-bold text-slate-700 active:scale-95 transition"
                      title={`Switch user (current: ${activeUser})`}
                    >
                      <span className="h-1.5 w-1.5 rounded-full bg-[#007AFF]" />
                      <span>{activeUser}</span>
                      {activeUser === 'Pranjal' && <Lock className="w-2.5 h-2.5 text-amber-500 ml-0.5" />}
                    </button>
                  </div>
                </div>
              </div>

              {/* Quick Sync, Reminders & Google Calendar Sync */}
              <div className="flex items-center gap-1.5 shrink-0">
                <ReminderCenter
                  followups={userFollowups}
                  quotations={userQuotations}
                  activeUser={activeUser}
                  onOpenDoneModal={(f) => setDoneModalFollowup(f)}
                  onOpenRescheduleModal={(f) => setRescheduleModalFollowup(f)}
                  onOpenQuotation={(id) => setSelectedQuotationId(id)}
                />
                <button
                  type="button"
                  onClick={handleTriggerSync}
                  disabled={isSyncing}
                  className="min-h-[34px] flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 active:scale-95 transition disabled:opacity-50 shadow-2xs"
                  title="Quick sync Google Sheet"
                >
                  <RotateCw className={`w-3.5 h-3.5 text-[#007AFF] ${isSyncing ? 'animate-spin' : ''}`} />
                  <span className="text-[11px]">Sync</span>
                </button>
                <GoogleCalendarButton
                  variant="pill"
                  followups={userFollowups}
                  quotations={userQuotations}
                  onSyncComplete={() => loadData(true)}
                />
              </div>
            </div>

            {/* Quick Metrics Micro-Bar on Phone */}
            <div className="mt-2 flex items-center justify-between text-[11px] text-slate-500 border-t border-slate-100/80 pt-1.5">
              <span className="font-medium text-slate-600 flex items-center gap-1">
                <strong className="text-slate-900 font-bold">{userMetrics.uniqueActiveClients ?? userMetrics.activeCount}</strong> leads
                <span className="text-slate-300">·</span>
                <strong className="text-[#007AFF] font-bold">{dueTodayCount}</strong> today
                <span className="text-slate-300">·</span>
                <strong className="text-rose-600 font-bold">{overdueCount}</strong> overdue
              </span>
              {latestSync?.completed_at && (
                <span className="text-slate-400 text-[10px]">
                  Synced {new Date(latestSync.completed_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
              )}
            </div>
          </div>

          {/* Desktop Streamlined Profile & Workspace Header (hidden md:flex) */}
          <div className="hidden md:flex mb-6 flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3.5">
            <div className="flex items-center gap-4">
              {/* Aston GmbH Top Brand Banner */}
              <div className="flex items-center gap-3 pr-3 border-r border-slate-200">
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-white border border-slate-200 p-1 shadow-xs overflow-hidden">
                  <img
                    src="/assets/aistudio/Screenshot_2026-11-10_at_16.56.12_a07b5ae4.png"
                    alt="Aston GmbH Logo"
                    className="h-full w-full object-contain"
                  />
                </div>
                <div>
                  <h2 className="text-sm font-black tracking-tight text-slate-900 uppercase">
                    ASTON GMBH
                  </h2>
                  <p className="text-[11px] text-slate-500 font-medium">
                    Quotation Follow-Up CRM
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-xs font-medium text-slate-500">Workspace:</span>
                <div className="inline-flex items-center rounded-xl bg-white border border-slate-200 p-1 shadow-xs">
                  <button
                    type="button"
                    onClick={() => {
                      if (activeUser !== 'Pranjal') {
                        handleSwitchUserSuccess('Pranjal');
                      }
                    }}
                    className={`flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-medium transition ${
                      activeUser === 'Pranjal'
                        ? 'bg-cyan-600 text-white shadow-xs font-semibold'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                    title="Switch to Pranjal"
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${activeUser === 'Pranjal' ? 'bg-white' : 'bg-slate-300'}`} />
                    <span>Pranjal</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (activeUser !== 'Shubham') {
                        setTargetSwitchUser('Shubham');
                      }
                    }}
                    className={`flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-medium transition ${
                      activeUser === 'Shubham'
                        ? 'bg-cyan-600 text-white shadow-xs font-semibold'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                    title="Shubham (Protected by PIN 5678)"
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${activeUser === 'Shubham' ? 'bg-white' : 'bg-slate-300'}`} />
                    <span>Shubham</span>
                    {activeUser !== 'Shubham' && <Lock className="w-2.5 h-2.5 text-amber-500" />}
                  </button>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2.5 text-xs text-slate-600">
              <ReminderCenter
                followups={userFollowups}
                quotations={userQuotations}
                activeUser={activeUser}
                onOpenDoneModal={(f) => setDoneModalFollowup(f)}
                onOpenRescheduleModal={(f) => setRescheduleModalFollowup(f)}
                onOpenQuotation={(id) => setSelectedQuotationId(id)}
              />
              <GoogleCalendarButton
                variant="pill"
                followups={userFollowups}
                quotations={userQuotations}
                onSyncComplete={() => loadData(true)}
              />
              <span className="text-slate-300 hidden sm:inline">•</span>
              <span className="inline-flex items-center gap-1">
                <span className="font-semibold text-slate-900">{userMetrics.uniqueActiveClients ?? userMetrics.activeCount}</span> active leads
              </span>
              <span className="text-slate-300">•</span>
              <span className="inline-flex items-center gap-1">
                <span className="font-semibold text-[#007AFF]">{dueTodayCount}</span> due today
              </span>
              <span className="text-slate-300">•</span>
              <span className="inline-flex items-center gap-1">
                <span className="font-semibold text-rose-600">{overdueCount}</span> overdue
              </span>
              {latestSync?.completed_at && (
                <>
                  <span className="text-slate-300 hidden lg:inline">•</span>
                  <span className="text-slate-500 text-[11px] hidden lg:inline">
                    Synced {new Date(latestSync.completed_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </>
              )}
            </div>
          </div>

          {loading ? (
            <div className="flex h-96 flex-col items-center justify-center gap-3 text-slate-500">
              <RotateCw className="h-8 w-8 animate-spin text-cyan-600" />
              <p className="text-sm font-medium text-slate-700">Loading Quotation CRM...</p>
            </div>
          ) : (
            <>
              {activeTab === 'today' && (
                <MyDayView
                  metrics={userMetrics}
                  followups={userFollowups}
                  quotations={userQuotations}
                  activeUser={activeUser}
                  onOpenQuotation={(id) => setSelectedQuotationId(id)}
                  onOpenDoneModal={(f) => setDoneModalFollowup(f)}
                  onOpenRescheduleModal={(f) => setRescheduleModalFollowup(f)}
                  onOpenNewFollowUpForQuotation={(id) => handleOpenNewFollowUp(id)}
                  onRefresh={() => loadData(false)}
                  isRefreshing={isRefreshing}
                  onBulkActionSuccess={() => loadData(true)}
                />
              )}

              {activeTab === 'quotations' && (
                <QuotationsView
                  quotations={userQuotations}
                  metrics={userMetrics}
                  activeUser={activeUser}
                  filterOptions={filterOptions}
                  onOpenQuotation={(id) => setSelectedQuotationId(id)}
                  onOpenNewFollowUpForQuotation={(id) => handleOpenNewFollowUp(id)}
                  onOpenDoneModal={(f) => setDoneModalFollowup(f)}
                  onOpenRescheduleModal={(f) => setRescheduleModalFollowup(f)}
                  onOpenNewQuotation={() => handleOpenNewQuotation()}
                  onRefresh={() => loadData(false)}
                  isRefreshing={isRefreshing}
                />
              )}

              {activeTab === 'clients' && (
                <ClientsView
                  clients={userClients}
                  quotations={userQuotations}
                  activeUser={activeUser}
                  onOpenQuotation={(id) => setSelectedQuotationId(id)}
                  onOpenNewQuotation={(cid) => handleOpenNewQuotation(cid)}
                  onRefresh={() => loadData(false)}
                  isRefreshing={isRefreshing}
                />
              )}

              {activeTab === 'calendar' && (
                <CalendarView
                  followups={userFollowups}
                  quotations={userQuotations}
                  onOpenQuotation={(id) => setSelectedQuotationId(id)}
                  onOpenDoneModal={(f) => setDoneModalFollowup(f)}
                  onOpenRescheduleModal={(f) => setRescheduleModalFollowup(f)}
                  onRefresh={() => loadData(false)}
                  isRefreshing={isRefreshing}
                />
              )}

              {activeTab === 'settings' && (
                <SettingsView
                  settings={settings}
                  syncHistory={syncHistory}
                  quotations={userQuotations}
                  clients={userClients}
                  followups={userFollowups}
                  supabaseStatus={supabaseStatus}
                  onTriggerSync={handleTriggerSync}
                  isSyncing={isSyncing}
                  onSettingsUpdated={() => loadData(true)}
                />
              )}
            </>
          )}
        </div>
      </main>

      {/* Modals */}
      {/* 1. Quotation Detail Modal */}
      {selectedQuotationId && (
        <QuotationDetailModal
          quotationId={selectedQuotationId}
          activeUser={activeUser}
          onClose={() => setSelectedQuotationId(null)}
          onOpenDoneModal={(f) => setDoneModalFollowup(f)}
          onOpenRescheduleModal={(f) => setRescheduleModalFollowup(f)}
          onOpenNewFollowUpForQuotation={(id) => handleOpenNewFollowUp(id)}
          onQuotationUpdated={() => loadData(true)}
        />
      )}

      {/* 2. Follow-Up Done Modal (Outcomes + Next Action) */}
      {doneModalFollowup && (
        <FollowUpDoneModal
          followup={doneModalFollowup}
          quotation={quotations.find((q) => q.id === doneModalFollowup.quotation_id)}
          activeUser={activeUser}
          onClose={() => setDoneModalFollowup(null)}
          onSave={handleCompleteFollowUp}
        />
      )}

      {/* 3. Reschedule Modal */}
      {rescheduleModalFollowup && (
        <RescheduleModal
          followup={rescheduleModalFollowup}
          onClose={() => setRescheduleModalFollowup(null)}
          onReschedule={handleRescheduleFollowUp}
        />
      )}

      {/* 4. Schedule New Follow-Up Modal */}
      {newFollowUpModalOpen && (
        <NewFollowUpModal
          quotations={userQuotations}
          initialQuotationId={newFollowUpInitialQuotationId}
          onClose={() => {
            setNewFollowUpModalOpen(false);
            setNewFollowUpInitialQuotationId(null);
          }}
          onSave={handleCreateFollowUp}
        />
      )}

        {/* 5. Switch User PIN 1234 Verification Modal */}
        {targetSwitchUser && (
          <SwitchUserModal
            isOpen={Boolean(targetSwitchUser)}
            currentUser={activeUser}
            targetUser={targetSwitchUser}
            onClose={() => setTargetSwitchUser(null)}
            onSuccess={handleSwitchUserSuccess}
          />
        )}

        {/* 6. New Quotation Modal (Direct CRM quote, not from backend sheet sync) */}
        {isNewQuotationModalOpen && (
          <NewQuotationModal
            isOpen={isNewQuotationModalOpen}
            onClose={() => {
              setIsNewQuotationModalOpen(false);
              setNewQuotationInitialClientId(undefined);
            }}
            onSuccess={handleNewQuotationSuccess}
            clients={clients}
            activeUser={activeUser}
            knownSenders={filterOptions.senders}
            initialClientId={newQuotationInitialClientId}
          />
        )}
      </div>
  );
}
