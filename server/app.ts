import express from 'express';
import nodeCrypto from 'node:crypto';
import { db, DEFAULT_WORKSPACE_ID } from './db';
import { SyncService } from './syncService';
import { formatIndianCurrency, isTrialRecord, normalizeClientBaseName } from './normalizer';
import { Quotation, FollowUp, AppStatus, Temperature, Priority } from './types';

let hydrationPromise: Promise<any> | null = null;
export async function ensureDataReady() {
  if (db.getQuotations(DEFAULT_WORKSPACE_ID).length > 0) return;
  if (!hydrationPromise) {
    hydrationPromise = (async () => {
      try {
        const hydrated = await db.hydrateFromSupabase(DEFAULT_WORKSPACE_ID);
        // Never import from the sheet at boot when Supabase is the store (a failed read must not turn into writes, and previews share production data).
        if (!hydrated && !db.getSupabaseStatus().connected && db.getQuotations(DEFAULT_WORKSPACE_ID).length === 0) {
          await SyncService.runSync({ workspaceId: DEFAULT_WORKSPACE_ID });
        }
      } catch (e) {
        console.warn('[Data Init Warning]', e);
      } finally {
        hydrationPromise = null;
      }
    })();
  }
  await hydrationPromise;
}

export function createExpressApp() {
  const app = express();

  app.use(express.json({ limit: '10mb' }));

  // Allow popups (Google Auth, WhatsApp) without browser Cross-Origin-Opener-Policy blocking
  app.use((_req, res, next) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    next();
  });
  app.use(async (req, res, next) => {
    try {
      if (db.getQuotations(DEFAULT_WORKSPACE_ID).length === 0) {
        await ensureDataReady();
      }
    } catch (e) {
      console.warn('[Cold-start hydration warning]', e);
    }
    next();
  });

  // Reads see what other instances wrote (Supabase is the source of truth; at most one pull per few seconds).
  app.use(async (req, _res, next) => {
    try {
      if (req.method === 'GET' && !/\/(health|sync|settings|supabase)/.test(req.path)) {
        await db.ensureFresh(DEFAULT_WORKSPACE_ID);
        if (db.freshness.error) {
          // Never silently serve possibly-stale data: tell the client how old it is and why.
          _res.setHeader('X-Data-Stale', '1');
          _res.setHeader('X-Data-Age-Seconds', String(Math.round((Date.now() - db.freshness.okAt) / 1000)));
        }
      }
    } catch (e) {
      console.warn('[Freshness warning]', e);
    }
    next();
  });

  const opIdOf = (req: express.Request): string | undefined => {
    const h = req.header('x-op-id') || (req.body && req.body.op_id);
    return typeof h === 'string' && h.length >= 8 && h.length <= 100 ? 'ui-' + h : undefined;
  };
  const intentOf = (req: express.Request): string => {
    const { op_id, ...rest } = (req.body || {}) as any;
    return `${req.method} ${req.baseUrl}${req.path} ${JSON.stringify(rest)}`;
  };
  const saveFailed = (res: express.Response, err: any) =>
    res.status(/changed by someone else|already used for a different request/.test(err?.message || '') ? 409 : /not installed|Could not save|Could not read/.test(err?.message || '') ? 503 : 400).json({ error: err.message });
  const OPEN = ['Scheduled', 'Due', 'Overdue'];

  const NF = 'NOT_FOUND';
  const runRoute = async (
    req: express.Request,
    res: express.Response,
    spec: { kind: string; quotationIds?: string[]; notFound?: string; status?: number },
    mutate: () => any,
    shape: (r: any) => any = (r) => r
  ) => {
    try {
      const op = await db.runOp({ kind: spec.kind, opId: opIdOf(req), intent: intentOf(req), quotationIds: spec.quotationIds }, () => {
        const r = mutate();
        if (r === null || r === undefined || r === false) throw new Error(NF);
        return r;
      });
      if (op.replayed) res.setHeader('X-Op-Replayed', '1');
      res.status(spec.status || 200).json(shape(op.result));
    } catch (err: any) {
      if (err?.message === NF) return res.status(404).json({ error: spec.notFound || 'Not found' });
      saveFailed(res, err);
    }
  };

  // Create API router that works regardless of whether requests have /api prefix or not
  const apiRouter = express.Router();

  // Health & System Status
  // Public health: role name and a ready flag only (no raw errors, no values). The DB probe is cached for 60s.
  let healthCache: { at: number; atomic: { keyRole: string; ready: boolean } } | null = null;
  apiRouter.get('/health', async (req, res) => {
    if (!healthCache || Date.now() - healthCache.at > 60000) {
      const a = await db.atomicSaveStatus().catch(() => ({ keyRole: db.keyRole, crmOpsReadable: false }));
      healthCache = { at: Date.now(), atomic: { keyRole: a.keyRole, ready: !!a.crmOpsReadable } };
    }
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({
      status: 'ok',
      supabase: db.getSupabaseStatus(),
      atomicSave: healthCache.atomic,
      timestamp: new Date().toISOString(),
    });
  });

  // Dashboard Statistics (PRD Section 48 & 49)
  apiRouter.get('/dashboard', (req, res) => {
    try {
      let quotations = db.getQuotations(DEFAULT_WORKSPACE_ID).filter(
        (q) => !isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw)
      );
      let followups = db.getFollowUps(DEFAULT_WORKSPACE_ID);

      const sender = (req.query.sender as string) || (req.query.user as string);
      if (sender && sender !== 'All') {
        quotations = quotations.filter(
          (q) => q.sender_name && q.sender_name.toLowerCase().includes(sender.toLowerCase())
        );
      }

      followups = followups.filter((f) => {
        const q = quotations.find((quote) => quote.id === f.quotation_id);
        return Boolean(q);
      });

      const activeStatuses: AppStatus[] = [
        'New',
        'Active',
        'In Discussion',
        'Waiting for Client',
        'On Hold',
      ];

      const totalQuotations = quotations.length;
      const activeQuotations = quotations.filter((q) => activeStatuses.includes(q.app_status));
      const wonQuotations = quotations.filter((q) => q.app_status === 'Won');
      const lostQuotations = quotations.filter((q) => q.app_status === 'Lost' || q.app_status === 'Cancelled');

      // Deduplicate active pipeline value by unique client (use latest active quotation per client so revisions don't inflate pipeline)
      const latestActiveByClient = new Map<string, Quotation>();
      for (const q of activeQuotations) {
        const key = q.client_id || normalizeClientBaseName(q.client_name) || q.id;
        const existing = latestActiveByClient.get(key);
        if (!existing || (q.quotation_date || '') > (existing.quotation_date || '')) {
          latestActiveByClient.set(key, q);
        }
      }
      const uniqueActiveQuotes = Array.from(latestActiveByClient.values());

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

      // Deduplicate active follow-ups per quotation so header/KPI counts always match
      const todayStr = new Date().toISOString().split('T')[0];
      const activeFupByQuote = new Map<string, FollowUp>();
      for (const f of followups) {
        if (!['Scheduled', 'Due', 'Overdue'].includes(f.status)) continue;
        const existing = activeFupByQuote.get(f.quotation_id);
        if (!existing) {
          activeFupByQuote.set(f.quotation_id, f);
        } else {
          const fFut = f.scheduled_date > todayStr ? 1 : 0;
          const eFut = existing.scheduled_date > todayStr ? 1 : 0;
          if (fFut > eFut || (fFut === eFut && (f.updated_at || '') > (existing.updated_at || ''))) {
            activeFupByQuote.set(f.quotation_id, f);
          }
        }
      }
      const dedupActiveFollowups = Array.from(activeFupByQuote.values());
      const overdueFollowups = dedupActiveFollowups.filter((f) => f.status === 'Overdue');
      const dueTodayFollowups = dedupActiveFollowups.filter((f) => f.status === 'Due');
      const upcomingFollowups = dedupActiveFollowups.filter((f) => f.status === 'Scheduled');

      const quotationsWithNoNextAction = activeQuotations.filter((q) => {
        const hasFutureFollowup = activeFupByQuote.has(q.id);
        if (hasFutureFollowup) return false;
        const hasActionTaken = followups.some(
          (f) => f.quotation_id === q.id && f.status === 'Completed'
        );
        return !hasActionTaken;
      });

      res.json({
        totalQuotations,
        activeCount: activeQuotations.length,
        uniqueActiveClients: uniqueActiveQuotes.length,
        wonCount: wonQuotations.length,
        lostCount: lostQuotations.length,
        dueTodayCount: dueTodayFollowups.length,
        overdueCount: overdueFollowups.length,
        noNextActionCount: quotationsWithNoNextAction.length,
        upcomingCount: upcomingFollowups.length,
        activeQuotedValue,
        wonQuotedValue,
        formattedActiveValue: formatIndianCurrency(activeQuotedValue),
        formattedWonValue: formatIndianCurrency(wonQuotedValue),
        temperatureBreakdown: {
          hot: { count: uniqueActiveQuotes.filter((q) => q.temperature === 'hot').length, value: hotValue },
          warm: { count: uniqueActiveQuotes.filter((q) => q.temperature === 'warm').length, value: warmValue },
          cold: { count: uniqueActiveQuotes.filter((q) => q.temperature === 'cold').length, value: coldValue },
        },
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Quotations List & Filtering (PRD Section 50, 51, 52)
  apiRouter.get('/quotations', (req, res) => {
    try {
      let list = db.getQuotations(DEFAULT_WORKSPACE_ID);
      const {
        search,
        status,
        temperature,
        priority,
        followup,
        pool_type,
        sender,
        age,
        sort,
      } = req.query as Record<string, string>;

      if (search) {
        const q = search.trim().toLowerCase();
        list = list.filter(
          (item) =>
            item.client_name.toLowerCase().includes(q) ||
            item.contact_number.toLowerCase().includes(q) ||
            (item.contact_number_raw && item.contact_number_raw.includes(q)) ||
            (item.pool_dimensions && item.pool_dimensions.toLowerCase().includes(q)) ||
            (item.pool_type && item.pool_type.toLowerCase().includes(q)) ||
            (item.sender_name && item.sender_name.toLowerCase().includes(q))
        );
      }

      if (status && status !== 'All') {
        list = list.filter((item) => item.app_status.toLowerCase() === status.toLowerCase());
      }

      if (temperature && temperature !== 'All') {
        list = list.filter((item) => item.temperature.toLowerCase() === temperature.toLowerCase());
      }

      if (priority && priority !== 'All') {
        list = list.filter((item) => item.priority.toLowerCase() === priority.toLowerCase());
      }

      if (pool_type && pool_type !== 'All') {
        list = list.filter(
          (item) => item.pool_type && item.pool_type.toLowerCase() === pool_type.toLowerCase()
        );
      }

      if (sender && sender !== 'All') {
        list = list.filter(
          (item) => item.sender_name && item.sender_name.toLowerCase() === sender.toLowerCase()
        );
      }

      if (followup) {
        if (followup === 'Overdue') {
          list = list.filter((item) => item.next_followup?.status === 'Overdue');
        } else if (followup === 'Due Today') {
          list = list.filter((item) => item.next_followup?.status === 'Due');
        } else if (followup === 'Upcoming') {
          list = list.filter((item) => item.next_followup?.status === 'Scheduled');
        } else if (followup === 'No Next Action') {
          list = list.filter((item) => !item.next_followup);
        }
      }

      if (age) {
        if (age === '0-7') {
          list = list.filter((item) => (item.age_days || 0) <= 7);
        } else if (age === '8-14') {
          list = list.filter((item) => (item.age_days || 0) >= 8 && (item.age_days || 0) <= 14);
        } else if (age === '15-30') {
          list = list.filter((item) => (item.age_days || 0) >= 15 && (item.age_days || 0) <= 30);
        } else if (age === '30+') {
          list = list.filter((item) => (item.age_days || 0) > 30);
        }
      }

      if (sort) {
        if (sort === 'newest') {
          list.sort((a, b) => b.quotation_date.localeCompare(a.quotation_date));
        } else if (sort === 'oldest') {
          list.sort((a, b) => a.quotation_date.localeCompare(b.quotation_date));
        } else if (sort === 'highest_value') {
          list.sort((a, b) => (b.quotation_price || 0) - (a.quotation_price || 0));
        } else if (sort === 'lowest_value') {
          list.sort((a, b) => (a.quotation_price || 0) - (b.quotation_price || 0));
        } else if (sort === 'client_name') {
          list.sort((a, b) => a.client_name.localeCompare(b.client_name));
        } else if (sort === 'next_followup') {
          list.sort((a, b) => {
            const dateA = a.next_followup ? a.next_followup.scheduled_date : '9999-99-99';
            const dateB = b.next_followup ? b.next_followup.scheduled_date : '9999-99-99';
            return dateA.localeCompare(dateB);
          });
        }
      } else {
        list.sort((a, b) => b.quotation_date.localeCompare(a.quotation_date));
      }

      const allQuotes = db.getQuotations(DEFAULT_WORKSPACE_ID);
      const uniquePoolTypes = Array.from(
        new Set(allQuotes.map((q) => q.pool_type).filter(Boolean))
      ).sort();
      const uniqueSenders = Array.from(
        new Set(allQuotes.map((q) => q.sender_name).filter(Boolean))
      ).sort();

      res.json({
        quotations: list,
        total: list.length,
        filterOptions: {
          poolTypes: uniquePoolTypes,
          senders: uniqueSenders,
        },
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Quotation Details
  apiRouter.get('/quotations/:id', (req, res) => {
    try {
      const quote = db.getQuotationById(req.params.id, DEFAULT_WORKSPACE_ID);
      if (!quote) {
        return res.status(404).json({ error: 'Quotation not found' });
      }
      const client = quote.client_id ? db.getClientById(quote.client_id, DEFAULT_WORKSPACE_ID) : null;
      const followups = db.getFollowUpsByQuotationId(quote.id, DEFAULT_WORKSPACE_ID);
      const activities = db.getActivitiesByQuotationId(quote.id, DEFAULT_WORKSPACE_ID);

      res.json({
        quotation: quote,
        client,
        followups,
        activities,
        ...quote,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Update Quotation Status / Temperature / Priority / Notes (PRD Section 38, 54, 55, 56)
  apiRouter.patch('/quotations/:id', (req, res) => {
    const { app_status, temperature, priority, internal_notes, location } = req.body;
    const updates: Partial<Quotation> = {};
    if (app_status) updates.app_status = app_status as AppStatus;
    if (temperature) updates.temperature = temperature as Temperature;
    if (priority) updates.priority = priority as Priority;
    if (internal_notes !== undefined) updates.internal_notes = internal_notes;
    if (location !== undefined) updates.location = location;
    return runRoute(req, res, { kind: 'quotation.update', quotationIds: [req.params.id], notFound: 'Quotation not found' }, () =>
      db.updateQuotation(req.params.id, updates, DEFAULT_WORKSPACE_ID)
    );
  });

  // Mark Quotation Won / Lost Shortcut
  apiRouter.post('/quotations/:id/status', (req, res) => {
    const { status, reason } = req.body;
    if (!['Won', 'Lost', 'Cancelled', 'Active', 'In Discussion', 'Waiting for Client', 'On Hold'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    return runRoute(req, res, { kind: 'quotation.status', quotationIds: [req.params.id], notFound: 'Quotation not found' }, () => {
      const quote = db.getQuotationById(req.params.id, DEFAULT_WORKSPACE_ID);
      if (!quote) return null;
      const updates: Partial<Quotation> = { app_status: status as AppStatus };
      if (reason) {
        updates.internal_notes = quote.internal_notes
          ? `${quote.internal_notes}\n[Status update note]: ${reason}`
          : `[Status update note]: ${reason}`;
      }
      return db.updateQuotation(req.params.id, updates, DEFAULT_WORKSPACE_ID);
    });
  });

  // Record Direct Action on Quotation (uses db.logQuotationAction and awaits Supabase sync)
  apiRouter.post('/quotations/:id/action', (req, res) => {
    const { type, outcome, notes, app_status, temperature } = req.body;
    return runRoute(
      req,
      res,
      { kind: 'quotation.action', quotationIds: [req.params.id], notFound: 'Quotation not found' },
      () => {
        const r = db.logQuotationAction(
          req.params.id,
          { type: type || 'Call', outcome: outcome || 'Spoke to client', notes, app_status, temperature },
          DEFAULT_WORKSPACE_ID
        );
        return { followup: r.followup, quotation: r.quotation };
      }
    );
  });

  // Attach a generated quote PDF reference to a quotation as one note_added activity.
  // Stores only an opaque Drive file id plus a few validated fields. Never touches the quotation row, price,
  // follow-ups, clients, calendar or sync state (runOp diffs and inserts only the new activity row).
  // Fail-closed: disabled (503) unless QUOTE_PDF_WRITE_KEY is set; the caller must send the same value in
  // the x-quote-pdf-key header. Idempotent: an existing quote_pdf activity with the same drive_file_id on the
  // same quotation is returned as-is (200, existing: true) and nothing is written. At most 5 per quotation.
  apiRouter.post('/quotations/:id/quote-pdf', (req, res) => {
    const configured = process.env.QUOTE_PDF_WRITE_KEY || '';
    if (configured.length < 24) return res.status(503).json({ error: 'Quote PDF attachment is not enabled' });
    const supplied = String(req.header('x-quote-pdf-key') || '');
    const a = Buffer.from(supplied);
    const b = Buffer.from(configured);
    if (a.length !== b.length || !nodeCrypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Not allowed' });

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
    const allowed = ['drive_file_id', 'ast_ref', 'generated_at', 'calc_price', 'crm_price_at_generation', 'calc_model'];
    if (Object.keys(body).some((k) => !allowed.includes(k))) return res.status(400).json({ error: 'Unknown field' });
    const { drive_file_id, ast_ref, generated_at, calc_price, crm_price_at_generation, calc_model } = body;
    const int = (v: any) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1_000_000_000;
    if (typeof drive_file_id !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(drive_file_id)) return res.status(400).json({ error: 'Invalid drive_file_id' });
    if (typeof ast_ref !== 'string' || !/^AST-\d{4}-\d{4}-[BSM]$/.test(ast_ref)) return res.status(400).json({ error: 'Invalid ast_ref' });
    const validDay = (v: any) => {
      const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})(T00:00:00(\.0+)?Z)?$/.exec(v) : null;
      if (!m) return false;
      const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
      return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
    };
    if (!validDay(generated_at)) return res.status(400).json({ error: 'Invalid generated_at' });
    if (!int(calc_price) || !int(crm_price_at_generation)) return res.status(400).json({ error: 'Invalid price' });
    if (!['aston', 'steela', 'move'].includes(calc_model)) return res.status(400).json({ error: 'Invalid calc_model' });

    return runRoute(req, res, { kind: 'quotation.quote_pdf', quotationIds: [req.params.id], notFound: 'Quotation not found' }, () => {
      if (!db.getQuotationById(req.params.id, DEFAULT_WORKSPACE_ID)) return null;
      const prior = db
        .getActivitiesByQuotationId(req.params.id, DEFAULT_WORKSPACE_ID)
        .filter((x) => x.metadata && x.metadata.kind === 'quote_pdf');
      const same = prior.find((x) => x.metadata!.drive_file_id === drive_file_id);
      if (same) return { activity: same, existing: true };
      if (prior.length >= 5) throw new Error('Too many quote PDFs on this quotation');
      const act = db.addActivity({
        workspace_id: DEFAULT_WORKSPACE_ID,
        quotation_id: req.params.id,
        activity_type: 'note_added',
        description: `Calculator quote PDF attached (${ast_ref}), newly generated ${generated_at.slice(0, 10)}`,
        metadata: { kind: 'quote_pdf', drive_file_id, ast_ref, generated_at, calc_price, crm_price_at_generation, calc_model },
      } as any);
      return { activity: act, existing: false };
    });
  });

  // Archive Quotation (Soft Delete / Dismiss)
  apiRouter.post('/quotations/:id/archive', (req, res) => {
    return runRoute(req, res, { kind: 'quotation.archive', quotationIds: [req.params.id], notFound: 'Quotation not found' },
      () => db.archiveQuotation(req.params.id, DEFAULT_WORKSPACE_ID), (q) => ({ success: true, quotation: q }));
  });

  // Delete Quotation Permanently
  apiRouter.delete('/quotations/:id', (req, res) => {
    return runRoute(req, res, { kind: 'quotation.delete', quotationIds: [req.params.id], notFound: 'Quotation not found' },
      () => db.deleteQuotation(req.params.id, DEFAULT_WORKSPACE_ID), () => ({ success: true }));
  });

  // Create Manual / Direct Quotation
  apiRouter.post('/quotations', (req, res) => {
    const { client_name, contact_number, quotation_price } = req.body;
    if (!client_name || !contact_number || quotation_price === undefined) {
      return res.status(400).json({ error: 'client_name, contact_number, and quotation_price are required' });
    }
    return runRoute(req, res, { kind: 'quotation.create', status: 201 }, () => db.createDirectQuotation(req.body, DEFAULT_WORKSPACE_ID));
  });

  // Follow-ups List & Filters (PRD Section 60, 61, 62)
  apiRouter.get('/followups', (req, res) => {
    try {
      let followups = db.getFollowUps(DEFAULT_WORKSPACE_ID);
      const { tab, quotation_id, date, status } = req.query as Record<string, string>;

      if (quotation_id) {
        followups = followups.filter((f) => f.quotation_id === quotation_id);
      }

      if (date) {
        followups = followups.filter((f) => f.scheduled_date === date);
      }

      if (status && status !== 'All') {
        followups = followups.filter((f) => f.status.toLowerCase() === status.toLowerCase());
      }

      if (tab) {
        if (tab === 'today') {
          followups = followups.filter((f) => f.status === 'Due');
        } else if (tab === 'overdue') {
          followups = followups.filter((f) => f.status === 'Overdue');
        } else if (tab === 'upcoming') {
          followups = followups.filter((f) => f.status === 'Scheduled');
        } else if (tab === 'completed') {
          followups = followups.filter((f) => f.status === 'Completed');
        }
      }

      const sender = (req.query.sender as string) || (req.query.user as string);
      if (sender && sender !== 'All') {
        const quotes = db.getQuotations(DEFAULT_WORKSPACE_ID);
        followups = followups.filter((f) => {
          const q = quotes.find((quote) => quote.id === f.quotation_id);
          return q && q.sender_name && q.sender_name.toLowerCase().includes(sender.toLowerCase());
        });
      }

      followups.sort((a, b) => {
        if (a.status === 'Overdue' && b.status !== 'Overdue') return -1;
        if (b.status === 'Overdue' && a.status !== 'Overdue') return 1;
        if (a.status === 'Due' && b.status !== 'Due') return -1;
        if (b.status === 'Due' && a.status !== 'Due') return 1;
        return a.scheduled_date.localeCompare(b.scheduled_date);
      });

      res.json(followups);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Create Follow-up (Manual Schedule)
  apiRouter.post('/followups', async (req, res) => {
    try {
      const { quotation_id, scheduled_date, scheduled_time, type, notes } = req.body;
      if (!quotation_id || !scheduled_date) {
        return res.status(400).json({ error: 'quotation_id and scheduled_date are required' });
      }
      const data = { quotation_id, scheduled_date, scheduled_time: scheduled_time || '10:30', type: type || 'Call', notes };
      const op = await db.runOp(
        {
          kind: 'followup.create',
          opId: opIdOf(req), intent: intentOf(req),
          quotationIds: [quotation_id],
          guards: [{ guard: 'no_open_like', quotation_id, scheduled_date, scheduled_time: data.scheduled_time, type: data.type }],
        },
        () => db.createFollowUp(data, DEFAULT_WORKSPACE_ID)
      );
      if (op.conflict) {
        const existing = db
          .getAllFollowUpsRaw(DEFAULT_WORKSPACE_ID)
          .find((f) => f.quotation_id === quotation_id && f.scheduled_date === scheduled_date && (f.scheduled_time || '10:30') === data.scheduled_time && (f.type || 'Call') === data.type && OPEN.includes(f.status));
        return res.status(200).json(existing || { error: 'An identical open follow-up already exists' });
      }
      if (op.replayed) res.setHeader('X-Op-Replayed', '1');
      res.status(op.replayed ? 200 : 201).json(op.result);
    } catch (err: any) {
      saveFailed(res, err);
    }
  });

  // Complete Follow-up (PRD Section 42 & 43) — awaits Supabase persistence for reliability
  const handleFollowupComplete = async (req: express.Request, res: express.Response) => {
    try {
      const { outcome, notes, next_followup_date, next_followup_time, next_followup_type, temperature, app_status } = req.body;
      if (!outcome) {
        return res.status(400).json({ error: 'Outcome is required to log follow-up completion' });
      }
      let nextAction: any = undefined;
      if (req.body.nextAction) {
        nextAction = req.body.nextAction;
      } else if (next_followup_date) {
        nextAction = { type: 'custom', customDate: next_followup_date, customTime: next_followup_time || '10:30', followupType: next_followup_type || 'Call' };
      }
      const id = req.params.id;
      const op = await db.runOp(
        {
          kind: 'followup.complete',
          opId: opIdOf(req), intent: intentOf(req),
          followupIds: [id],
          guards: [{ guard: 'followup_status_in', id, status_in: OPEN }],
        },
        () => {
          const result = db.completeFollowUp(id, { outcome, notes, nextAction }, DEFAULT_WORKSPACE_ID);
          const finalTemp = outcome === 'Not interested' ? 'cold' : temperature;
          const finalStatus = outcome === 'Not interested' ? 'Lost' : app_status;
          const quoteId = result?.completed?.quotation_id;
          if (quoteId && (finalTemp || finalStatus)) {
            db.updateQuotation(quoteId, { temperature: finalTemp, app_status: finalStatus }, DEFAULT_WORKSPACE_ID);
          }
          return result;
        }
      );
      if (op.conflict) {
        // Already completed (or no longer open) by an earlier request: report what is stored.
        const done = db.getAllFollowUpsRaw(DEFAULT_WORKSPACE_ID).find((f) => f.id === id);
        if (!done) return res.status(404).json({ error: 'Follow-up not found' });
        return res.json({ success: true, alreadyCompleted: true, completed: done, followup: done, nextFollowup: null });
      }
      const r: any = op.result;
      if (op.replayed) res.setHeader('X-Op-Replayed', '1');
      res.json({ success: true, replayed: op.replayed, completed: r.completed, followup: r.completed, nextFollowup: r.nextFollowup });
    } catch (err: any) {
      saveFailed(res, err);
    }
  };

  apiRouter.post('/followups/:id/complete', handleFollowupComplete);
  apiRouter.post('/followups/:id/done', handleFollowupComplete);

  // Reschedule Follow-up (PRD Section 40)
  apiRouter.post('/followups/:id/reschedule', async (req, res) => {
    try {
      const { scheduled_date, scheduled_time, reason, newDate, newTime, notes } = req.body;
      const targetDate = scheduled_date || newDate;
      const targetTime = scheduled_time || newTime || '10:30';
      const targetReason = reason || notes;

      if (!targetDate) {
        return res.status(400).json({ error: 'scheduled_date or newDate is required' });
      }

      const id = req.params.id;
      const op = await db.runOp(
        { kind: 'followup.reschedule', opId: opIdOf(req), intent: intentOf(req), followupIds: [id], guards: [{ guard: 'followup_status_in', id, status_in: OPEN }] },
        () => db.rescheduleFollowUp(id, targetDate, targetTime, targetReason, DEFAULT_WORKSPACE_ID)
      );
      if (op.conflict) {
        const cur = db.getAllFollowUpsRaw(DEFAULT_WORKSPACE_ID).find((f) => f.id === id);
        return res.status(409).json({ error: 'Follow-up is no longer open (already completed or changed)', followup: cur || null });
      }
      res.json(op.result);
    } catch (err: any) {
      saveFailed(res, err);
    }
  });

  // Cancel Follow-up
  apiRouter.post('/followups/:id/cancel', async (req, res) => {
    try {
      const id = req.params.id;
      const op = await db.runOp(
        { kind: 'followup.cancel', opId: opIdOf(req), intent: intentOf(req), followupIds: [id], guards: [{ guard: 'followup_status_in', id, status_in: OPEN }] },
        () => db.cancelFollowUp(id, DEFAULT_WORKSPACE_ID)
      );
      if (op.conflict) {
        const cur = db.getAllFollowUpsRaw(DEFAULT_WORKSPACE_ID).find((f) => f.id === id);
        return res.status(409).json({ error: 'Follow-up is no longer open', followup: cur || null });
      }
      res.json(op.result);
    } catch (err: any) {
      saveFailed(res, err);
    }
  });

  // Bulk Assign Follow-ups
  apiRouter.post('/followups/bulk-assign', async (req, res) => {
    try {
      const { followupIds, senderName } = req.body;
      if (!Array.isArray(followupIds) || !senderName) {
        return res.status(400).json({ error: 'followupIds array and senderName are required' });
      }
      const op = await db.runOp({ kind: 'followup.bulk-assign', opId: opIdOf(req), intent: intentOf(req), followupIds }, () =>
        db.bulkAssignFollowUps(followupIds, senderName, DEFAULT_WORKSPACE_ID)
      );
      res.json(op.result);
    } catch (err: any) {
      saveFailed(res, err);
    }
  });

  // Bulk Reschedule Follow-ups
  apiRouter.post('/followups/bulk-reschedule', async (req, res) => {
    try {
      const { followupIds, scheduledDate, notes } = req.body;
      if (!Array.isArray(followupIds) || !scheduledDate) {
        return res.status(400).json({ error: 'followupIds array and scheduledDate are required' });
      }
      const op = await db.runOp(
        { kind: 'followup.bulk-reschedule', opId: opIdOf(req), intent: intentOf(req), followupIds, guards: followupIds.map((id: string) => ({ guard: 'followup_status_in', id, status_in: OPEN })) },
        () => db.bulkRescheduleFollowUps(followupIds, scheduledDate, notes, DEFAULT_WORKSPACE_ID)
      );
      if (op.conflict) return res.status(409).json({ error: 'One or more follow-ups changed since you opened them. Reload and retry.' });
      res.json(op.result);
    } catch (err: any) {
      saveFailed(res, err);
    }
  });

  // Calendar Event Integration Endpoints
  apiRouter.get('/calendar/events', (req, res) => {
    try {
      const events = db.getCalendarEvents(DEFAULT_WORKSPACE_ID);
      res.json(events);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  apiRouter.post('/calendar/sync', (req, res) => {
    try {
      const {
        followup_id,
        provider,
        external_event_id,
        calendar_id,
        status,
        start_at,
        end_at,
        html_link,
      } = req.body;

      if (!followup_id || !start_at || !end_at) {
        return res.status(400).json({ error: 'followup_id, start_at, and end_at are required' });
      }

      return runRoute(req, res, { kind: 'calendar.sync', quotationIds: db.getAllFollowUpsRaw(DEFAULT_WORKSPACE_ID).filter((f) => f.id === followup_id).map((f) => f.quotation_id) }, () =>
        db.upsertCalendarEvent(
          {
            followup_id,
            provider: provider || 'google',
            external_event_id,
            calendar_id: calendar_id || 'primary',
            status: status || 'active',
            start_at,
            end_at,
            html_link,
          },
          DEFAULT_WORKSPACE_ID
        )
      );
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  apiRouter.delete('/calendar/events/:followup_id', (req, res) => {
    return runRoute(req, res, { kind: 'calendar.delete' }, () => ({ success: db.deleteCalendarEvent(req.params.followup_id, DEFAULT_WORKSPACE_ID) }));
  });

  // Clients List (PRD Section 19, 20, 53)
  apiRouter.get('/clients', (req, res) => {
    try {
      const clients = db.getClients(DEFAULT_WORKSPACE_ID);
      res.json(clients);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Client Details
  apiRouter.get('/clients/:id', (req, res) => {
    try {
      const client = db.getClientById(req.params.id, DEFAULT_WORKSPACE_ID);
      if (!client) {
        return res.status(404).json({ error: 'Client not found' });
      }
      const quotations = db.getQuotations(DEFAULT_WORKSPACE_ID).filter((q) => q.client_id === client.id);
      res.json({ client, quotations });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Update Client Notes
  apiRouter.patch('/clients/:id/notes', (req, res) => {
    const { notes } = req.body;
    return runRoute(req, res, { kind: 'client.notes', notFound: 'Client not found' }, () => db.updateClient(req.params.id, { notes }, DEFAULT_WORKSPACE_ID));
  });

  // Update Client Location
  apiRouter.patch('/clients/:id/location', (req, res) => {
    const { location } = req.body;
    return runRoute(req, res, { kind: 'client.location', notFound: 'Client not found' }, () =>
      db.updateClient(req.params.id, { location: location || null }, DEFAULT_WORKSPACE_ID));
  });

  // Timeline / Activity Log (PRD Section 58 & 59)
  apiRouter.get('/activities', (req, res) => {
    try {
      const { quotation_id, limit } = req.query as Record<string, string>;
      const activities = db.getActivities(
        DEFAULT_WORKSPACE_ID,
        quotation_id,
        limit ? parseInt(limit, 10) : 50
      );
      res.json(activities);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Sync Status & Trigger (PRD Section 63 & 64)
  apiRouter.get('/sync/status', async (req, res) => {
    try {
      const status = await db.getSyncStatus(DEFAULT_WORKSPACE_ID);
      res.json(status);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  apiRouter.get('/sync/history', async (req, res) => {
    try {
      const history = await db.getSyncHistory(DEFAULT_WORKSPACE_ID);
      res.json(history);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  apiRouter.post('/sync/run', async (req, res) => {
    try {
      const { sheet_id, sheet_gid } = req.body || {};
      const result = await SyncService.runSync({
        workspaceId: DEFAULT_WORKSPACE_ID,
        sheetId: sheet_id,
        sheetGid: sheet_gid,
      });
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Settings
  apiRouter.get('/settings', (req, res) => {
    try {
      const settings = db.getSettings(DEFAULT_WORKSPACE_ID);
      res.json({
        settings,
        supabase: db.getSupabaseStatus(),
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  const handleUpdateSettings = (req: express.Request, res: express.Response) => {
    try {
      const { sheet_id, sheet_gid, auto_sync_interval, followup_days, default_time, supabase_url, supabase_key } = req.body;
      if (supabase_url && supabase_key) {
        db.initSupabase(supabase_url, supabase_key);
      }
      const updated = db.updateSettings(
        DEFAULT_WORKSPACE_ID,
        {
          ...(sheet_id !== undefined ? { sheet_id } : {}),
          ...(sheet_gid !== undefined ? { sheet_gid } : {}),
          ...(auto_sync_interval !== undefined ? { auto_sync_interval } : {}),
          ...(followup_days !== undefined ? { followup_days } : {}),
          ...(default_time !== undefined ? { default_time } : {}),
        }
      );
      res.json({ settings: updated, supabase: db.getSupabaseStatus() });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  };

  apiRouter.patch('/settings', handleUpdateSettings);
  apiRouter.put('/settings', handleUpdateSettings);

  // Supabase Manual Sync & Reconnect Endpoints
  apiRouter.post('/supabase/connect', (req, res) => {
    try {
      const { url, key } = req.body;
      if (!url || !key) {
        return res.status(400).json({ error: 'Supabase URL and Key are required' });
      }
      db.initSupabase(url, key);
      res.json({
        success: true,
        status: db.getSupabaseStatus(),
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  apiRouter.post('/supabase/sync-all', async (req, res) => {
    try {
      // Disabled on purpose: Supabase is the source of truth; a whole-store push from one instance could overwrite newer data.
      res.status(410).json({ success: false, error: 'Bulk push is disabled. All saves go through atomic operations; use /supabase/pull to refresh.' });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  apiRouter.post('/supabase/push', async (req, res) => {
    try {
      // Disabled on purpose: Supabase is the source of truth; a whole-store push from one instance could overwrite newer data.
      res.status(410).json({ success: false, error: 'Bulk push is disabled. All saves go through atomic operations; use /supabase/pull to refresh.' });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  apiRouter.post('/supabase/hydrate', async (req, res) => {
    try {
      const success = await db.hydrateFromSupabase(DEFAULT_WORKSPACE_ID);
      res.json({
        success,
        quotationsCount: db.getQuotations(DEFAULT_WORKSPACE_ID).length,
        clientsCount: db.getClients(DEFAULT_WORKSPACE_ID).length,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  apiRouter.post('/supabase/pull', async (req, res) => {
    try {
      const success = await db.hydrateFromSupabase(DEFAULT_WORKSPACE_ID);
      res.json({
        success,
        quotationsCount: db.getQuotations(DEFAULT_WORKSPACE_ID).length,
        clientsCount: db.getClients(DEFAULT_WORKSPACE_ID).length,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Mount API router on BOTH /api and root / so any Vercel rewrite or direct path matches cleanly
  app.use('/api', apiRouter);
  app.use('/', apiRouter);

  // Catch-all for unhandled /api/* routes so they ALWAYS return JSON 404 and NEVER fall through to HTML
  app.all('/api/*', (req, res) => {
    res.status(404).json({ error: `API route not found: ${req.method} ${req.originalUrl || req.path}` });
  });

  return app;
}

