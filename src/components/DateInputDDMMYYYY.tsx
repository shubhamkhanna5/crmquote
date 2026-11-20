import React, { useState, useEffect, useRef } from 'react';
import { Calendar } from 'lucide-react';
import { formatDDMMYYYY } from '../utils/dateUtils';

interface DateInputDDMMYYYYProps {
  value: string; // ISO YYYY-MM-DD
  onChange: (isoDate: string) => void;
  placeholder?: string;
  required?: boolean;
  theme?: 'light' | 'dark';
  className?: string;
  id?: string;
}

/**
 * Parses typed DD/MM/YYYY, DD-MM-YYYY, or YYYY-MM-DD strictly into ISO YYYY-MM-DD.
 */
export function parseDDMMYYYYToISO(val: string): string | null {
  if (!val || !val.trim()) return null;
  const trimmed = val.trim();

  const dmyMatch = trimmed.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (dmyMatch) {
    const day = parseInt(dmyMatch[1], 10);
    const month = parseInt(dmyMatch[2], 10);
    const year = parseInt(dmyMatch[3], 10);
    if (year >= 2000 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  const ymdMatch = trimmed.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (ymdMatch) {
    const year = parseInt(ymdMatch[1], 10);
    const month = parseInt(ymdMatch[2], 10);
    const day = parseInt(ymdMatch[3], 10);
    if (year >= 2000 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  return null;
}

/**
 * Standardized DD/MM/YYYY date input used across every CRM modal & form.
 * Never shows ambiguous browser-locale MM/DD/YYYY strings, while still offering
 * a native calendar date-picker popup via the calendar icon button.
 */
export const DateInputDDMMYYYY: React.FC<DateInputDDMMYYYYProps> = ({
  value,
  onChange,
  placeholder = 'DD/MM/YYYY',
  required = false,
  theme = 'light',
  className = '',
  id,
}) => {
  const [displayText, setDisplayText] = useState(() => (value ? formatDDMMYYYY(value) : ''));
  const nativePickerRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDisplayText(value ? formatDDMMYYYY(value) : '');
  }, [value]);

  const handleTextChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    setDisplayText(raw);
    const parsed = parseDDMMYYYYToISO(raw);
    if (parsed) {
      onChange(parsed);
    }
  };

  const handleBlur = () => {
    if (!displayText.trim()) {
      if (!required) onChange('');
      else setDisplayText(value ? formatDDMMYYYY(value) : '');
      return;
    }
    const parsed = parseDDMMYYYYToISO(displayText);
    if (parsed) {
      onChange(parsed);
      setDisplayText(formatDDMMYYYY(parsed));
    } else {
      setDisplayText(value ? formatDDMMYYYY(value) : '');
    }
  };

  const handleOpenPicker = () => {
    const el = nativePickerRef.current;
    if (!el) return;
    if (typeof (el as any).showPicker === 'function') {
      try {
        (el as any).showPicker();
        return;
      } catch {
        // Fallback below
      }
    }
    el.focus();
    el.click();
  };

  const inputStyles =
    theme === 'dark'
      ? 'border-slate-700 bg-slate-900 text-white placeholder-slate-500 focus:border-cyan-500'
      : 'border-slate-300 bg-white text-slate-800 placeholder-slate-400 focus:border-teal-600';

  const btnStyles =
    theme === 'dark'
      ? 'text-slate-400 hover:text-cyan-400 hover:bg-slate-800'
      : 'text-slate-500 hover:text-teal-700 hover:bg-slate-100';

  return (
    <div className={`relative flex items-center ${className}`}>
      <input
        id={id}
        type="text"
        inputMode="numeric"
        placeholder={placeholder}
        value={displayText}
        onChange={handleTextChange}
        onBlur={handleBlur}
        required={required}
        className={`w-full rounded-xl border pl-3 pr-10 py-2 text-xs sm:text-sm font-mono font-semibold focus:outline-none shadow-2xs transition ${inputStyles}`}
      />
      <div className="absolute right-1.5 flex items-center justify-center">
        <button
          type="button"
          onClick={handleOpenPicker}
          className={`relative flex h-7 w-7 items-center justify-center rounded-lg transition ${btnStyles}`}
          title="Open calendar picker (DD/MM/YYYY)"
          aria-label="Pick date from calendar"
        >
          <Calendar className="h-4 w-4 pointer-events-none" />
          <input
            ref={nativePickerRef}
            type="date"
            value={value || ''}
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              if (e.target.value) {
                onChange(e.target.value);
                setDisplayText(formatDDMMYYYY(e.target.value));
              }
            }}
            className="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
          />
        </button>
      </div>
    </div>
  );
};
