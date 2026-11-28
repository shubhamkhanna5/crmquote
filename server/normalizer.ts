/**
 * Normalization and Deduplication Utilities for Quotation Follow-Up CRM
 * PRD Sections 13, 14, 15, 22, 74
 */

export interface NormalizedPhone {
  raw: string;
  normalized: string;
  display: string;
  digitsOnly: string;
}

/**
 * Checks whether a phone string has enough digits to be a callable/WhatsAppable number.
 */
export function isValidPhone(phone?: string | null): boolean {
  if (!phone) return false;
  const digits = String(phone).replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 15;
}

/**
 * Normalizes messy phone numbers into clean E.164 Indian standard (+91XXXXXXXXXX)
 * or international format while strictly rejecting truncated fragments (<10 digits).
 */
export function normalizePhone(raw: string | number | null | undefined): NormalizedPhone {
  let rawStr = String(raw ?? '').trim();
  if (!rawStr) {
    return { raw: '', normalized: '', display: '', digitsOnly: '' };
  }

  // Handle Excel / Google Sheets scientific notation like 9.87654E+09 or 9.1987654321E+11
  if (/^\d+(\.\d+)?[eE]\+?\d+$/.test(rawStr.replace(/\s+/g, ''))) {
    const asNum = Number(rawStr.replace(/\s+/g, ''));
    if (!isNaN(asNum) && isFinite(asNum)) {
      rawStr = Math.round(asNum).toString();
    }
  }

  // If multiple numbers are separated by /, comma, semicolon, newline, or "or", pick the first valid candidate
  const parts = rawStr
    .split(/[\/,;\n|]|\bor\b/i)
    .map((p) => p.trim())
    .filter(Boolean);

  const candidates = parts.length > 1 ? parts : [rawStr];

  let chosenRaw = rawStr;
  let digits = '';

  for (const part of candidates) {
    const d = part.replace(/\D/g, '');
    if (d.length >= 10 && d.length <= 15) {
      chosenRaw = part;
      digits = d;
      break;
    }
  }

  // Fallback to full string digits if none of the split parts matched
  if (!digits) {
    digits = rawStr.replace(/\D/g, '');
  }

  let normalized = '';
  let digitsOnly = '';

  if (digits.length === 10) {
    normalized = `+91${digits}`;
    digitsOnly = `91${digits}`;
  } else if (digits.length === 11 && digits.startsWith('0')) {
    normalized = `+91${digits.slice(1)}`;
    digitsOnly = `91${digits.slice(1)}`;
  } else if (digits.length === 12 && digits.startsWith('91')) {
    normalized = `+${digits}`;
    digitsOnly = digits;
  } else if (digits.length >= 10 && digits.length <= 15) {
    if (chosenRaw.trim().startsWith('+')) {
      normalized = `+${digits}`;
      digitsOnly = digits;
    } else if (digits.startsWith('00') && digits.length >= 12) {
      normalized = `+${digits.slice(2)}`;
      digitsOnly = digits.slice(2);
    } else {
      // Take last 10 digits for Indian mobile if prefixed with extra zeroes or code
      const last10 = digits.slice(-10);
      normalized = `+91${last10}`;
      digitsOnly = `91${last10}`;
    }
  } else {
    // Strictly reject truncated/incomplete fragments (<10 digits like "9592", "789", "72619")
    // or invalid concatenated garbage (>15 digits)
    normalized = '';
    digitsOnly = '';
  }

  // Human friendly display format e.g. +91 9876543210
  let display = normalized;
  if (normalized.startsWith('+91') && normalized.length === 13) {
    display = `+91 ${normalized.slice(3)}`;
  }

  return {
    raw: rawStr,
    normalized,
    display,
    digitsOnly,
  };
}

/**
 * Strips currency symbols (₹, Rs., commas, spaces) and converts to integer/numeric rupees
 */
export function normalizePrice(raw: string | number | null | undefined): number {
  if (typeof raw === 'number') {
    return isNaN(raw) ? 0 : Math.round(raw);
  }
  const clean = String(raw || '')
    .replace(/[₹,$\s]/g, '')
    .replace(/^rs\.?/i, '')
    .trim();
  const parsed = parseFloat(clean);
  return isNaN(parsed) ? 0 : Math.round(parsed);
}

/**
 * Formats integer rupees in clean Indian currency format: e.g. ₹14,50,000
 */
export function formatIndianCurrency(amount: number): string {
  if (isNaN(amount) || amount === null || amount === undefined) return '₹0';
  const isNegative = amount < 0;
  const abs = Math.abs(Math.round(amount));
  const s = abs.toString();
  if (s.length <= 3) {
    return `${isNegative ? '-' : ''}₹${s}`;
  }
  const lastThree = s.substring(s.length - 3);
  const otherNumbers = s.substring(0, s.length - 3);
  const formattedOther = otherNumbers.replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${isNegative ? '-' : ''}₹${formattedOther},${lastThree}`;
}

/**
 * Detects whether a cell inside a date column actually contains conversational note text
 * (e.g., "Spoke to client", "Switched off", "Call back next week") instead of a valid date.
 */
export function extractNoteFromDateField(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const str = String(raw).trim();
  if (!str) return null;

  // Purely numeric / ISO / slash / hyphen dates are dates, not notes
  if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T\s].*)?$/.test(str)) return null;
  if (/^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/.test(str)) return null;

  // Month-name dates like "12 Sep 2026", "Sep 12, 2026", "12-Sep-26"
  if (
    /^\d{1,2}[\s-/]+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*[\s,-/]+\d{2,4}$/i.test(
      str
    ) ||
    /^(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*[\s.-]+\d{1,2}(?:st|nd|rd|th)?(?:[\s,-]+\d{2,4})?$/i.test(
      str
    )
  ) {
    return null;
  }

  // If it contains at least 3 consecutive letters (and isn't just a date format), treat it as note text!
  if (/[a-zA-Z]{3,}/.test(str)) {
    return str;
  }

  return null;
}

/**
 * Normalizes diverse Google Sheets date strings into strict YYYY-MM-DD
 * Handles: YYYY-MM-DD, DD-MM-YYYY, DD/MM/YYYY, DD-Mon-YY, etc.
 */
export function normalizeDate(raw: string | null | undefined): string {
  const parsed = normalizeOptionalDate(raw);
  if (parsed) return parsed;
  return new Date().toISOString().split('T')[0];
}

/**
 * Same as normalizeDate but returns null if the raw string is empty, invalid,
 * or contains conversational note text (e.g., "Spoke to client").
 */
export function normalizeOptionalDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const str = String(raw).trim();
  if (!str) return null;

  // Reject note text sitting in a date column
  if (extractNoteFromDateField(str)) return null;

  // Already YYYY-MM-DD (with optional ISO time)
  const ymd = str.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (ymd) {
    const year = parseInt(ymd[1], 10);
    const month = parseInt(ymd[2], 10);
    const day = parseInt(ymd[3], 10);
    if (year >= 2000 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  // DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY
  const dmy = str.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (dmy) {
    let day = parseInt(dmy[1], 10);
    let month = parseInt(dmy[2], 10);
    let year = parseInt(dmy[3], 10);
    if (year < 100) year += 2000;

    // Handle cases where month > 12 (means it was MM/DD/YYYY in sheet)
    if (month > 12 && day <= 12) {
      const temp = day;
      day = month;
      month = temp;
    }

    if (year >= 2000 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  // Month names like "12 Sep 2026" or "Sep 12, 2026"
  const monthNames: Record<string, number> = {
    jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
    jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  };
  const dMonY = str.match(/^(\d{1,2})[\s-/]+([a-zA-Z]+)[\s,-/]+(\d{2,4})$/);
  if (dMonY) {
    const day = parseInt(dMonY[1], 10);
    const monKey = dMonY[2].toLowerCase().slice(0, 4);
    const month = monthNames[monKey] || monthNames[monKey.slice(0, 3)];
    let year = parseInt(dMonY[3], 10);
    if (year < 100) year += 2000;
    if (month && day >= 1 && day <= 31 && year >= 2000 && year <= 2100) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    const year = parsed.getFullYear();
    if (year >= 2000 && year <= 2100) {
      return parsed.toISOString().split('T')[0];
    }
  }

  return null;
}

/**
 * Generates deterministic source_id for rows lacking explicit unique IDs (PRD Section 22)
 */
export function generateDeterministicSourceId(
  date: string,
  clientName: string,
  phone: string,
  price: number,
  dimensions: string
): string {
  const cleanName = normalizeClientBaseName(clientName)
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 24);
  const cleanPhone = String(phone || '').replace(/\D/g, '').slice(-10);
  const cleanDims = String(dimensions || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 14);
  const cleanPrice = String(price || 0);
  return `SYN_${date}_${cleanName}_${cleanPhone}_${cleanPrice}_${cleanDims}`;
}

/**
 * Normalizes a client name to detect same client with minor formatting/punctuation variations
 * e.g., "Mr. Nikul Aggarwal" vs "Mr Nikul Aggarwal", "Inscape Eco Village (30x15)" -> "inscape eco village"
 */
export function normalizeClientBaseName(name: string | null | undefined): string {
  if (!name) return '';
  return String(name)
    .toLowerCase()
    // Strip common honorifics so "Mr. Nikul Aggarwal" == "Mr Nikul Aggarwal"
    .replace(/^(mr\.?|mrs\.?|ms\.?|dr\.?|er\.?|ar\.?|shri|col\.?|colonel)\s+/i, '')
    // Strip trailing parenthetical qualifiers like (Option 2), (revised), (30x15)
    .replace(/\([^)]*\)/g, ' ')
    // Replace punctuation with spaces
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Checks whether two phone numbers match or one is a valid prefix/suffix of the other
 * (e.g., partial typed digits "9592" vs full "9592958600")
 */
export function phonesMatchOrPrefix(phoneA: string | null | undefined, phoneB: string | null | undefined): boolean {
  const dA = String(phoneA || '').replace(/\D/g, '');
  const dB = String(phoneB || '').replace(/\D/g, '');
  if (!dA || !dB) return false;

  const cleanA = dA.length === 12 && dA.startsWith('91') ? dA.slice(2) : dA.length === 11 && dA.startsWith('0') ? dA.slice(1) : dA;
  const cleanB = dB.length === 12 && dB.startsWith('91') ? dB.slice(2) : dB.length === 11 && dB.startsWith('0') ? dB.slice(1) : dB;

  if (cleanA === cleanB) return true;
  if (cleanA.length >= 3 && cleanB.length >= 3) {
    if (cleanA.startsWith(cleanB) || cleanB.startsWith(cleanA)) return true;
    if (cleanA.length >= 8 && cleanB.length >= 8 && cleanA.slice(-8) === cleanB.slice(-8)) return true;
  }
  return false;
}

/**
 * Checks whether a quotation/client record is a trial / test entry that should be excluded globally
 */
export function isTrialRecord(
  clientName?: string | null,
  phone?: string | null,
  rawPhone?: string | null
): boolean {
  const nameLower = String(clientName || '').trim().toLowerCase();
  const phoneDigits = String(phone || '').replace(/\D/g, '');
  const rawDigits = String(rawPhone || '').replace(/\D/g, '');

  if (nameLower === 'valued client' || nameLower.includes('valued client')) {
    return true;
  }
  if (
    phoneDigits.includes('9650081896') ||
    rawDigits.includes('9650081896')
  ) {
    return true;
  }
  return false;
}

/**
 * Trims and normalizes whitespace in free-text spreadsheet cells
 */
export function normalizeText(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  return String(raw).replace(/\s+/g, ' ').trim();
}

/**
 * Computes age in days from a YYYY-MM-DD date string to today
 */
export function computeAgeDays(dateStr: string): number {
  if (!dateStr) return 0;
  const parsed = new Date(dateStr);
  if (isNaN(parsed.getTime())) return 0;
  const now = new Date();
  const diffMs = now.getTime() - parsed.getTime();
  return Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));
}

export const calculateQuotationAgeDays = computeAgeDays;




/**
 * Same-quotation test used by every duplicate merge (sheet sync stage 1, store load, sanitize).
 * Two rows are one quotation only when client base name, quotation date AND price all match.
 * A shared phone number alone never merges quotations (a client can hold several independent quotes).
 * Rows whose terminal outcome (Won/Lost/Cancelled vs open) or order id differ are never merged.
 */
export function isSameQuoteDuplicate(
  a: { base: string; date?: string | null; price?: number | null; status?: string | null; orderId?: string | null },
  b: { base: string; date?: string | null; price?: number | null; status?: string | null; orderId?: string | null }
): boolean {
  if (!a.base || a.base !== b.base) return false;
  if (!a.date || a.date !== b.date) return false;
  if (!(Number(a.price) > 0) || Number(a.price) !== Number(b.price)) return false;
  const terminal = (st?: string | null): string => {
    const u = String(st || '').trim().toUpperCase();
    return u === 'WON' || u === 'LOST' || u === 'CANCELLED' || u === 'CANCEL' ? (u === 'CANCEL' ? 'CANCELLED' : u) : '';
  };
  // Any difference in terminal outcome (including Won/Lost vs open) or order id keeps the rows apart,
  // so a Won/Lost/order-id fact is never dropped by a merge.
  if (terminal(a.status) !== terminal(b.status)) return false;
  if (String(a.orderId || '').trim() !== String(b.orderId || '').trim()) return false;
  return true;
}
