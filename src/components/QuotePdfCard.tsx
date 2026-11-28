import React from 'react';
import { FileText, ExternalLink } from 'lucide-react';
import { formatIndianCurrency } from '../../server/normalizer';
import { formatDDMMYYYY } from '../utils/dateUtils';

type Act = { id?: string; created_at: string; metadata?: Record<string, any> };

export function latestQuotePdf(activities: Act[]): Record<string, any> | null {
  const acts = (activities || []).filter(
    (a) =>
      a.metadata &&
      a.metadata.kind === 'quote_pdf' &&
      typeof a.metadata.drive_file_id === 'string' &&
      /^[A-Za-z0-9_-]{10,}$/.test(a.metadata.drive_file_id)
  );
  acts.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  return acts[0] ? { ...acts[0].metadata!, created_at: acts[0].created_at } : null;
}

export const QuotePdfCard: React.FC<{ activities: Act[]; crmPrice: number | null | undefined }> = ({ activities, crmPrice }) => {
  const q = latestQuotePdf(activities);
  if (!q) {
    return (
      <div className="rounded-2xl border border-dashed border-slate-200 bg-white p-3 text-xs text-slate-400">
        No calculator quote PDF attached
      </div>
    );
  }
  const calc = Number(q.calc_price);
  const hist = Number(q.crm_price_at_generation ?? crmPrice);
  const differs = Number.isFinite(calc) && Number.isFinite(hist) && calc !== hist;
  return (
    <div className="rounded-2xl border border-amber-200 bg-amber-50/60 p-4 space-y-2 shadow-2xs" data-testid="quote-pdf-card">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-bold uppercase tracking-wider text-amber-900 flex items-center gap-1.5">
          <FileText className="w-3.5 h-3.5" />
          Newly generated calculator quote
        </span>
        <span className="text-[10px] font-mono text-amber-900">
          {q.generated_at ? formatDDMMYYYY(q.generated_at) : formatDDMMYYYY(q.created_at)}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2.5 text-xs">
        <div>
          <span className="text-slate-500 font-medium">Calculator price (new)</span>
          <p className="text-base font-extrabold text-slate-900 mt-0.5 font-mono">
            {Number.isFinite(calc) ? formatIndianCurrency(calc) : '—'} <span className="text-[10px] font-semibold">+ GST</span>
          </p>
        </div>
        <div>
          <span className="text-slate-500 font-medium">Historical CRM quoted amount</span>
          <p className="text-base font-bold text-slate-600 mt-0.5 font-mono">
            {Number.isFinite(hist) ? formatIndianCurrency(hist) : '—'}
          </p>
          <span className="text-[10px] text-slate-500">unchanged</span>
        </div>
      </div>
      {differs && (
        <p className="text-[11px] font-semibold text-amber-900">
          Not the same amount: the new calculator quote does not replace the historical CRM quote.
        </p>
      )}
      <a
        href={`https://drive.google.com/file/d/${q.drive_file_id}/view`}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1.5 rounded-xl border border-amber-300 bg-white px-3 py-2 text-xs font-semibold text-amber-900"
      >
        <ExternalLink className="w-3.5 h-3.5" />
        Open quote PDF{q.ast_ref ? ` (${q.ast_ref})` : ''}
      </a>
    </div>
  );
};
