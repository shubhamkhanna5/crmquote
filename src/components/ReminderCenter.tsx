import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Bell,
  BellRing,
  Calendar,
  CheckCircle2,
  Clock,
  AlertCircle,
  Phone,
  MessageCircle,
  X,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { FollowUp, Quotation, ActiveUser } from '../types';
import { formatDDMMYYYY } from '../utils/dateUtils';
import { formatIndianCurrency } from '../../server/normalizer';
import { generateWhatsAppUrl, isCallablePhone } from '../utils/quotationActions';
import { isGoogleCalendarConnected, signInWithGoogleCalendar } from '../services/googleCalendar';
import { useToast } from './Toast';

interface ReminderCenterProps {
  followups: FollowUp[];
  quotations: Quotation[];
  activeUser?: ActiveUser;
  onOpenDoneModal: (followup: FollowUp) => void;
  onOpenRescheduleModal: (followup: FollowUp) => void;
  onOpenQuotation: (quotationId: string) => void;
}

/**
 * Real in-app Reminder Center + Browser Notification Scheduler.
 * Fixes Bug #8 ("Nothing reminds you"):
 * - Checks every 60s for follow-ups due today whose scheduled time has arrived (or within 15 mins)
 * - Fires browser Notification API alerts (if enabled) + in-app toast alerts (deduplicated per session)
 * - Shows a header Bell badge with Due Today & Recent Overdue follow-ups + Calendar sync reconnect status
 */
export const ReminderCenter: React.FC<ReminderCenterProps> = ({
  followups,
  quotations,
  activeUser,
  onOpenDoneModal,
  onOpenRescheduleModal,
  onOpenQuotation,
}) => {
  const { showToast } = useToast();
  const [open, setOpen] = useState(false);
  const [notifPermission, setNotifPermission] = useState<NotificationPermission>(() =>
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'default'
  );
  const [alertsEnabled, setAlertsEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem('crm_reminders_enabled') !== 'false';
    } catch {
      return true;
    }
  });
  const [gcalConnected, setGcalConnected] = useState<boolean>(() => isGoogleCalendarConnected());
  const notifiedIdsRef = useRef<Set<string>>(new Set());
  const panelRef = useRef<HTMLDivElement | null>(null);

  const todayStr = new Date().toISOString().split('T')[0];

  // Deduplicate active follow-ups per quotation
  const activeReminders = useMemo(() => {
    const map = new Map<string, FollowUp>();
    for (const f of followups) {
      if (!['Due', 'Overdue', 'Scheduled'].includes(f.status)) continue;
      const existing = map.get(f.quotation_id);
      if (!existing || (f.scheduled_date > todayStr && existing.scheduled_date <= todayStr)) {
        map.set(f.quotation_id, f);
      }
    }
    return Array.from(map.values());
  }, [followups, todayStr]);

  const dueTodayList = useMemo(
    () =>
      activeReminders
        .filter((f) => f.status === 'Due')
        .sort((a, b) => (a.scheduled_time || '10:30').localeCompare(b.scheduled_time || '10:30')),
    [activeReminders]
  );

  // Recent overdue (<= 14 days) prioritized over bulk legacy overdue
  const recentOverdueList = useMemo(() => {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 14);
    const cutoffStr = cutoff.toISOString().split('T')[0];
    return activeReminders
      .filter((f) => f.status === 'Overdue' && f.scheduled_date >= cutoffStr)
      .sort((a, b) => b.scheduled_date.localeCompare(a.scheduled_date));
  }, [activeReminders]);

  const totalOverdueCount = useMemo(
    () => activeReminders.filter((f) => f.status === 'Overdue').length,
    [activeReminders]
  );

  const badgeCount = dueTodayList.length + recentOverdueList.length;

  // Listen to Google Calendar connection status changes
  useEffect(() => {
    const handler = () => setGcalConnected(isGoogleCalendarConnected());
    window.addEventListener('gcal_auth_state_changed', handler);
    return () => window.removeEventListener('gcal_auth_state_changed', handler);
  }, []);

  // Close popover on click outside or Escape
  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleEsc, true);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleEsc, true);
    };
  }, [open]);

  // Live 60-second reminder checker for due-now follow-ups
  useEffect(() => {
    if (!alertsEnabled) return;

    const checkReminders = () => {
      const now = new Date();
      const nowMinutes = now.getHours() * 60 + now.getMinutes();

      for (const f of dueTodayList) {
        if (notifiedIdsRef.current.has(f.id)) continue;
        const [h, m] = (f.scheduled_time || '10:30').split(':').map((n) => parseInt(n, 10));
        const schedMinutes = (isNaN(h) ? 10 : h) * 60 + (isNaN(m) ? 30 : m);

        // Trigger reminder if scheduled time is within 15 minutes or already passed today
        if (nowMinutes >= schedMinutes - 15) {
          notifiedIdsRef.current.add(f.id);
          const clientName = f.quotation?.client_name || 'Client';
          const title = `Follow-Up Due: ${clientName}`;
          const body = `${f.type} scheduled at ${f.scheduled_time || '10:30'} (${formatIndianCurrency(
            f.quotation?.quotation_price || 0
          )})`;

          showToast(`🔔 ${title} — ${f.type} at ${f.scheduled_time || '10:30'}`, 'info', 8000, {
            action: {
              label: 'Log Outcome',
              onClick: () => onOpenDoneModal(f),
            },
          });

          if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
            try {
              new Notification(title, {
                body,
                icon: '/assets/aistudio/Screenshot_2026-11-10_at_16.56.12_a07b5ae4.png',
                tag: `followup-${f.id}`,
              });
            } catch {
              // Ignore browser notification restrictions inside iframe
            }
          }
        }
      }
    };

    checkReminders();
    const timer = setInterval(checkReminders, 60 * 1000);
    return () => clearInterval(timer);
  }, [alertsEnabled, dueTodayList, showToast, onOpenDoneModal]);

  const handleToggleAlerts = async () => {
    if (!alertsEnabled) {
      setAlertsEnabled(true);
      try {
        localStorage.setItem('crm_reminders_enabled', 'true');
      } catch {}
      if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'default') {
        try {
          const perm = await Notification.requestPermission();
          setNotifPermission(perm);
          if (perm === 'granted') {
            showToast('Browser & in-app follow-up reminders enabled!', 'success');
            return;
          }
        } catch {}
      }
      showToast('In-app follow-up reminders enabled!', 'success');
    } else {
      setAlertsEnabled(false);
      try {
        localStorage.setItem('crm_reminders_enabled', 'false');
      } catch {}
      showToast('In-app reminders muted', 'info');
    }
  };

  const handleEnableBrowserNotif = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      showToast('Browser notifications not supported here — in-app alerts stay active.', 'info');
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      setNotifPermission(perm);
      if (perm === 'granted') {
        showToast('Desktop/browser notifications enabled!', 'success');
      } else {
        showToast('Notification permission denied — in-app toast reminders remain active.', 'info');
      }
    } catch {
      showToast('Could not request browser notifications inside preview frame.', 'info');
    }
  };

  return (
    <div className="relative" ref={panelRef}>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className={`relative flex h-9 min-w-[36px] items-center justify-center gap-1.5 rounded-xl border px-2.5 text-xs font-semibold transition active:scale-95 ${
          badgeCount > 0
            ? 'border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
            : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
        }`}
        title="Follow-Up Reminders & Alerts"
        aria-label="Open reminders"
      >
        {badgeCount > 0 ? (
          <BellRing className="h-4 w-4 text-amber-600" />
        ) : (
          <Bell className="h-4 w-4 text-slate-500" />
        )}
        <span className="hidden lg:inline">Reminders</span>
        {badgeCount > 0 && (
          <span className="flex h-4 min-w-[18px] items-center justify-center rounded-full bg-rose-600 px-1 text-[10px] font-extrabold text-white">
            {badgeCount}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-[320px] sm:w-[370px] rounded-2xl border border-slate-200 bg-white shadow-2xl z-50 overflow-hidden animate-in fade-in duration-150">
          {/* Header */}
          <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50/90 px-4 py-3">
            <div className="flex items-center gap-2">
              <BellRing className="h-4 w-4 text-amber-600" />
              <div>
                <h3 className="text-xs font-bold text-slate-900">Follow-Up Reminders</h3>
                <p className="text-[11px] text-slate-500">
                  {dueTodayList.length} due today · {recentOverdueList.length} recent overdue
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={handleToggleAlerts}
                className={`rounded-lg p-1.5 text-xs transition ${
                  alertsEnabled ? 'text-teal-700 bg-teal-50 hover:bg-teal-100' : 'text-slate-400 bg-slate-100 hover:bg-slate-200'
                }`}
                title={alertsEnabled ? 'Mute in-app alerts' : 'Enable in-app alerts'}
              >
                {alertsEnabled ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition"
                aria-label="Close reminders"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Browser Notification & Google Calendar Health Banner */}
          <div className="space-y-1.5 border-b border-slate-100 bg-slate-50/50 px-3.5 py-2.5">
            {notifPermission !== 'granted' && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-blue-200 bg-blue-50/70 px-2.5 py-1.5 text-[11px] text-blue-900">
                <span>Turn on browser push reminders for scheduled calls</span>
                <button
                  type="button"
                  onClick={handleEnableBrowserNotif}
                  className="shrink-0 rounded-lg bg-blue-600 px-2 py-1 font-bold text-white hover:bg-blue-700 transition"
                >
                  Enable
                </button>
              </div>
            )}
            {!gcalConnected && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-[11px] text-amber-900">
                <span>Google Calendar disconnected — reconnect to sync</span>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await signInWithGoogleCalendar();
                      setGcalConnected(isGoogleCalendarConnected());
                    } catch (e: any) {
                      showToast(e?.message || 'Google Calendar sign-in cancelled', 'error');
                    }
                  }}
                  className="shrink-0 rounded-lg bg-amber-600 px-2 py-1 font-bold text-white hover:bg-amber-700 transition"
                >
                  Reconnect
                </button>
              </div>
            )}
          </div>

          {/* Reminder List */}
          <div className="max-h-[360px] overflow-y-auto divide-y divide-slate-100">
            {dueTodayList.length === 0 && recentOverdueList.length === 0 ? (
              <div className="p-6 text-center">
                <CheckCircle2 className="mx-auto h-7 w-7 text-emerald-500 mb-1.5" />
                <p className="text-xs font-bold text-slate-800">No urgent reminders right now</p>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  {totalOverdueCount > 0
                    ? `${totalOverdueCount} older backlog item(s) available in My Day & Calendar.`
                    : 'All caught up on scheduled follow-ups!'}
                </p>
              </div>
            ) : (
              <>
                {dueTodayList.map((f) => {
                  const q = quotations.find((item) => item.id === f.quotation_id);
                  const phone = f.quotation?.contact_number || q?.contact_number || '';
                  const validPhone = isCallablePhone(phone);
                  return (
                    <div key={f.id} className="p-3 hover:bg-slate-50/70 transition space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            onOpenQuotation(f.quotation_id);
                          }}
                          className="text-left min-w-0 flex-1"
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="inline-flex items-center gap-1 rounded bg-teal-50 border border-teal-200 px-1.5 py-0.5 text-[10px] font-bold text-teal-800">
                              <Clock className="h-2.5 w-2.5" />
                              Today {f.scheduled_time || '10:30'}
                            </span>
                            <span className="text-[10px] font-semibold text-slate-500">{f.type}</span>
                          </div>
                          <p className="text-xs font-bold text-slate-900 truncate mt-1">
                            {f.quotation?.client_name || 'Client'}
                          </p>
                        </button>
                        <span className="text-xs font-extrabold font-mono text-teal-700 shrink-0">
                          {formatIndianCurrency(f.quotation?.quotation_price || 0)}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {validPhone && (
                          <a
                            href={`tel:${phone.replace(/\s+/g, '')}`}
                            className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2 py-1 text-[11px] font-bold text-emerald-800 hover:bg-emerald-100"
                          >
                            <Phone className="h-3 w-3" /> Call
                          </a>
                        )}
                        {validPhone && (
                          <a
                            href={generateWhatsAppUrl(
                              phone,
                              f.quotation?.client_name || 'Client',
                              f.quotation?.pool_type,
                              f.quotation?.quotation_price,
                              f.quotation?.sender_name,
                              activeUser
                            )}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 rounded-lg bg-[#25D366] px-2 py-1 text-[11px] font-bold text-white hover:bg-[#20BD5A]"
                          >
                            <MessageCircle className="h-3 w-3" /> WA
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            onOpenDoneModal(f);
                          }}
                          className="ml-auto inline-flex items-center gap-1 rounded-lg bg-[#007AFF] px-2.5 py-1 text-[11px] font-bold text-white hover:bg-[#0066D6]"
                        >
                          <CheckCircle2 className="h-3 w-3" /> Done
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            onOpenRescheduleModal(f);
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          <Calendar className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}

                {recentOverdueList.map((f) => (
                  <div key={f.id} className="p-3 hover:bg-rose-50/30 transition space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setOpen(false);
                          onOpenQuotation(f.quotation_id);
                        }}
                        className="text-left min-w-0 flex-1"
                      >
                        <span className="inline-flex items-center gap-1 rounded bg-rose-50 border border-rose-200 px-1.5 py-0.5 text-[10px] font-bold text-rose-700">
                          <AlertCircle className="h-2.5 w-2.5" />
                          Overdue · {formatDDMMYYYY(f.scheduled_date)}
                        </span>
                        <p className="text-xs font-bold text-slate-900 truncate mt-1">
                          {f.quotation?.client_name || 'Client'}
                        </p>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setOpen(false);
                          onOpenDoneModal(f);
                        }}
                        className="shrink-0 rounded-lg bg-slate-900 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-slate-800"
                      >
                        Log Done
                      </button>
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
