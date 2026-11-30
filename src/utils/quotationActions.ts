import { formatIndianCurrency } from '../../server/normalizer';
import { AppStatus, Temperature } from '../types';

export interface QuickScheduleOption {
  label: string;
  shortLabel: string;
  days: number;
}

export const QUICK_SCHEDULE_PRESETS: QuickScheduleOption[] = [
  { label: 'Tomorrow', shortLabel: '+1d', days: 1 },
  { label: 'In 1 Week', shortLabel: '+7d', days: 7 },
];

export function getQuickScheduleDate(daysAhead: number): string {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  return d.toISOString().split('T')[0];
}

export const STAGE_OPTIONS: { status: AppStatus; label: string; color: string }[] = [
  { status: 'New', label: 'New', color: 'bg-slate-100 text-slate-700 border-slate-300' },
  { status: 'Active', label: 'Active', color: 'bg-cyan-50 text-cyan-800 border-cyan-300' },
  { status: 'In Discussion', label: 'In Discussion', color: 'bg-blue-50 text-blue-800 border-blue-300' },
  { status: 'Waiting for Client', label: 'Waiting', color: 'bg-amber-50 text-amber-800 border-amber-300' },
  { status: 'Won', label: 'Converted ✓', color: 'bg-emerald-100 text-emerald-800 border-emerald-300' },
  { status: 'Lost', label: 'Lost', color: 'bg-rose-100 text-rose-800 border-rose-300' },
];

export const TEMPERATURE_OPTIONS: { temp: Temperature; label: string; icon: string }[] = [
  { temp: 'hot', label: 'Hot', icon: '🔥' },
  { temp: 'warm', label: 'Warm', icon: '☀️' },
  { temp: 'cold', label: 'Cold', icon: '❄️' },
];

/**
 * Checks if a contact phone string has enough digits (at least 10) for calling or WhatsApp.
 */
export function isCallablePhone(phone?: string | null): boolean {
  if (!phone) return false;
  const digits = String(phone).replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 15;
}

/**
 * Normalizes a salesperson name for polite WhatsApp intro (e.g., "Shubham Khanna" -> "Shubham").
 */
function resolveWhatsAppRepName(senderName?: string | null, activeWorkerName?: string | null): string {
  const genericNames = new Set(['', 'direct sales', 'direct crm', 'admin', 'sales', 'all', 'none', 'n/a', 'unknown']);

  const cleanSender = String(senderName || '').trim();
  if (cleanSender && !genericNames.has(cleanSender.toLowerCase())) {
    const first = cleanSender.split(/\s+/)[0];
    return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
  }

  const cleanActive = String(activeWorkerName || '').trim();
  if (cleanActive && !genericNames.has(cleanActive.toLowerCase())) {
    const first = cleanActive.split(/\s+/)[0];
    return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
  }

  return 'Aston GmbH Team';
}

/**
 * Generates a pre-filled WhatsApp click-to-chat URL with a professional swimming pool quotation follow-up message.
 * Uses the quotation's actual sender_name FIRST (so Shubham's quotes never go out signed as Pranjal),
 * falling back to activeWorkerName only when the quote has no real sender assigned.
 */
export function generateWhatsAppUrl(
  phone: string,
  clientName: string,
  poolType?: string | null,
  price?: number | null,
  senderName?: string | null,
  activeWorkerName?: string | null
): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return '';

  let waPhone = digits;
  if (digits.length === 10) {
    waPhone = `91${digits}`;
  } else if (digits.length === 11 && digits.startsWith('0')) {
    waPhone = `91${digits.slice(1)}`;
  }

  const cleanClient = clientName?.trim() || 'Sir/Ma\'am';
  const repName = resolveWhatsAppRepName(senderName, activeWorkerName);

  const poolDetails = poolType ? `for your ${poolType}` : 'for your swimming pool project';
  const priceText = price && price > 0 ? ` (${formatIndianCurrency(price)})` : '';

  const message = `Hi ${cleanClient}, this is ${repName} from Aston GmbH following up on the quotation shared ${poolDetails}${priceText}. Let me know if you have any questions or would like to discuss next steps or customize any specifications!`;

  return `https://wa.me/${waPhone}?text=${encodeURIComponent(message)}`;
}
