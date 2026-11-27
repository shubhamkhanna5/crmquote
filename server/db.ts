import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import {
  Quotation,
  Client,
  FollowUp,
  Activity,
  SyncRun,
  WorkspaceSettings,
  AppStatus,
  Temperature,
  Priority,
  FollowUpOutcome,
  FollowUpType,
  CalendarEvent,
  CalendarProvider,
} from './types';
import {
  calculateQuotationAgeDays,
  isTrialRecord,
  isValidPhone,
  normalizePhone,
  normalizePrice,
  normalizeClientBaseName,
  phonesMatchOrPrefix,
} from './normalizer';

// In serverless environments (like Vercel or AWS Lambda), current working directory is read-only.
// We fallback to /tmp if process.env.VERCEL or process.env.AWS_LAMBDA_FUNCTION_NAME is defined.
const DATA_DIR = process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME
  ? path.join('/tmp', '.data')
  : path.join(process.cwd(), '.data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

/** Deterministic UUID from parts, so a retry/other instance derives the same primary key (atomic idempotency). */
export function detId(...parts: string[]): string {
  const h = crypto.createHash('sha1').update(parts.join('|')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export const DEFAULT_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001';

interface DBStore {
  workspaces: Array<{ id: string; name: string; created_at: string; updated_at: string }>;
  clients: Client[];
  quotations: Quotation[];
  followups: FollowUp[];
  activities: Activity[];
  sync_runs: SyncRun[];
  settings: WorkspaceSettings[];
  calendar_events: CalendarEvent[];
}

export class Database {
  private store: DBStore;
  private supabase: SupabaseClient | null = null;
  public isSupabaseConnected = false;

  private dataDir = DATA_DIR;
  private dbFile = DB_FILE;
  private suppressRemote = false;

  constructor(opts?: { dataDir?: string; supabase?: any }) {
    if (opts?.dataDir) {
      this.dataDir = opts.dataDir;
      this.dbFile = path.join(opts.dataDir, 'db.json');
    }
    this.store = this.loadStore();
    if (opts?.supabase) {
      this.supabase = opts.supabase;
      this.isSupabaseConnected = true;
    } else {
      this.initSupabase();
    }
    this.sanitizeAndDeduplicateStore(DEFAULT_WORKSPACE_ID);
  }

  private loadStore(): DBStore {
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
      if (fs.existsSync(this.dbFile)) {
        const data = fs.readFileSync(this.dbFile, 'utf-8');
        const store: DBStore = JSON.parse(data);
        // Automatically purge any trial records ("Valued Client" or "9650081896")
        const trialQuoteIds = new Set(
          (store.quotations || [])
            .filter((q) => isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw))
            .map((q) => q.id)
        );
        const trialClientIds = new Set(
          (store.clients || [])
            .filter((c) => isTrialRecord(c.name, c.phone, c.contact_number_raw))
            .map((c) => c.id)
        );
        let storeNeedsSave = false;
        if (trialQuoteIds.size > 0 || trialClientIds.size > 0) {
          store.quotations = (store.quotations || []).filter((q) => !trialQuoteIds.has(q.id));
          store.followups = (store.followups || []).filter((f) => !trialQuoteIds.has(f.quotation_id));
          store.activities = (store.activities || []).filter((a) => !a.quotation_id || !trialQuoteIds.has(a.quotation_id));
          store.clients = (store.clients || []).filter((c) => !trialClientIds.has(c.id));
          storeNeedsSave = true;
        }

        // Map sheet's WON and LOST status to CRM app_status
        for (const q of store.quotations || []) {
          const s = (q.source_status || '').toUpperCase();
          if (s === 'WON' && q.app_status !== 'Won') {
            q.app_status = 'Won';
            storeNeedsSave = true;
          } else if (s === 'LOST' && q.app_status !== 'Lost') {
            q.app_status = 'Lost';
            storeNeedsSave = true;
          } else if ((s === 'CANCELLED' || s === 'CANCEL') && q.app_status !== 'Cancelled') {
            q.app_status = 'Cancelled';
            storeNeedsSave = true;
          }
        }

        // Deduplicate existing quotations on Client Name + Phone
        if (store.quotations && store.quotations.length > 0) {
          const kept: Quotation[] = [];
          const droppedIds = new Set<string>();

          for (const q of store.quotations) {
            const base = normalizeClientBaseName(q.client_name);
            const dupIdx = kept.findIndex((k) => {
              if (k.id === q.id) return false;
              if (normalizeClientBaseName(k.client_name) !== base) return false;
              if (phonesMatchOrPrefix(q.contact_number_raw || q.contact_number, k.contact_number_raw || k.contact_number)) return true;
              if (q.quotation_date && k.quotation_date === q.quotation_date && q.quotation_price > 0 && k.quotation_price === q.quotation_price) return true;
              return false;
            });

            if (dupIdx !== -1) {
              const existing = kept[dupIdx];
              const p1Len = (q.contact_number_raw || q.contact_number || '').replace(/\D/g, '').length;
              const p2Len = (existing.contact_number_raw || existing.contact_number || '').replace(/\D/g, '').length;
              if (p1Len > p2Len) {
                droppedIds.add(existing.id);
                kept[dupIdx] = q;
              } else {
                droppedIds.add(q.id);
              }
            } else {
              kept.push(q);
            }
          }

          if (droppedIds.size > 0) {
            store.quotations = kept;
            store.followups = (store.followups || []).filter((f) => !droppedIds.has(f.quotation_id));
            store.activities = (store.activities || []).filter((a) => !a.quotation_id || !droppedIds.has(a.quotation_id));
            storeNeedsSave = true;
          }
        }

        // Clean up stale zombie followups: if a lead has a Completed follow-up, remove any stale
        // overdue follow-up created on the same or earlier date that was re-created or left behind
        if (store.followups && store.followups.length > 0) {
          const initialFollowupLen = store.followups.length;
          const completedByQuote = new Map<string, string[]>();
          for (const f of store.followups) {
            if (f.status === 'Completed') {
              const list = completedByQuote.get(f.quotation_id) || [];
              list.push(f.scheduled_date);
              completedByQuote.set(f.quotation_id, list);
            }
          }
          store.followups = store.followups.filter((f) => {
            if (['Overdue', 'Due'].includes(f.status)) {
              const completedDates = completedByQuote.get(f.quotation_id);
              if (completedDates && completedDates.some((cDate) => f.scheduled_date <= cDate)) {
                return false;
              }
            }
            return true;
          });
          if (store.followups.length !== initialFollowupLen) {
            storeNeedsSave = true;
          }

          // Sanitize automated placeholder/boilerplate notes on followups
          const PLACEHOLDER_NOTE_SET = new Set([
            'initial follow-up for imported quotation',
            'initial follow-up to discuss quote and pool specifications',
            'initial follow-up',
            'batch scheduled follow-up',
            'follow-up date from google sheet',
            'day 3 follow-up',
            'quick scheduled call',
            'quick scheduled whatsapp',
            'quick scheduled email',
            'quick scheduled visit',
            'quick scheduled follow-up',
            'routine follow-up call',
            'routine follow-up',
            'scheduled follow-up',
            'follow-up',
            'followup',
            'none',
            'n/a',
            'null',
            'undefined',
            '-',
            '--',
            'no notes',
            'action taken',
          ]);
          const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

          for (const f of store.followups) {
            if (f.notes) {
              const trimmed = f.notes.trim();
              const lower = trimmed.toLowerCase();
              if (
                PLACEHOLDER_NOTE_SET.has(lower) ||
                UUID_REGEX.test(trimmed) ||
                lower.startsWith('quick scheduled') ||
                lower.startsWith('batch scheduled') ||
                lower.startsWith('initial follow-up for') ||
                lower.startsWith('initial follow up for')
              ) {
                f.notes = null;
                storeNeedsSave = true;
              }
            }
          }
        }

        if (storeNeedsSave) {
          this.saveStore(store);
        }
        store.calendar_events = store.calendar_events || [];
        return store;
      }
    } catch (e) {
      console.error('Error loading DB file, initializing fresh store:', e);
    }

    const initial: DBStore = {
      workspaces: [
        {
          id: DEFAULT_WORKSPACE_ID,
          name: 'Main Workspace',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
      clients: [],
      quotations: [],
      followups: [],
      activities: [],
      sync_runs: [],
      settings: [
        {
          id: crypto.randomUUID(),
          workspace_id: DEFAULT_WORKSPACE_ID,
          sheet_id: process.env.GOOGLE_SHEET_ID || '1ReM-fqeHpFqetNa4vPhfDhk4uapexmKKwwZMGPuJR84',
          sheet_gid: process.env.GOOGLE_SHEET_GID || '0',
          auto_sync_interval: '15m',
          followup_days: '3,7,14,21,30',
          default_time: '10:30',
          updated_at: new Date().toISOString(),
        },
      ],
      calendar_events: [],
    };

    this.saveStore(initial);
    return initial;
  }

  private saveStore(storeToSave?: DBStore) {
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
      fs.writeFileSync(this.dbFile, JSON.stringify(storeToSave || this.store, null, 2), 'utf-8');
    } catch (e) {
      console.error('Failed to write database file:', e);
    }
  }

  public initSupabase(url?: string, key?: string) {
    const supabaseUrl = url || process.env.SUPABASE_URL;
    const supabaseKey = key || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;

    if (supabaseUrl && supabaseKey && supabaseUrl.startsWith('http')) {
      try {
        this.supabase = createClient(supabaseUrl, supabaseKey, {
          auth: { persistSession: false },
        });
        this.isSupabaseConnected = true;
        console.log('Supabase client initialized with URL:', supabaseUrl);
      } catch (err) {
        console.warn('Failed to initialize Supabase client:', err);
        this.isSupabaseConnected = false;
        this.supabase = null;
      }
    } else {
      this.isSupabaseConnected = false;
      this.supabase = null;
    }
  }

  public getSupabaseStatus() {
    return {
      connected: this.isSupabaseConnected,
      url: process.env.SUPABASE_URL || null,
      hasKey: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY),
    };
  }

  public async ensureWorkspaceInSupabase(workspaceId: string = DEFAULT_WORKSPACE_ID) {
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.supabase.from('workspaces').upsert(
        {
          id: workspaceId,
          name: 'Main Workspace',
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'id' }
      );
    } catch (e) {
      console.warn('[Supabase ensureWorkspace warning]', e);
    }
  }

  public async syncQuotationToSupabase(q: Quotation) {
    if (this.suppressRemote) return;
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.ensureWorkspaceInSupabase(q.workspace_id);
      const clean: any = {
        id: q.id,
        workspace_id: q.workspace_id,
        source_id: q.source_id,
        client_id: q.client_id,
        quotation_date: q.quotation_date,
        client_name: q.client_name,
        quotation_price: q.quotation_price,
        sender_name: q.sender_name || null,
        pool_dimensions: q.pool_dimensions || null,
        pool_type: q.pool_type || null,
        contact_number: q.contact_number,
        contact_number_raw: q.contact_number_raw || null,
        source_status: q.source_status || 'SENT',
        temperature: q.temperature || 'warm',
        priority: q.priority || 'normal',
        app_status: q.app_status || 'New',
        source_present: q.source_present ?? true,
        source_updated_at: q.source_updated_at || q.updated_at,
        archived_at: q.archived_at || null,
        internal_notes: q.internal_notes || null,
        created_at: q.created_at,
        updated_at: q.updated_at,
      };

      const extended: any = {
        ...clean,
        source_last_seen_at: q.source_last_seen_at || q.source_updated_at || q.updated_at,
      };
      if (q.location) {
        extended.location = q.location;
      }

      let { error } = await this.supabase.from('quotations').upsert(extended, { onConflict: 'id' });
      if (error && (error.code === 'PGRST204' || error.message?.includes('location') || error.message?.includes('source_last_seen_at') || error.message?.includes('schema cache'))) {
        const retryRes = await this.supabase.from('quotations').upsert(clean, { onConflict: 'id' });
        error = retryRes.error;
      }
      if (error) {
        console.warn('[Supabase syncQuotation warning]', error.message || error);
      }
    } catch (e: any) {
      console.warn('[Supabase syncQuotation warning]', e?.message || e);
    }
  }

  public async deleteQuotationFromSupabase(id: string) {
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.supabase.from('followups').delete().eq('quotation_id', id);
      await this.supabase.from('quotations').delete().eq('id', id);
    } catch (e: any) {
      console.warn('[Supabase deleteQuotation warning]', e?.message || e);
    }
  }

  public async syncFollowUpToSupabase(f: FollowUp) {
    if (this.suppressRemote) return;
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.ensureWorkspaceInSupabase(f.workspace_id);
      const clean = {
        id: f.id,
        workspace_id: f.workspace_id,
        quotation_id: f.quotation_id,
        scheduled_date: f.scheduled_date,
        scheduled_time: f.scheduled_time || '10:30',
        type: f.type || 'Call',
        status: f.status || 'Scheduled',
        notes: f.notes || null,
        completed_at: f.completed_at || null,
        outcome: f.outcome || null,
        created_at: f.created_at,
        updated_at: f.updated_at,
      };
      const { error } = await this.supabase.from('followups').upsert(clean, { onConflict: 'id' });
      if (error) {
        console.warn('[Supabase syncFollowUp warning]', error.message || error);
      }
    } catch (e: any) {
      console.warn('[Supabase syncFollowUp warning]', e?.message || e);
    }
  }

  public async deleteFollowUpFromSupabase(id: string) {
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.supabase.from('followups').delete().eq('id', id);
    } catch (e: any) {
      console.warn('[Supabase deleteFollowUp warning]', e?.message || e);
    }
  }

  public async syncClientToSupabase(c: Client) {
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.ensureWorkspaceInSupabase(c.workspace_id);
      const clean: any = {
        id: c.id,
        workspace_id: c.workspace_id,
        name: c.name,
        phone: c.phone,
        contact_number_raw: c.contact_number_raw || null,
        notes: c.notes || null,
        created_at: c.created_at,
        updated_at: c.updated_at,
      };

      let payload = clean;
      if (c.location) {
        payload = { ...clean, location: c.location };
      }

      let { error } = await this.supabase.from('clients').upsert(payload, { onConflict: 'id' });
      if (error && (error.code === 'PGRST204' || error.message?.includes('location') || error.message?.includes('schema cache'))) {
        const retryRes = await this.supabase.from('clients').upsert(clean, { onConflict: 'id' });
        error = retryRes.error;
      }
      if (error) {
        console.warn('[Supabase syncClient warning]', error.message || error);
      }
    } catch (e: any) {
      console.warn('[Supabase syncClient warning]', e?.message || e);
    }
  }

  public async syncActivityToSupabase(a: Activity) {
    if (this.suppressRemote) return;
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.ensureWorkspaceInSupabase(a.workspace_id);
      const clean = {
        id: a.id,
        workspace_id: a.workspace_id,
        quotation_id: a.quotation_id || null,
        activity_type: a.activity_type,
        description: a.description,
        metadata: a.metadata || null,
        created_at: a.created_at,
      };
      const { error } = await this.supabase.from('activities').upsert(clean, { onConflict: 'id' });
      if (error) {
        console.warn('[Supabase syncActivity warning]', error.message || error);
      }
    } catch (e: any) {
      console.warn('[Supabase syncActivity warning]', e?.message || e);
    }
  }

  public async syncAllToSupabase(workspaceId = DEFAULT_WORKSPACE_ID) {
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.ensureWorkspaceInSupabase(workspaceId);

      // 1. Clients
      const clients = this.store.clients
        .filter((c) => c.workspace_id === workspaceId && !isTrialRecord(c.name, c.phone, c.contact_number_raw))
        .map((c) => ({
          id: c.id,
          workspace_id: c.workspace_id,
          name: c.name,
          phone: c.phone,
          contact_number_raw: c.contact_number_raw || null,
          location: c.location || null,
          notes: c.notes || null,
          created_at: c.created_at,
          updated_at: c.updated_at,
        }));
      if (clients.length > 0) {
        let { error: cErr } = await this.supabase.from('clients').upsert(clients, { onConflict: 'id' });
        if (cErr && (cErr.code === 'PGRST204' || cErr.message?.includes('location'))) {
          const clientsWithoutLoc = clients.map(({ location: _loc, ...rest }) => rest);
          const retryRes = await this.supabase.from('clients').upsert(clientsWithoutLoc, { onConflict: 'id' });
          cErr = retryRes.error;
        }
        if (cErr) {
          console.warn('[Supabase Sync All Clients Warning]', cErr.message || cErr);
        }
      }

      // 2. Quotations
      const quotations = this.store.quotations
        .filter((q) => q.workspace_id === workspaceId && !isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw))
        .map((q) => ({
          id: q.id,
          workspace_id: q.workspace_id,
          source_id: q.source_id,
          client_id: q.client_id,
          quotation_date: q.quotation_date,
          client_name: q.client_name,
          quotation_price: q.quotation_price,
          sender_name: q.sender_name || null,
          pool_dimensions: q.pool_dimensions || null,
          pool_type: q.pool_type || null,
          contact_number: q.contact_number,
          contact_number_raw: q.contact_number_raw || null,
          source_status: q.source_status || 'SENT',
          temperature: q.temperature || 'warm',
          priority: q.priority || 'normal',
          app_status: q.app_status || 'New',
          source_present: q.source_present ?? true,
          source_last_seen_at: q.source_last_seen_at || q.source_updated_at || q.updated_at,
          source_updated_at: q.source_updated_at || q.updated_at,
          archived_at: q.archived_at || null,
          internal_notes: q.internal_notes || null,
          created_at: q.created_at,
          updated_at: q.updated_at,
        }));
      if (quotations.length > 0) {
        let { error: qErr } = await this.supabase.from('quotations').upsert(quotations, { onConflict: 'id' });
        if (qErr && (qErr.code === 'PGRST204' || qErr.message?.includes('location') || qErr.message?.includes('source_last_seen_at'))) {
          const quotationsClean = quotations.map(({ location: _loc, source_last_seen_at: _ls, ...rest }: any) => rest);
          const retryRes = await this.supabase.from('quotations').upsert(quotationsClean, { onConflict: 'id' });
          qErr = retryRes.error;
        }
        if (qErr) {
          console.warn('[Supabase Sync All Quotations Warning]', qErr.message || qErr);
        }
      }

      // 3. Followups
      const validQuoteIds = new Set(quotations.map((q) => q.id));
      const followups = this.store.followups
        .filter((f) => f.workspace_id === workspaceId && validQuoteIds.has(f.quotation_id))
        .map((f) => ({
          id: f.id,
          workspace_id: f.workspace_id,
          quotation_id: f.quotation_id,
          scheduled_date: f.scheduled_date,
          scheduled_time: f.scheduled_time || '10:30',
          type: f.type || 'Call',
          status: f.status || 'Scheduled',
          notes: f.notes || null,
          completed_at: f.completed_at || null,
          outcome: f.outcome || null,
          created_at: f.created_at,
          updated_at: f.updated_at,
        }));
      if (followups.length > 0) {
        const { error: fErr } = await this.supabase.from('followups').upsert(followups, { onConflict: 'id' });
        if (fErr) {
          console.warn('[Supabase Sync All Followups Warning]', fErr.message || fErr);
        }
      }

      // 4. Activities (Ensure full conversation/touchpoint history persists to Supabase!)
      const activities = this.store.activities
        .filter((a) => a.workspace_id === workspaceId && (!a.quotation_id || validQuoteIds.has(a.quotation_id)))
        .map((a) => ({
          id: a.id,
          workspace_id: a.workspace_id,
          quotation_id: a.quotation_id || null,
          activity_type: a.activity_type,
          description: a.description,
          metadata: a.metadata || null,
          created_at: a.created_at,
        }));
      if (activities.length > 0) {
        const { error: aErr } = await this.supabase.from('activities').upsert(activities, { onConflict: 'id' });
        if (aErr) {
          console.warn('[Supabase Sync All Activities Warning]', aErr.message || aErr);
        }
      }

      console.log(`[Supabase] Complete sync finished: ${quotations.length} quotes, ${clients.length} clients, ${followups.length} followups, ${activities.length} activities.`);
    } catch (err: any) {
      console.warn('[Supabase Sync All Warning]', err?.message || err);
    }
  }

  public async hydrateFromSupabase(workspaceId = DEFAULT_WORKSPACE_ID): Promise<boolean> {
    if (!this.supabase || !this.isSupabaseConnected) {
      return false;
    }
    try {
      const [cRes, qRes, fRes, aRes] = await Promise.all([
        this.supabase.from('clients').select('*').eq('workspace_id', workspaceId),
        this.supabase.from('quotations').select('*').eq('workspace_id', workspaceId),
        this.supabase.from('followups').select('*').eq('workspace_id', workspaceId),
        this.supabase.from('activities').select('*').eq('workspace_id', workspaceId),
      ]);

      if (qRes.data && qRes.data.length > 0) {
        const remoteQuotes = (qRes.data as Quotation[]).filter(
          (q) => !isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw)
        );

        // Non-destructive MERGE: keep newer local edits (app_status, temperature, notes, phone)
        // so Supabase hydration NEVER wipes fresh local updates or activities!
        const localQuoteMap = new Map(this.store.quotations.map((q) => [q.id, q]));
        const mergedQuoteMap = new Map<string, Quotation>();
        for (const rq of remoteQuotes) {
          const lq = localQuoteMap.get(rq.id);
          if (lq && (lq.updated_at || '') > (rq.updated_at || '')) {
            mergedQuoteMap.set(rq.id, {
              ...rq,
              ...lq,
              source_last_seen_at: lq.source_last_seen_at || rq.source_last_seen_at || rq.source_updated_at || rq.updated_at,
            });
          } else {
            mergedQuoteMap.set(rq.id, {
              ...rq,
              source_last_seen_at: rq.source_last_seen_at || lq?.source_last_seen_at || rq.source_updated_at || rq.updated_at,
            });
          }
        }
        // Preserve any brand-new local quotations not yet pushed to Supabase
        for (const lq of this.store.quotations) {
          if (lq.workspace_id === workspaceId && !mergedQuoteMap.has(lq.id) && !isTrialRecord(lq.client_name, lq.contact_number, lq.contact_number_raw)) {
            mergedQuoteMap.set(lq.id, lq);
          }
        }
        const mergedQuotes = Array.from(mergedQuoteMap.values());
        const validQuoteIds = new Set(mergedQuotes.map((q) => q.id));

        // Merge clients
        const remoteClients = ((cRes.data as Client[]) || []).filter(
          (c) => !isTrialRecord(c.name, c.phone, c.contact_number_raw)
        );
        const clientMap = new Map<string, Client>();
        for (const rc of remoteClients) clientMap.set(rc.id, rc);
        for (const lc of this.store.clients) {
          if (lc.workspace_id !== workspaceId) continue;
          const existing = clientMap.get(lc.id);
          if (!existing || (lc.updated_at || '') > (existing.updated_at || '')) {
            clientMap.set(lc.id, lc);
          }
        }

        // Merge followups (keep newer local status/outcomes/notes so completions are NEVER wiped!)
        const remoteFollowups = ((fRes.data as FollowUp[]) || []).filter((f) => validQuoteIds.has(f.quotation_id));
        const followupMap = new Map<string, FollowUp>();
        for (const rf of remoteFollowups) followupMap.set(rf.id, rf);
        for (const lf of this.store.followups) {
          if (lf.workspace_id !== workspaceId || !validQuoteIds.has(lf.quotation_id)) continue;
          const existing = followupMap.get(lf.id);
          if (!existing || (lf.updated_at || '') > (existing.updated_at || '')) {
            followupMap.set(lf.id, lf);
          }
        }

        // Union activities by ID (NEVER drop local logged activities!)
        const remoteActivities = (aRes.data as Activity[]) || [];
        const activityMap = new Map<string, Activity>();
        for (const ra of remoteActivities) activityMap.set(ra.id, ra);
        const unsyncedLocalActivities: Activity[] = [];
        for (const la of this.store.activities) {
          if (la.workspace_id !== workspaceId) continue;
          if (!activityMap.has(la.id)) {
            activityMap.set(la.id, la);
            unsyncedLocalActivities.push(la);
          }
        }

        this.store.quotations = mergedQuotes;
        this.store.clients = Array.from(clientMap.values());
        this.store.followups = Array.from(followupMap.values());
        this.store.activities = Array.from(activityMap.values());

        // Deduplicate, repair truncated phones, backfill stages & temperatures
        this.sanitizeAndDeduplicateStore(workspaceId);
        this.saveStore();

        // Push any local-only activities back to Supabase in the background
        if (unsyncedLocalActivities.length > 0) {
          for (const act of unsyncedLocalActivities) {
            this.syncActivityToSupabase(act);
          }
        }

        console.log(`[Supabase] Hydrated & merged ${this.store.quotations.length} quotations, ${this.store.clients.length} clients, ${this.store.followups.length} followups, ${this.store.activities.length} activities.`);
        return true;
      } else if (this.store.quotations.length > 0) {
        console.log('[Supabase] Supabase empty; migrating local store to Supabase...');
        this.sanitizeAndDeduplicateStore(workspaceId);
        await this.syncAllToSupabase(workspaceId);
        return true;
      }
    } catch (err: any) {
      console.warn('[Supabase Hydration Warning]', err?.message || err);
    }
    return false;
  }

  /**
   * Derives the appropriate CRM pipeline stage progression from a logged follow-up outcome.
   */
  public deriveStageFromOutcome(currentStatus: AppStatus, outcome?: FollowUpOutcome | null): AppStatus {
    if (!outcome) return currentStatus;
    if (outcome === 'Not interested') return 'Lost';
    if (currentStatus === 'Won') return 'Won';

    switch (outcome) {
      case 'Interested':
      case 'Meeting fixed':
      case 'Asked for revision':
      case 'Asked for better price':
      case 'Sent quotation/specs':
        return 'In Discussion';
      case 'Waiting for decision':
      case 'Call back later':
      case 'Decision maker not available':
        return currentStatus === 'In Discussion' ? 'In Discussion' : 'Waiting for Client';
      case 'Spoke to client':
      case 'No answer':
      case 'Other':
        return currentStatus === 'New' ? 'Active' : currentStatus;
      default:
        return currentStatus === 'New' ? 'Active' : currentStatus;
    }
  }

  /**
   * Non-destructively deduplicates duplicate quotes & clients (e.g. Inscape Eco Village x6,
   * Raj Palace x4, Harshit Raju x4, Pravin Patel x4), repairs truncated phone numbers,
   * backfills source_last_seen_at, progresses stages for engaged leads, and scores flat temperatures.
   */
  public sanitizeAndDeduplicateStore(workspaceId = DEFAULT_WORKSPACE_ID): {
    mergedQuotes: number;
    mergedClients: number;
    repairedPhones: number;
  } {
    let changed = false;
    let mergedQuotes = 0;
    let mergedClients = 0;
    let repairedPhones = 0;

    // 1. Collect best known valid 10-digit phone per normalized client base name
    const bestPhoneByBaseName = new Map<string, { display: string; raw: string }>();
    for (const q of this.store.quotations) {
      if (q.workspace_id !== workspaceId) continue;
      const base = normalizeClientBaseName(q.client_name);
      if (!base) continue;
      const p = normalizePhone(q.contact_number || q.contact_number_raw);
      if (isValidPhone(p.normalized)) {
        bestPhoneByBaseName.set(base, { display: p.display || p.normalized, raw: p.raw });
      }
    }
    for (const c of this.store.clients) {
      if (c.workspace_id !== workspaceId) continue;
      const base = normalizeClientBaseName(c.name);
      if (!base || bestPhoneByBaseName.has(base)) continue;
      const p = normalizePhone(c.phone || c.contact_number_raw);
      if (isValidPhone(p.normalized)) {
        bestPhoneByBaseName.set(base, { display: p.display || p.normalized, raw: p.raw });
      }
    }

    // 2. Deduplicate identical quotations (same client base name + same date + same price,
    //    OR same client base name + matching/prefix phone + same price)
    const wsQuotes = this.store.quotations.filter((q) => q.workspace_id === workspaceId);
    const otherQuotes = this.store.quotations.filter((q) => q.workspace_id !== workspaceId);

    const scoreQuotation = (q: Quotation): number => {
      let score = 0;
      if (isValidPhone(q.contact_number)) score += 1000;
      if (q.app_status && q.app_status !== 'New') score += 500;
      const actCount = this.store.activities.filter((a) => a.quotation_id === q.id).length;
      const compCount = this.store.followups.filter((f) => f.quotation_id === q.id && f.status === 'Completed').length;
      score += actCount * 50 + compCount * 100;
      if (q.internal_notes && q.internal_notes.trim()) score += 20;
      if (q.location) score += 10;
      return score;
    };

    const keptQuotes: Quotation[] = [];
    const duplicateToWinnerId = new Map<string, string>();

    for (const q of wsQuotes) {
      if (isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw)) continue;
      const base = normalizeClientBaseName(q.client_name);

      const dupIdx = keptQuotes.findIndex((k) => {
        if (k.archived_at !== q.archived_at) return false;
        const kBase = normalizeClientBaseName(k.client_name);
        if (!base || kBase !== base) return false;

        // Exact same quote date & same price (classic partial-phone sync duplicate)
        if (q.quotation_date === k.quotation_date && (q.quotation_price || 0) === (k.quotation_price || 0)) {
          return true;
        }
        // Same base name + one phone is truncated prefix of the other + same price
        if (
          (q.quotation_price || 0) === (k.quotation_price || 0) &&
          phonesMatchOrPrefix(q.contact_number_raw || q.contact_number, k.contact_number_raw || k.contact_number)
        ) {
          return true;
        }
        return false;
      });

      if (dupIdx !== -1) {
        const existing = keptQuotes[dupIdx];
        const qScore = scoreQuotation(q);
        const exScore = scoreQuotation(existing);

        let winner = existing;
        let loser = q;
        if (qScore > exScore) {
          winner = q;
          loser = existing;
          keptQuotes[dupIdx] = winner;
        }

        // Preserve any non-empty notes/location/phone from loser into winner
        if (!isValidPhone(winner.contact_number) && isValidPhone(loser.contact_number)) {
          winner.contact_number = loser.contact_number;
          winner.contact_number_raw = loser.contact_number_raw;
        }
        if (!winner.location && loser.location) winner.location = loser.location;
        if (loser.internal_notes && (!winner.internal_notes || !winner.internal_notes.includes(loser.internal_notes))) {
          winner.internal_notes = winner.internal_notes
            ? `${winner.internal_notes}\n${loser.internal_notes}`
            : loser.internal_notes;
        }

        duplicateToWinnerId.set(loser.id, winner.id);
        mergedQuotes++;
        changed = true;
      } else {
        keptQuotes.push(q);
      }
    }

    if (duplicateToWinnerId.size > 0) {
      // Re-point follow-ups & activities from merged duplicate quote IDs to winning quote IDs (NEVER lose history!)
      const resolveWinner = (id: string): string => {
        let cur = id;
        const visited = new Set<string>();
        while (duplicateToWinnerId.has(cur) && !visited.has(cur)) {
          visited.add(cur);
          cur = duplicateToWinnerId.get(cur)!;
        }
        return cur;
      };

      for (const f of this.store.followups) {
        if (duplicateToWinnerId.has(f.quotation_id)) {
          f.quotation_id = resolveWinner(f.quotation_id);
          this.syncFollowUpToSupabase(f);
        }
      }
      for (const a of this.store.activities) {
        if (a.quotation_id && duplicateToWinnerId.has(a.quotation_id)) {
          a.quotation_id = resolveWinner(a.quotation_id);
          this.syncActivityToSupabase(a);
        }
      }

      // Remove duplicate quotes from Supabase too so they don't reappear on next hydration
      for (const loserId of duplicateToWinnerId.keys()) {
        this.deleteQuotationFromSupabase(loserId);
      }

      this.store.quotations = [...otherQuotes, ...keptQuotes];
    }

    // 3. Repair truncated/corrupted phone numbers & backfill source_last_seen_at
    for (const q of this.store.quotations) {
      if (q.workspace_id !== workspaceId) continue;
      const base = normalizeClientBaseName(q.client_name);

      if (!isValidPhone(q.contact_number)) {
        const best = base ? bestPhoneByBaseName.get(base) : undefined;
        if (best) {
          q.contact_number = best.display;
          q.contact_number_raw = best.raw;
          repairedPhones++;
          changed = true;
        } else if (q.contact_number && q.contact_number.trim() !== '') {
          // Clear truncated garbage like "+919592" or "+91789" so UI shows missing phone cleanly
          q.contact_number = '';
          repairedPhones++;
          changed = true;
        }
      }

      if (!q.source_last_seen_at) {
        q.source_last_seen_at = q.source_updated_at || q.updated_at || q.created_at;
        changed = true;
      }
    }

    // 4. Deduplicate clients with same normalized base name (or valid matching phone)
    const wsClients = this.store.clients.filter((c) => c.workspace_id === workspaceId);
    const otherClients = this.store.clients.filter((c) => c.workspace_id !== workspaceId);
    const keptClients: Client[] = [];
    const dupClientMap = new Map<string, string>();

    for (const c of wsClients) {
      if (isTrialRecord(c.name, c.phone, c.contact_number_raw)) continue;
      const base = normalizeClientBaseName(c.name);

      // Repair client's own phone first
      if (!isValidPhone(c.phone)) {
        const best = base ? bestPhoneByBaseName.get(base) : undefined;
        if (best) {
          c.phone = best.display;
          c.contact_number_raw = best.raw;
          changed = true;
        } else if (c.phone && c.phone.trim() !== '') {
          c.phone = '';
          changed = true;
        }
      }

      const existingIdx = keptClients.findIndex((k) => {
        const kBase = normalizeClientBaseName(k.name);
        if (base && kBase && base === kBase) return true;
        if (isValidPhone(c.phone) && isValidPhone(k.phone) && phonesMatchOrPrefix(c.phone, k.phone)) {
          return true;
        }
        return false;
      });

      if (existingIdx !== -1) {
        const existing = keptClients[existingIdx];
        if (!isValidPhone(existing.phone) && isValidPhone(c.phone)) {
          existing.phone = c.phone;
          existing.contact_number_raw = c.contact_number_raw;
        }
        if (!existing.location && c.location) existing.location = c.location;
        if (c.notes && (!existing.notes || !existing.notes.includes(c.notes))) {
          existing.notes = existing.notes ? `${existing.notes}\n${c.notes}` : c.notes;
        }
        dupClientMap.set(c.id, existing.id);
        mergedClients++;
        changed = true;
      } else {
        keptClients.push(c);
      }
    }

    if (dupClientMap.size > 0) {
      for (const q of this.store.quotations) {
        if (q.workspace_id === workspaceId && q.client_id && dupClientMap.has(q.client_id)) {
          q.client_id = dupClientMap.get(q.client_id)!;
        }
      }
      this.store.clients = [...otherClients, ...keptClients];
    }

    // Also link any quote whose client_id points to a missing client
    const validClientIds = new Set(this.store.clients.map((c) => c.id));
    for (const q of this.store.quotations) {
      if (q.workspace_id !== workspaceId) continue;
      if (!q.client_id || !validClientIds.has(q.client_id)) {
        const base = normalizeClientBaseName(q.client_name);
        const matched = this.store.clients.find(
          (c) => c.workspace_id === workspaceId && normalizeClientBaseName(c.name) === base
        );
        if (matched) {
          q.client_id = matched.id;
          changed = true;
        }
      }
    }

    // 5. Normalize sender casing, backfill stuck "New" stages, and score skewed default temperatures
    const manuallyTempChangedIds = new Set(
      this.store.activities
        .filter((a) => a.activity_type === 'temperature_changed' && a.quotation_id)
        .map((a) => a.quotation_id!)
    );
    const manuallyStageChangedIds = new Set(
      this.store.activities
        .filter((a) => a.activity_type === 'status_changed' && a.quotation_id)
        .map((a) => a.quotation_id!)
    );

    const activeWsQuotes = this.store.quotations.filter((q) => q.workspace_id === workspaceId && !q.archived_at);
    const openWsQuotes = activeWsQuotes.filter((q) => !['Won', 'Lost', 'Cancelled'].includes(q.app_status));
    const warmCount = openWsQuotes.filter((q) => q.temperature === 'warm').length;
    const coldCount = openWsQuotes.filter((q) => q.temperature === 'cold').length;
    const hotCount = openWsQuotes.filter((q) => q.temperature === 'hot').length;
    const needsTempScoring =
      openWsQuotes.length > 10 &&
      (warmCount / openWsQuotes.length > 0.85 || (hotCount === 0 && coldCount / openWsQuotes.length > 0.75));

    const todayStr = new Date().toISOString().split('T')[0];
    const todayMs = new Date(`${todayStr}T00:00:00Z`).getTime();

    for (const q of activeWsQuotes) {
      // Normalize sender_name capitalization (e.g., "pranjal Khanna" -> "Pranjal Khanna")
      if (q.sender_name && /^[a-z]/.test(q.sender_name.trim())) {
        const normalizedSender = q.sender_name
          .trim()
          .split(/\s+/)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ');
        if (normalizedSender !== q.sender_name) {
          q.sender_name = normalizedSender;
          changed = true;
        }
      }

      const qFollowups = this.store.followups.filter((f) => f.quotation_id === q.id);
      const completed = qFollowups
        .filter((f) => f.status === 'Completed')
        .sort((a, b) => (b.completed_at || b.updated_at || '').localeCompare(a.completed_at || a.updated_at || ''));
      const activeF = qFollowups.find(
        (f) => f.status === 'Scheduled' || f.status === 'Due' || f.status === 'Overdue'
      );

      let activeFDeltaDays: number | null = null;
      if (activeF && /^\d{4}-\d{2}-\d{2}$/.test(activeF.scheduled_date)) {
        const schedMs = new Date(`${activeF.scheduled_date}T00:00:00Z`).getTime();
        activeFDeltaDays = Math.round((schedMs - todayMs) / (1000 * 60 * 60 * 24));
      }

      const ageDays = calculateQuotationAgeDays(q.quotation_date);

      // Advance stuck "New" quotes that already have follow-up activity, scheduled dates, or conversation notes
      if (q.app_status === 'New' && !manuallyStageChangedIds.has(q.id)) {
        let nextStage: AppStatus = 'New';
        if (completed.length > 0) {
          nextStage = this.deriveStageFromOutcome('New', completed[0].outcome);
        } else if (q.internal_notes && /spoke|called|client|discuss|meeting|visit|confirmed/i.test(q.internal_notes)) {
          nextStage = 'In Discussion';
        } else if (activeF && activeFDeltaDays !== null && activeFDeltaDays >= 0) {
          nextStage = 'Active';
        } else if (activeF && activeFDeltaDays !== null && activeFDeltaDays < -30) {
          nextStage = 'Waiting for Client';
        } else if (activeF && activeFDeltaDays !== null && activeFDeltaDays < 0) {
          nextStage = 'Active';
        } else if (ageDays > 21) {
          nextStage = 'Waiting for Client';
        }

        if (nextStage !== q.app_status) {
          q.app_status = nextStage;
          changed = true;
        }
      }

      // Derive meaningful Hot / Warm / Cold signal when temperatures are flat/skewed
      if (needsTempScoring && !manuallyTempChangedIds.has(q.id)) {
        const latestOutcome = completed[0]?.outcome;
        let derived: Temperature = q.temperature;

        if (q.app_status === 'Lost' || q.app_status === 'Cancelled' || latestOutcome === 'Not interested') {
          derived = 'cold';
        } else if (
          q.app_status === 'Won' ||
          q.app_status === 'In Discussion' ||
          latestOutcome === 'Interested' ||
          latestOutcome === 'Meeting fixed' ||
          latestOutcome === 'Asked for revision' ||
          latestOutcome === 'Asked for better price' ||
          (activeFDeltaDays !== null && activeFDeltaDays >= 0 && activeFDeltaDays <= 21) ||
          (ageDays <= 21 && (q.quotation_price || 0) >= 1000000) ||
          ageDays <= 10
        ) {
          derived = 'hot';
        } else if (
          ageDays <= 45 ||
          (activeFDeltaDays !== null && activeFDeltaDays >= -30) ||
          (ageDays <= 65 && (q.quotation_price || 0) >= 1200000)
        ) {
          derived = 'warm';
        } else {
          derived = 'cold';
        }

        if (derived !== q.temperature) {
          q.temperature = derived;
          changed = true;
        }
      }
    }

    if (changed) {
      this.cleanUpDuplicateFollowUps(workspaceId);
      this.saveStore();
    }

    return { mergedQuotes, mergedClients, repairedPhones };
  }

  // --- Settings ---
  public getSettings(workspaceId = DEFAULT_WORKSPACE_ID): WorkspaceSettings {
    let s = this.store.settings.find((item) => item.workspace_id === workspaceId);
    if (!s) {
      s = {
        id: crypto.randomUUID(),
        workspace_id: workspaceId,
        sheet_id: process.env.GOOGLE_SHEET_ID || '1ReM-fqeHpFqetNa4vPhfDhk4uapexmKKwwZMGPuJR84',
        sheet_gid: process.env.GOOGLE_SHEET_GID || '0',
        auto_sync_interval: '15m',
        followup_days: '3,7,14,21,30',
        default_time: '10:30',
        updated_at: new Date().toISOString(),
      };
      this.store.settings.push(s);
      this.saveStore();
    }
    return s;
  }

  public updateSettings(
    workspaceId = DEFAULT_WORKSPACE_ID,
    updates: Partial<WorkspaceSettings>
  ): WorkspaceSettings {
    const s = this.getSettings(workspaceId);
    Object.assign(s, updates, { updated_at: new Date().toISOString() });
    this.saveStore();
    return s;
  }

  // --- Clients ---
  public getClients(workspaceId = DEFAULT_WORKSPACE_ID): Client[] {
    const clients = this.store.clients.filter(
      (c) => c.workspace_id === workspaceId && !isTrialRecord(c.name, c.phone, c.contact_number_raw)
    );
    // Enrich with statistics and sort newest quotation first
    return clients
      .map((client) => {
        const quotes = this.store.quotations.filter(
          (q) => q.client_id === client.id && !q.archived_at
        );
        const activeQuotes = quotes.filter((q) =>
          ['New', 'Active', 'In Discussion', 'Waiting for Client', 'On Hold'].includes(q.app_status)
        );
        const totalValue = quotes.reduce((acc, q) => acc + (q.quotation_price || 0), 0);
        return {
          ...client,
          quotations_count: quotes.length,
          active_quotations_count: activeQuotes.length,
          total_quoted_value: totalValue,
        };
      })
      .sort((a, b) => {
        const quotesA = this.store.quotations.filter((q) => q.client_id === a.id);
        const quotesB = this.store.quotations.filter((q) => q.client_id === b.id);
        const latestA = quotesA.reduce((max, q) => q.quotation_date > max ? q.quotation_date : max, '');
        const latestB = quotesB.reduce((max, q) => q.quotation_date > max ? q.quotation_date : max, '');
        if (latestA !== latestB) return latestB.localeCompare(latestA);
        return a.name.localeCompare(b.name);
      });
  }

  public getClientById(id: string, workspaceId = DEFAULT_WORKSPACE_ID): Client | null {
    const client = this.store.clients.find(
      (c) => c.id === id && c.workspace_id === workspaceId && !isTrialRecord(c.name, c.phone, c.contact_number_raw)
    );
    if (!client) return null;
    const quotes = this.store.quotations.filter(
      (q) => q.client_id === client.id && !q.archived_at
    );
    const activeQuotes = quotes.filter((q) =>
      ['New', 'Active', 'In Discussion', 'Waiting for Client', 'On Hold'].includes(q.app_status)
    );
    const totalValue = quotes.reduce((acc, q) => acc + (q.quotation_price || 0), 0);
    return {
      ...client,
      quotations_count: quotes.length,
      active_quotations_count: activeQuotes.length,
      total_quoted_value: totalValue,
    };
  }

  public findClientByPhoneOrName(
    phone: string,
    name: string,
    workspaceId = DEFAULT_WORKSPACE_ID
  ): Client | null {
    // 1. Match valid normalized phone (or prefix match on valid numbers)
    if (isValidPhone(phone)) {
      const matchPhone = this.store.clients.find(
        (c) =>
          c.workspace_id === workspaceId &&
          isValidPhone(c.phone) &&
          phonesMatchOrPrefix(c.phone, phone)
      );
      if (matchPhone) return matchPhone;
    }
    // 2. Match normalized base name (handles "Mr. Nikul Aggarwal" == "Mr Nikul Aggarwal", parentheticals, etc.)
    if (name) {
      const baseName = normalizeClientBaseName(name);
      if (baseName) {
        const matchName = this.store.clients.find(
          (c) => c.workspace_id === workspaceId && normalizeClientBaseName(c.name) === baseName
        );
        if (matchName) return matchName;
      }
    }
    return null;
  }

  public upsertClient(
    clientData: {
      name: string;
      phone: string;
      contact_number_raw?: string;
      location?: string | null;
      notes?: string | null;
    },
    workspaceId = DEFAULT_WORKSPACE_ID
  ): Client {
    let client = this.findClientByPhoneOrName(clientData.phone, clientData.name, workspaceId);
    const now = new Date().toISOString();
    const safePhone = isValidPhone(clientData.phone) ? clientData.phone : '';

    if (!client) {
      client = {
        id: crypto.randomUUID(),
        workspace_id: workspaceId,
        name: clientData.name,
        phone: safePhone,
        contact_number_raw: clientData.contact_number_raw,
        location: clientData.location || null,
        notes: clientData.notes || null,
        created_at: now,
        updated_at: now,
      };
      this.store.clients.push(client);
    } else {
      // Only upgrade phone when incoming phone is valid (never overwrite valid phone with empty/truncated!)
      if (!isValidPhone(client.phone) && safePhone) {
        client.phone = safePhone;
      }
      if (clientData.contact_number_raw && !client.contact_number_raw) {
        client.contact_number_raw = clientData.contact_number_raw;
      }
      if (!client.location && clientData.location) {
        client.location = clientData.location;
      }
      client.updated_at = now;
    }
    this.saveStore();
    this.syncClientToSupabase(client);
    return client;
  }

  public updateClientNotes(id: string, notes: string, workspaceId = DEFAULT_WORKSPACE_ID): Client | null {
    const client = this.store.clients.find((c) => c.id === id && c.workspace_id === workspaceId);
    if (!client) return null;
    client.notes = notes;
    client.updated_at = new Date().toISOString();
    this.saveStore();
    this.syncClientToSupabase(client);
    return client;
  }

  public updateClientLocation(id: string, location: string | null, workspaceId = DEFAULT_WORKSPACE_ID): Client | null {
    const client = this.store.clients.find((c) => c.id === id && c.workspace_id === workspaceId);
    if (!client) return null;
    client.location = location;
    client.updated_at = new Date().toISOString();
    this.saveStore();
    this.syncClientToSupabase(client);
    return client;
  }

  public updateClient(
    id: string,
    updates: { notes?: string; location?: string | null },
    workspaceId = DEFAULT_WORKSPACE_ID
  ): Client | null {
    if (updates.notes !== undefined) {
      this.updateClientNotes(id, updates.notes, workspaceId);
    }
    if (updates.location !== undefined) {
      this.updateClientLocation(id, updates.location, workspaceId);
    }
    return this.getClientById(id, workspaceId);
  }

  // --- Quotations ---
  public getQuotations(workspaceId = DEFAULT_WORKSPACE_ID): Quotation[] {
    const today = new Date().toISOString().split('T')[0];
    const quotes = this.store.quotations
      .filter(
        (q) =>
          q.workspace_id === workspaceId &&
          !q.archived_at &&
          !isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw)
      )
      .sort((a, b) => b.quotation_date.localeCompare(a.quotation_date));

    return quotes.map((q) => {
      // Find next future scheduled/due/overdue follow-up
      const followups = this.store.followups
        .filter((f) => f.quotation_id === q.id && ['Scheduled', 'Due', 'Overdue'].includes(f.status))
        .sort((a, b) => (a.scheduled_date + a.scheduled_time).localeCompare(b.scheduled_date + b.scheduled_time));

      // Re-evaluate overdue / due status dynamically based on current date
      const activeFollowups = followups.map((f) => {
        let currentStatus = f.status;
        if (['Scheduled', 'Due', 'Overdue'].includes(currentStatus)) {
          if (f.scheduled_date < today) currentStatus = 'Overdue';
          else if (f.scheduled_date === today) currentStatus = 'Due';
          else currentStatus = 'Scheduled';
        }
        return { ...f, status: currentStatus };
      });

      const completedFollowups = this.store.followups
        .filter((f) => f.quotation_id === q.id && f.status === 'Completed')
        .sort((a, b) => (b.completed_at || b.updated_at).localeCompare(a.completed_at || a.updated_at));

      const latestCompleted = completedFollowups[0] || null;

      const hasActionTaken = Boolean(
        latestCompleted ||
        q.app_status === 'Won' ||
        q.app_status === 'Lost' ||
        q.app_status === 'Cancelled'
      );

      return {
        ...q,
        age_days: calculateQuotationAgeDays(q.quotation_date),
        next_followup: activeFollowups[0] || null,
        latest_completed_followup: latestCompleted,
        has_action_taken: hasActionTaken,
      };
    });
  }

  public getQuotationById(id: string, workspaceId = DEFAULT_WORKSPACE_ID): Quotation | null {
    const q = this.store.quotations.find(
      (item) =>
        item.id === id &&
        item.workspace_id === workspaceId &&
        !isTrialRecord(item.client_name, item.contact_number, item.contact_number_raw)
    );
    if (!q) return null;

    const today = new Date().toISOString().split('T')[0];
    const followups = this.store.followups
      .filter((f) => f.quotation_id === q.id && ['Scheduled', 'Due', 'Overdue'].includes(f.status))
      .sort((a, b) => (a.scheduled_date + a.scheduled_time).localeCompare(b.scheduled_date + b.scheduled_time));

    const nextFollowup = followups[0]
      ? {
          ...followups[0],
          status:
            followups[0].scheduled_date < today
              ? ('Overdue' as const)
              : followups[0].scheduled_date === today
              ? ('Due' as const)
              : ('Scheduled' as const),
        }
      : null;

    return {
      ...q,
      age_days: calculateQuotationAgeDays(q.quotation_date),
      next_followup: nextFollowup,
    };
  }

  public findQuotationBySourceId(sourceId: string, workspaceId = DEFAULT_WORKSPACE_ID): Quotation | null {
    return (
      this.store.quotations.find(
        (q) => q.workspace_id === workspaceId && q.source_id === sourceId
      ) || null
    );
  }

  public insertQuotation(
    data: Omit<Quotation, 'id' | 'created_at' | 'updated_at'>,
    workspaceId = DEFAULT_WORKSPACE_ID
  ): Quotation {
    const now = new Date().toISOString();
    const newQuote: Quotation = {
      ...data,
      id: crypto.randomUUID(),
      workspace_id: workspaceId,
      created_at: now,
      updated_at: now,
    };
    this.store.quotations.push(newQuote);
    this.saveStore();
    this.syncQuotationToSupabase(newQuote);

    // Log Activity
    this.addActivity({
      workspace_id: workspaceId,
      quotation_id: newQuote.id,
      activity_type: 'quotation_created',
      description: `Quotation created from Google Sheet for ${newQuote.client_name}`,
      metadata: {
        source_id: newQuote.source_id,
        price: newQuote.quotation_price,
        pool_type: newQuote.pool_type,
      },
    });

    return newQuote;
  }

  public createDirectQuotation(
    quoteData: {
      client_name: string;
      contact_number: string;
      quotation_price: number;
      quotation_date?: string;
      sender_name?: string;
      pool_dimensions?: string;
      pool_type?: string;
      temperature?: Temperature;
      priority?: Priority;
      app_status?: AppStatus;
      internal_notes?: string;
      initial_followup?: {
        scheduled_date: string;
        scheduled_time?: string;
        type?: FollowUpType;
        notes?: string;
      };
    },
    workspaceId = DEFAULT_WORKSPACE_ID
  ): { quotation: Quotation; followup?: FollowUp | null } {
    const normPhone = normalizePhone(quoteData.contact_number);
    const clientPhone = normPhone.display || quoteData.contact_number.trim();

    // Upsert or link Client
    const client = this.upsertClient(
      {
        name: quoteData.client_name.trim(),
        phone: clientPhone,
        contact_number_raw: quoteData.contact_number.trim(),
      },
      workspaceId
    );

    const now = new Date().toISOString();
    const cleanPrice = normalizePrice(quoteData.quotation_price);
    const sourceId = `crm_manual_${Date.now()}_${Math.floor(Math.random() * 1000)}`;

    const newQuote: Quotation = {
      id: crypto.randomUUID(),
      workspace_id: workspaceId,
      source_id: sourceId,
      client_id: client.id,
      quotation_date: quoteData.quotation_date || now.split('T')[0],
      client_name: quoteData.client_name.trim(),
      quotation_price: cleanPrice,
      sender_name: quoteData.sender_name?.trim() || 'Direct CRM',
      pool_dimensions: quoteData.pool_dimensions?.trim() || '',
      pool_type: quoteData.pool_type?.trim() || 'Swimming Pool',
      contact_number: clientPhone,
      contact_number_raw: quoteData.contact_number.trim(),
      source_status: 'SENT',
      temperature: quoteData.temperature || 'warm',
      priority: quoteData.priority || 'normal',
      app_status: quoteData.app_status || 'New',
      source_present: false, // Direct CRM quotation (not from sheet backend sync)
      source_last_seen_at: now,
      source_updated_at: now,
      internal_notes: quoteData.internal_notes?.trim() || null,
      created_at: now,
      updated_at: now,
    };

    this.store.quotations.push(newQuote);
    this.saveStore();
    this.syncQuotationToSupabase(newQuote);

    // Log Activity
    this.addActivity({
      workspace_id: workspaceId,
      quotation_id: newQuote.id,
      activity_type: 'quotation_created',
      description: `Direct quotation created in CRM for ${newQuote.client_name}`,
      metadata: {
        price: newQuote.quotation_price,
        pool_type: newQuote.pool_type,
        pool_dimensions: newQuote.pool_dimensions,
        is_manual: true,
      },
    });

    let followup: FollowUp | null = null;
    if (quoteData.initial_followup && quoteData.initial_followup.scheduled_date) {
      followup = this.createFollowUp(
        {
          quotation_id: newQuote.id,
          scheduled_date: quoteData.initial_followup.scheduled_date,
          scheduled_time: quoteData.initial_followup.scheduled_time || '10:30',
          type: quoteData.initial_followup.type || 'Call',
          notes: quoteData.initial_followup.notes ? quoteData.initial_followup.notes.trim() : null,
        },
        workspaceId
      );
    }

    return {
      quotation: {
        ...newQuote,
        age_days: calculateQuotationAgeDays(newQuote.quotation_date),
        next_followup: followup,
      },
      followup,
    };
  }

  public updateQuotationSheetFields(
    id: string,
    sheetFields: Partial<
      Pick<
        Quotation,
        | 'quotation_date'
        | 'client_name'
        | 'quotation_price'
        | 'sender_name'
        | 'pool_dimensions'
        | 'pool_type'
        | 'contact_number'
        | 'contact_number_raw'
        | 'source_status'
        | 'app_status'
        | 'source_last_seen_at'
        | 'source_updated_at'
        | 'source_present'
      >
    >,
    workspaceId = DEFAULT_WORKSPACE_ID
  ): { quotation: Quotation; changed: boolean } {
    const quote = this.store.quotations.find(
      (q) => q.id === id && q.workspace_id === workspaceId
    );
    if (!quote) throw new Error('Quotation not found');

    let changed = false;
    const priceChanged =
      sheetFields.quotation_price !== undefined &&
      sheetFields.quotation_price !== quote.quotation_price;
    const oldPrice = quote.quotation_price;

    for (const [key, value] of Object.entries(sheetFields)) {
      if ((quote as any)[key] !== value) {
        (quote as any)[key] = value;
        changed = true;
      }
    }

    // Auto-map WON / LOST source status if not explicitly updated
    if (sheetFields.source_status) {
      const s = sheetFields.source_status.toUpperCase();
      if (s === 'WON' && quote.app_status !== 'Won') {
        quote.app_status = 'Won';
        changed = true;
      } else if (s === 'LOST' && quote.app_status !== 'Lost') {
        quote.app_status = 'Lost';
        changed = true;
      } else if ((s === 'CANCELLED' || s === 'CANCEL') && quote.app_status !== 'Cancelled') {
        quote.app_status = 'Cancelled';
        changed = true;
      }
    }

    if (changed) {
      quote.updated_at = new Date().toISOString();
      this.saveStore();
      this.syncQuotationToSupabase(quote);

      if (priceChanged) {
        this.addActivity({
          workspace_id: workspaceId,
          quotation_id: quote.id,
          activity_type: 'quotation_updated',
          description: `Price updated from Google Sheet: ₹${oldPrice?.toLocaleString('en-IN')} → ₹${quote.quotation_price.toLocaleString('en-IN')}`,
          metadata: { old_price: oldPrice, new_price: quote.quotation_price },
        });
      }
    }

    return { quotation: quote, changed };
  }

  public updateQuotationAppFields(
    id: string,
    updates: {
      temperature?: Temperature;
      priority?: Priority;
      app_status?: AppStatus;
      internal_notes?: string;
      location?: string | null;
    },
    workspaceId = DEFAULT_WORKSPACE_ID
  ): Quotation {
    const quote = this.store.quotations.find(
      (q) => q.id === id && q.workspace_id === workspaceId
    );
    if (!quote) throw new Error('Quotation not found');

    const now = new Date().toISOString();
    if (updates.location !== undefined) {
      quote.location = updates.location;
      if (quote.client_id) {
        const client = this.store.clients.find((c) => c.id === quote.client_id);
        if (client) {
          client.location = updates.location;
          client.updated_at = now;
          this.syncClientToSupabase(client);
        }
      }
    }
    if (updates.temperature && updates.temperature !== quote.temperature) {
      const oldTemp = quote.temperature;
      quote.temperature = updates.temperature;
      this.addActivity({
        workspace_id: workspaceId,
        quotation_id: quote.id,
        activity_type: 'temperature_changed',
        description: `Temperature changed from ${oldTemp} to ${updates.temperature}`,
        metadata: { old: oldTemp, new: updates.temperature },
      });
    }

    if (updates.priority && updates.priority !== quote.priority) {
      const oldPrio = quote.priority;
      quote.priority = updates.priority;
      this.addActivity({
        workspace_id: workspaceId,
        quotation_id: quote.id,
        activity_type: 'priority_changed',
        description: `Priority set to ${updates.priority}`,
        metadata: { old: oldPrio, new: updates.priority },
      });
    }

    if (updates.app_status && updates.app_status !== quote.app_status) {
      const oldStatus = quote.app_status;
      quote.app_status = updates.app_status;
      this.addActivity({
        workspace_id: workspaceId,
        quotation_id: quote.id,
        activity_type: 'status_changed',
        description: `Status changed from ${oldStatus} to ${updates.app_status}`,
        metadata: { old: oldStatus, new: updates.app_status },
      });
    }

    if (updates.internal_notes !== undefined) {
      quote.internal_notes = updates.internal_notes;
      this.addActivity({
        workspace_id: workspaceId,
        quotation_id: quote.id,
        activity_type: 'note_added',
        description: `Internal notes updated`,
      });
    }

    quote.updated_at = now;
    this.saveStore();
    this.syncQuotationToSupabase(quote);
    return quote;
  }

  public updateQuotation(
    id: string,
    updates: Partial<Quotation>,
    workspaceId = DEFAULT_WORKSPACE_ID
  ): Quotation | null {
    const quote = this.store.quotations.find(
      (q) => q.id === id && q.workspace_id === workspaceId
    );
    if (!quote) return null;
    return this.updateQuotationAppFields(
      id,
      {
        temperature: updates.temperature,
        priority: updates.priority,
        app_status: updates.app_status,
        internal_notes: updates.internal_notes || undefined,
        location: updates.location,
      },
      workspaceId
    );
  }

  public archiveQuotation(id: string, workspaceId = DEFAULT_WORKSPACE_ID): Quotation | null {
    const quote = this.store.quotations.find(
      (q) => q.id === id && q.workspace_id === workspaceId
    );
    if (!quote) return null;
    const now = new Date().toISOString();
    quote.archived_at = now;
    quote.updated_at = now;
    this.saveStore();
    this.syncQuotationToSupabase(quote);
    return quote;
  }

  // ===== Durable (Supabase-authoritative) follow-up operations =====
  private static readonly OPEN = ['Scheduled', 'Due', 'Overdue'];
  private static readonly TERMINAL = ['Completed', 'Cancelled', 'Rescheduled'];

  private async strictUpsert(table: string, rows: any, ignoreDuplicates = false) {
    if (!this.supabase) return [];
    await this.ensureWorkspaceInSupabase(DEFAULT_WORKSPACE_ID);
    let lastErr: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data, error } = await this.supabase
        .from(table)
        .upsert(rows, { onConflict: 'id', ignoreDuplicates })
        .select();
      if (!error) return data || [];
      lastErr = error;
    }
    throw new Error(`Supabase write to ${table} failed: ${lastErr?.message || lastErr}`);
  }

  private cleanFollowUpRow(f: FollowUp) {
    return {
      id: f.id,
      workspace_id: f.workspace_id,
      quotation_id: f.quotation_id,
      scheduled_date: f.scheduled_date,
      scheduled_time: f.scheduled_time || '10:30',
      type: f.type || 'Call',
      status: f.status || 'Scheduled',
      notes: f.notes || null,
      completed_at: f.completed_at || null,
      outcome: f.outcome || null,
      created_at: f.created_at,
      updated_at: f.updated_at,
    };
  }

  /** Pull this quotation's rows from Supabase (the source of truth) into the local cache before acting. */
  public async refreshQuotationFromRemote(quotationId: string): Promise<void> {
    if (!this.supabase || !this.isSupabaseConnected) return;
    const [fRes, aRes, qRes] = await Promise.all([
      this.supabase.from('followups').select('*').eq('quotation_id', quotationId),
      this.supabase.from('activities').select('*').eq('quotation_id', quotationId),
      this.supabase.from('quotations').select('*').eq('id', quotationId),
    ]);
    if (fRes.error || aRes.error || qRes.error) {
      throw new Error('Could not read current state from Supabase: ' + (fRes.error || aRes.error || qRes.error)?.message);
    }
    for (const rf of (fRes.data as FollowUp[]) || []) {
      const idx = this.store.followups.findIndex((f) => f.id === rf.id);
      if (idx < 0) {
        this.store.followups.push(rf);
        continue;
      }
      const lf = this.store.followups[idx];
      const remoteTerminal = Database.TERMINAL.includes(rf.status) && Database.OPEN.includes(lf.status);
      if (remoteTerminal || (rf.updated_at || '') >= (lf.updated_at || '')) {
        this.store.followups[idx] = { ...lf, ...rf };
      }
    }
    for (const ra of (aRes.data as Activity[]) || []) {
      if (!this.store.activities.some((a) => a.id === ra.id)) this.store.activities.push(ra);
    }
    const rq = ((qRes.data as Quotation[]) || [])[0];
    if (rq) {
      const idx = this.store.quotations.findIndex((q) => q.id === rq.id);
      if (idx < 0) this.store.quotations.push(rq);
      else if ((rq.updated_at || '') >= (this.store.quotations[idx].updated_at || '')) {
        this.store.quotations[idx] = { ...this.store.quotations[idx], ...rq };
      }
    }
    this.saveStore();
  }

  /**
   * Create a follow-up once. The id is derived from (quote, date, time, type, how many such rows already exist),
   * so concurrent or retried requests on any instance compute the same primary key and collapse into one row.
   */
  public async createFollowUpDurable(
    data: { quotation_id: string; scheduled_date: string; scheduled_time?: string; type?: FollowUpType; notes?: string | null },
    workspaceId = DEFAULT_WORKSPACE_ID
  ): Promise<FollowUp> {
    if (!this.supabase || !this.isSupabaseConnected) return this.createFollowUp(data, workspaceId);
    await this.refreshQuotationFromRemote(data.quotation_id);
    const time = data.scheduled_time || '10:30';
    const type = data.type || 'Call';
    const same = this.store.followups.filter(
      (f) =>
        f.workspace_id === workspaceId &&
        f.quotation_id === data.quotation_id &&
        f.scheduled_date === data.scheduled_date &&
        (f.scheduled_time || '10:30') === time &&
        (f.type || 'Call') === type
    );
    const open = same.find((f) => Database.OPEN.includes(f.status));
    if (open) return open;
    const id = detId('fu', workspaceId, data.quotation_id, data.scheduled_date, time, type, String(same.length));
    this.suppressRemote = true;
    let created: FollowUp;
    try {
      created = this.createFollowUp(data, workspaceId, id);
    } finally {
      this.suppressRemote = false;
    }
    await this.strictUpsert('followups', this.cleanFollowUpRow(created), true);
    const act = this.store.activities.find((a) => a.id === detId(id, 'created'));
    if (act) {
      await this.strictUpsert(
        'activities',
        { id: act.id, workspace_id: act.workspace_id, quotation_id: act.quotation_id || null, activity_type: act.activity_type, description: act.description, metadata: act.metadata || null, created_at: act.created_at },
        true
      );
    }
    // Read back: what Supabase holds is the answer.
    const { data: rb, error } = await this.supabase.from('followups').select('*').eq('id', id);
    if (error || !rb || rb.length === 0) throw new Error('Follow-up was not saved (readback failed)');
    return rb[0] as FollowUp;
  }

  /**
   * Complete a follow-up exactly once. The claim is a conditional UPDATE (only while still open) in Supabase,
   * so two instances or a retry cannot both win. Derived rows (next follow-up, history) use deterministic ids.
   */
  public async completeFollowUpDurable(
    followupId: string,
    data: Parameters<Database['completeFollowUp']>[1],
    workspaceId = DEFAULT_WORKSPACE_ID
  ): Promise<{ completed: FollowUp; nextFollowup: FollowUp | null; alreadyCompleted?: boolean }> {
    if (!this.supabase || !this.isSupabaseConnected) return this.completeFollowUp(followupId, data, workspaceId);

    const { data: pre, error: preErr } = await this.supabase.from('followups').select('*').eq('id', followupId);
    if (preErr) throw new Error('Could not read follow-up from Supabase: ' + preErr.message);
    const remote = (pre as FollowUp[] | null)?.[0];
    if (!remote) throw new Error('Follow-up not found');
    await this.refreshQuotationFromRemote(remote.quotation_id);

    const nextId = detId(followupId, 'next');
    const recent = (iso?: string | null) => !!iso && Date.now() - new Date(iso).getTime() < 10 * 60 * 1000;
    const heal = remote.status === 'Completed' && remote.outcome === data.outcome && recent(remote.completed_at);

    if (remote.status !== 'Completed' || heal) {
      // Compute locally with deterministic ids, without touching the remote from inside.
      const local = this.store.followups.find((f) => f.id === followupId)!;
      const snapshot = JSON.parse(JSON.stringify(local));
      if (heal) local.status = 'Scheduled'; // replay derived rows only; the claim below is skipped
      this.suppressRemote = true;
      let result: { completed: FollowUp; nextFollowup: FollowUp | null };
      try {
        result = this.completeFollowUp(followupId, data, workspaceId);
      } finally {
        this.suppressRemote = false;
      }
      if (heal) Object.assign(local, snapshot);

      let won = heal;
      if (!heal) {
        const c = result.completed;
        const { data: claimed, error } = await this.supabase
          .from('followups')
          .update({ status: 'Completed', outcome: c.outcome || null, notes: c.notes || null, completed_at: c.completed_at || null, updated_at: c.updated_at })
          .eq('id', followupId)
          .in('status', Database.OPEN)
          .select();
        if (error) throw new Error('Supabase write failed: ' + error.message);
        won = !!claimed && claimed.length > 0;
      }

      if (won) {
        const derived: Promise<any>[] = [];
        if (result.nextFollowup) derived.push(this.strictUpsert('followups', this.cleanFollowUpRow(result.nextFollowup), true));
        const quoteId = result.completed.quotation_id;
        const acts = this.store.activities.filter(
          (a) => a.id === detId(followupId, 'completed') || a.id === detId(followupId, 'stage') || a.id === detId(nextId, 'created')
        );
        if (acts.length) {
          derived.push(
            this.strictUpsert(
              'activities',
              acts.map((a) => ({ id: a.id, workspace_id: a.workspace_id, quotation_id: a.quotation_id || null, activity_type: a.activity_type, description: a.description, metadata: a.metadata || null, created_at: a.created_at })),
              true
            )
          );
        }
        const quote = this.store.quotations.find((q) => q.id === quoteId);
        if (quote) derived.push(this.syncQuotationToSupabaseStrict(quote));
        // other open follow-ups of this quote closed by the completion
        const others = this.store.followups.filter(
          (f) => f.quotation_id === quoteId && f.id !== followupId && f.id !== nextId && f.status === 'Completed' && f.completed_at === result.completed.completed_at
        );
        for (const o of others) {
          derived.push(
            Promise.resolve(
              this.supabase
                .from('followups')
                .update({ status: 'Completed', outcome: o.outcome || null, completed_at: o.completed_at || null, updated_at: o.updated_at })
                .eq('id', o.id)
                .in('status', Database.OPEN)
                .select()
            ).then((r: any) => {
              if (r.error) throw new Error('Supabase write failed: ' + r.error.message);
            })
          );
        }
        await Promise.all(derived);
        this.saveStore();
        return { completed: result.completed, nextFollowup: result.nextFollowup };
      }
    }

    // Lost the race, or a plain retry: report what Supabase holds; write nothing.
    await this.refreshQuotationFromRemote(remote.quotation_id);
    const done = this.store.followups.find((f) => f.id === followupId)!;
    const next = this.store.followups.find((f) => f.id === nextId) || null;
    return { completed: done, nextFollowup: next, alreadyCompleted: true };
  }

  private async syncQuotationToSupabaseStrict(q: Quotation) {
    const before = this.suppressRemote;
    this.suppressRemote = false;
    try {
      await this.syncQuotationToSupabase(q);
    } finally {
      this.suppressRemote = before;
    }
  }

  // --- Follow-ups ---
  public cleanUpDuplicateFollowUps(workspaceId = DEFAULT_WORKSPACE_ID) {
    const today = new Date().toISOString().split('T')[0];
    const quoteMap = new Map<string, FollowUp[]>();
    for (const f of this.store.followups) {
      if (f.workspace_id !== workspaceId) continue;
      if (['Scheduled', 'Due', 'Overdue'].includes(f.status)) {
        if (!quoteMap.has(f.quotation_id)) {
          quoteMap.set(f.quotation_id, []);
        }
        quoteMap.get(f.quotation_id)!.push(f);
      }
    }

    let cleaned = false;
    for (const [quoteId, fList] of quoteMap.entries()) {
      const quote = this.store.quotations.find((q) => q.id === quoteId);
      if (
        !quote ||
        quote.archived_at ||
        quote.app_status === 'Won' ||
        quote.app_status === 'Lost' ||
        quote.app_status === 'Cancelled'
      ) {
        for (const f of fList) {
          f.status = 'Completed';
          f.outcome = quote?.app_status === 'Won' ? 'Interested' : 'Not interested';
          f.completed_at = f.completed_at || new Date().toISOString();
          f.updated_at = new Date().toISOString();
          this.syncFollowUpToSupabase(f);
          cleaned = true;
        }
        continue;
      }

      if (fList.length > 1) {
        // Prioritize the follow-up scheduled in the future, then latest updated/created
        fList.sort((a, b) => {
          const aFuture = a.scheduled_date > today ? 1 : 0;
          const bFuture = b.scheduled_date > today ? 1 : 0;
          if (aFuture !== bFuture) return bFuture - aFuture;
          return (b.updated_at || b.created_at || '').localeCompare(a.updated_at || a.created_at || '');
        });

        for (let i = 1; i < fList.length; i++) {
          const oldF = fList[i];
          oldF.status = 'Rescheduled';
          oldF.outcome = 'Other';
          oldF.notes = oldF.notes ? `${oldF.notes} (Superseded by newer schedule)` : 'Superseded by newer schedule';
          oldF.completed_at = oldF.completed_at || new Date().toISOString();
          oldF.updated_at = new Date().toISOString();
          this.syncFollowUpToSupabase(oldF);
          cleaned = true;
        }
      }
    }

    if (cleaned) {
      this.saveStore();
    }
  }

  public getFollowUps(workspaceId = DEFAULT_WORKSPACE_ID): FollowUp[] {
    this.cleanUpDuplicateFollowUps(workspaceId);
    const today = new Date().toISOString().split('T')[0];
    return this.store.followups
      .filter((f) => {
        if (f.workspace_id !== workspaceId) return false;
        const quote = this.store.quotations.find((q) => q.id === f.quotation_id);
        if (
          !quote ||
          quote.archived_at ||
          quote.app_status === 'Won' ||
          quote.app_status === 'Lost' ||
          quote.app_status === 'Cancelled' ||
          isTrialRecord(quote.client_name, quote.contact_number, quote.contact_number_raw)
        ) {
          return false;
        }
        return true;
      })
      .map((f) => {
        let status = f.status;
        if (['Scheduled', 'Due', 'Overdue'].includes(status)) {
          if (f.scheduled_date < today) status = 'Overdue';
          else if (f.scheduled_date === today) status = 'Due';
          else status = 'Scheduled';
        }
        const quote = this.store.quotations.find((q) => q.id === f.quotation_id);
        const calendarEvent = this.getCalendarEventByFollowUpId(f.id, workspaceId);
        return {
          ...f,
          status,
          calendar_event: calendarEvent,
          quotation: quote
            ? {
                client_name: quote.client_name,
                quotation_price: quote.quotation_price,
                pool_type: quote.pool_type,
                pool_dimensions: quote.pool_dimensions,
                contact_number: quote.contact_number,
                temperature: quote.temperature,
                priority: quote.priority,
                app_status: quote.app_status,
                sender_name: quote.sender_name,
                quotation_date: quote.quotation_date,
                location: quote.location || null,
              }
            : undefined,
        };
      })
      .sort((a, b) => {
        const dateA = a.quotation?.quotation_date || '';
        const dateB = b.quotation?.quotation_date || '';
        if (dateA !== dateB) return dateB.localeCompare(dateA);
        return b.scheduled_date.localeCompare(a.scheduled_date);
      });
  }

  public getFollowUpsByQuotationId(quotationId: string, workspaceId = DEFAULT_WORKSPACE_ID): FollowUp[] {
    const quote = this.store.quotations.find((q) => q.id === quotationId);
    if (quote && isTrialRecord(quote.client_name, quote.contact_number, quote.contact_number_raw)) {
      return [];
    }
    const today = new Date().toISOString().split('T')[0];
    return this.store.followups
      .filter((f) => f.workspace_id === workspaceId && f.quotation_id === quotationId)
      .map((f) => {
        let status = f.status;
        if (['Scheduled', 'Due', 'Overdue'].includes(status)) {
          if (f.scheduled_date < today) status = 'Overdue';
          else if (f.scheduled_date === today) status = 'Due';
          else status = 'Scheduled';
        }
        const calendarEvent = this.getCalendarEventByFollowUpId(f.id, workspaceId);
        return { ...f, status, calendar_event: calendarEvent };
      })
      .sort((a, b) => {
        const aActive = ['Scheduled', 'Due', 'Overdue'].includes(a.status);
        const bActive = ['Scheduled', 'Due', 'Overdue'].includes(b.status);
        if (aActive && !bActive) return -1;
        if (!aActive && bActive) return 1;
        return (a.scheduled_date + (a.scheduled_time || '')).localeCompare(b.scheduled_date + (b.scheduled_time || ''));
      });
  }

  public createFollowUp(
    data: {
      quotation_id: string;
      scheduled_date: string;
      scheduled_time?: string;
      type?: FollowUpType;
      notes?: string | null;
    },
    workspaceId = DEFAULT_WORKSPACE_ID,
    fixedId?: string
  ): FollowUp {
    const now = new Date().toISOString();
    const today = now.split('T')[0];
    const scheduledDate = data.scheduled_date;
    // Idempotency: an identical open follow-up (same quote/date/time/type) is returned, never duplicated.
    const dupe = this.store.followups.find(
      (f) =>
        f.workspace_id === workspaceId &&
        f.quotation_id === data.quotation_id &&
        f.scheduled_date === scheduledDate &&
        (f.scheduled_time || '10:30') === (data.scheduled_time || '10:30') &&
        (f.type || 'Call') === (data.type || 'Call') &&
        ['Scheduled', 'Due', 'Overdue'].includes(f.status)
    );
    if (dupe) return dupe;
    const fixed = fixedId ? this.store.followups.find((f) => f.id === fixedId) : undefined;
    if (fixed) return fixed;
    let status: FollowUp['status'] = 'Scheduled';
    if (scheduledDate < today) status = 'Overdue';
    else if (scheduledDate === today) status = 'Due';

    let cleanNotes = data.notes ? data.notes.trim() : null;
    if (cleanNotes) {
      const lower = cleanNotes.toLowerCase();
      if (
        lower === 'initial follow-up for imported quotation' ||
        lower === 'initial follow-up to discuss quote and pool specifications' ||
        lower === 'initial follow-up' ||
        lower === 'batch scheduled follow-up' ||
        lower === 'follow-up date from google sheet' ||
        lower === 'day 3 follow-up' ||
        lower === 'routine follow-up call' ||
        lower === 'none' ||
        lower === 'n/a' ||
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanNotes) ||
        lower.startsWith('quick scheduled') ||
        lower.startsWith('batch scheduled') ||
        lower.startsWith('initial follow-up for') ||
        lower.startsWith('initial follow up for')
      ) {
        cleanNotes = null;
      }
    }

    const followup: FollowUp = {
      id: fixedId || crypto.randomUUID(),
      workspace_id: workspaceId,
      quotation_id: data.quotation_id,
      scheduled_date: scheduledDate,
      scheduled_time: data.scheduled_time || '10:30',
      type: data.type || 'Call',
      status,
      notes: cleanNotes,
      created_at: now,
      updated_at: now,
    };

    this.store.followups.push(followup);
    this.saveStore();
    this.syncFollowUpToSupabase(followup);

    this.addActivity({
      workspace_id: workspaceId,
      quotation_id: followup.quotation_id,
      activity_type: 'followup_created',
      description: `Follow-up scheduled for ${followup.scheduled_date} at ${followup.scheduled_time} (${followup.type})`,
      metadata: { followup_id: followup.id, date: followup.scheduled_date, type: followup.type },
      id: fixedId ? detId(fixedId, 'created') : undefined,
    } as any);

    return followup;
  }

  public completeFollowUp(
    followupId: string,
    data: {
      outcome: FollowUpOutcome;
      notes?: string;
      nextAction?: {
        type: 'tomorrow' | '3_days' | '7_days' | 'custom' | 'none';
        customDate?: string;
        customTime?: string;
        followupType?: FollowUpType;
      };
    },
    workspaceId = DEFAULT_WORKSPACE_ID
  ): { completed: FollowUp; nextFollowup: FollowUp | null } {
    const followup = this.store.followups.find(
      (f) => f.id === followupId && f.workspace_id === workspaceId
    );
    if (!followup) throw new Error('Follow-up not found');

    // Idempotency: a retried/duplicate completion must not add history or schedule another follow-up.
    if (followup.status === 'Completed') {
      return {
        completed: {
          ...followup,
          calendar_event: this.getCalendarEventByFollowUpId(followup.id, workspaceId),
        },
        nextFollowup: null,
      };
    }

    const now = new Date().toISOString();
    followup.status = 'Completed';
    followup.outcome = data.outcome;
    followup.notes = data.notes || followup.notes;
    followup.completed_at = now;
    followup.updated_at = now;

    // Mark any other open follow-ups for this quotation as completed
    this.store.followups.forEach((f) => {
      if (
        f.id !== followup.id &&
        f.quotation_id === followup.quotation_id &&
        ['Scheduled', 'Due', 'Overdue'].includes(f.status)
      ) {
        f.status = 'Completed';
        f.outcome = data.outcome;
        f.completed_at = now;
        f.updated_at = now;
        this.syncFollowUpToSupabase(f);
      }
    });

    this.addActivity({
      workspace_id: workspaceId,
      quotation_id: followup.quotation_id,
      activity_type: 'followup_completed',
      description: `Follow-up completed: ${data.outcome}${data.notes ? ` — "${data.notes}"` : ''}`,
      metadata: {
        followup_id: followup.id,
        outcome: data.outcome,
        notes: data.notes,
      },
      id: detId(followup.id, 'completed'),
    } as any);

    let nextFollowup: FollowUp | null = null;

    if (data.nextAction && data.nextAction.type !== 'none') {
      const targetDate = new Date();
      if (data.nextAction.type === 'tomorrow') {
        targetDate.setDate(targetDate.getDate() + 1);
      } else if (data.nextAction.type === '3_days') {
        targetDate.setDate(targetDate.getDate() + 3);
      } else if (data.nextAction.type === '7_days') {
        targetDate.setDate(targetDate.getDate() + 7);
      } else if (data.nextAction.type === 'custom' && data.nextAction.customDate) {
        const parsed = new Date(data.nextAction.customDate);
        if (!isNaN(parsed.getTime())) {
          targetDate.setTime(parsed.getTime());
        }
      }

      const nextDateStr = targetDate.toISOString().split('T')[0];
      nextFollowup = this.createFollowUp(
        {
          quotation_id: followup.quotation_id,
          scheduled_date: nextDateStr,
          scheduled_time: data.nextAction.customTime || '10:30',
          type: data.nextAction.followupType || followup.type,
          notes: data.notes ? `Follow-up after outcome: ${data.outcome}` : undefined,
        },
        workspaceId,
        detId(followup.id, 'next')
      );
    }

    const quote = this.store.quotations.find((q) => q.id === followup.quotation_id && q.workspace_id === workspaceId);
    if (quote) {
      const oldStatus = quote.app_status;
      const autoStage = this.deriveStageFromOutcome(quote.app_status, data.outcome);
      if (autoStage !== quote.app_status) {
        quote.app_status = autoStage;
        this.addActivity({
          workspace_id: workspaceId,
          quotation_id: quote.id,
          activity_type: 'status_changed',
          description: `Pipeline stage auto-advanced: ${oldStatus} → ${autoStage}`,
          metadata: { old: oldStatus, new: autoStage, trigger: data.outcome },
          id: detId(followup.id, 'stage'),
        } as any);
      }
      if (data.outcome === 'Not interested') {
        quote.temperature = 'cold';
      } else if (data.outcome === 'Interested' || data.outcome === 'Meeting fixed') {
        quote.temperature = 'hot';
      }
      quote.updated_at = now;
      this.syncQuotationToSupabase(quote);
    }

    this.saveStore();
    this.syncFollowUpToSupabase(followup);
    if (nextFollowup) {
      this.syncFollowUpToSupabase(nextFollowup);
    }
    return {
      completed: {
        ...followup,
        calendar_event: this.getCalendarEventByFollowUpId(followup.id, workspaceId),
      },
      nextFollowup: nextFollowup
        ? {
            ...nextFollowup,
            calendar_event: this.getCalendarEventByFollowUpId(nextFollowup.id, workspaceId),
          }
        : null,
    };
  }

  public rescheduleFollowUp(
    followupId: string,
    newDate: string,
    newTime = '10:30',
    notes?: string,
    workspaceId = DEFAULT_WORKSPACE_ID
  ): FollowUp {
    const followup = this.store.followups.find(
      (f) => f.id === followupId && f.workspace_id === workspaceId
    );
    if (!followup) throw new Error('Follow-up not found');

    const originalDate = followup.scheduled_date;
    const originalTime = followup.scheduled_time;
    const now = new Date().toISOString();
    const today = now.split('T')[0];

    let status: FollowUp['status'] = 'Scheduled';
    if (newDate < today) status = 'Overdue';
    else if (newDate === today) status = 'Due';

    followup.scheduled_date = newDate;
    followup.scheduled_time = newTime;
    followup.status = status;
    followup.updated_at = now;
    if (notes) {
      followup.notes = notes;
    }

    // Mark any other open follow-ups for this quotation as superseded
    this.store.followups.forEach((f) => {
      if (
        f.id !== followup.id &&
        f.quotation_id === followup.quotation_id &&
        ['Scheduled', 'Due', 'Overdue'].includes(f.status)
      ) {
        f.status = 'Rescheduled';
        f.outcome = 'Other';
        f.notes = f.notes ? `${f.notes} (Superseded by newer schedule)` : 'Superseded by newer schedule';
        f.completed_at = now;
        f.updated_at = now;
        this.syncFollowUpToSupabase(f);
      }
    });

    this.addActivity({
      workspace_id: workspaceId,
      quotation_id: followup.quotation_id,
      activity_type: 'followup_rescheduled',
      description: `Follow-up rescheduled from ${originalDate} ${originalTime} to ${newDate} ${newTime}`,
      metadata: {
        original_date: originalDate,
        new_date: newDate,
        original_time: originalTime,
        new_time: newTime,
      },
    });

    this.saveStore();
    this.syncFollowUpToSupabase(followup);
    return {
      ...followup,
      calendar_event: this.getCalendarEventByFollowUpId(followup.id, workspaceId),
    };
  }

  public logQuotationAction(
    quotationId: string,
    actionData: {
      type?: FollowUpType;
      outcome?: FollowUpOutcome;
      notes?: string;
      app_status?: AppStatus;
      temperature?: Temperature;
    },
    workspaceId = DEFAULT_WORKSPACE_ID
  ): { followup: FollowUp; quotation: Quotation } {
    const quote = this.store.quotations.find(
      (q) => q.id === quotationId && q.workspace_id === workspaceId
    );
    if (!quote) throw new Error('Quotation not found');

    const now = new Date().toISOString();
    const today = now.split('T')[0];
    const outcome = actionData.outcome || 'Spoke to client';
    const actionType = actionData.type || 'Call';

    const followup: FollowUp = {
      id: crypto.randomUUID(),
      workspace_id: workspaceId,
      quotation_id: quotationId,
      scheduled_date: today,
      scheduled_time: new Date().toTimeString().slice(0, 5) || '10:30',
      type: actionType,
      status: 'Completed',
      outcome,
      notes: actionData.notes || null,
      completed_at: now,
      created_at: now,
      updated_at: now,
    };

    this.store.followups.push(followup);

    const oldStatus = quote.app_status;
    if (actionData.app_status) {
      quote.app_status = actionData.app_status;
    } else {
      quote.app_status = this.deriveStageFromOutcome(quote.app_status, outcome);
    }

    if (outcome === 'Not interested') {
      quote.app_status = 'Lost';
      quote.temperature = 'cold';
    } else if (actionData.temperature) {
      quote.temperature = actionData.temperature;
    } else if (outcome === 'Interested' || outcome === 'Meeting fixed') {
      quote.temperature = 'hot';
    }

    if (actionData.notes && actionData.notes.trim()) {
      const entry = `[${actionType} - ${outcome}]: ${actionData.notes.trim()}`;
      quote.internal_notes = quote.internal_notes ? `${quote.internal_notes}\n${entry}` : entry;
    }
    quote.updated_at = now;

    this.saveStore();
    this.syncFollowUpToSupabase(followup);
    this.syncQuotationToSupabase(quote);

    this.addActivity({
      workspace_id: workspaceId,
      quotation_id: quotationId,
      activity_type: 'followup_completed',
      description: `Action logged: ${actionType} — ${outcome}${actionData.notes ? ` ("${actionData.notes}")` : ''}`,
      metadata: { followup_id: followup.id, type: actionType, outcome, notes: actionData.notes },
    });

    if (quote.app_status !== oldStatus) {
      this.addActivity({
        workspace_id: workspaceId,
        quotation_id: quotationId,
        activity_type: 'status_changed',
        description: `Pipeline stage updated: ${oldStatus} → ${quote.app_status}`,
        metadata: { old: oldStatus, new: quote.app_status },
      });
    }

    return { followup, quotation: quote };
  }

  public cancelFollowUp(followupId: string, workspaceId = DEFAULT_WORKSPACE_ID): FollowUp {
    const followup = this.store.followups.find(
      (f) => f.id === followupId && f.workspace_id === workspaceId
    );
    if (!followup) throw new Error('Follow-up not found');

    followup.status = 'Cancelled';
    followup.updated_at = new Date().toISOString();

    this.addActivity({
      workspace_id: workspaceId,
      quotation_id: followup.quotation_id,
      activity_type: 'followup_cancelled',
      description: `Follow-up cancelled for ${followup.scheduled_date}`,
      metadata: { followup_id: followup.id },
    });

    this.saveStore();
    this.syncFollowUpToSupabase(followup);
    return {
      ...followup,
      calendar_event: this.getCalendarEventByFollowUpId(followup.id, workspaceId),
    };
  }

  public deleteFollowUp(followupId: string, workspaceId = DEFAULT_WORKSPACE_ID): boolean {
    const idx = this.store.followups.findIndex((f) => f.id === followupId && f.workspace_id === workspaceId);
    if (idx !== -1) {
      this.store.followups.splice(idx, 1);
      this.saveStore();
      this.deleteFollowUpFromSupabase(followupId);
      return true;
    }
    return false;
  }

  public deleteQuotation(quotationId: string, workspaceId = DEFAULT_WORKSPACE_ID): boolean {
    const idx = this.store.quotations.findIndex((q) => q.id === quotationId && q.workspace_id === workspaceId);
    if (idx !== -1) {
      this.store.quotations.splice(idx, 1);
      this.store.followups = this.store.followups.filter((f) => f.quotation_id !== quotationId);
      this.store.activities = this.store.activities.filter((a) => a.quotation_id !== quotationId);
      this.saveStore();
      this.deleteQuotationFromSupabase(quotationId);
      return true;
    }
    return false;
  }

  public deleteClient(clientId: string, workspaceId = DEFAULT_WORKSPACE_ID): boolean {
    const idx = this.store.clients.findIndex((c) => c.id === clientId && c.workspace_id === workspaceId);
    if (idx !== -1) {
      this.store.clients.splice(idx, 1);
      this.saveStore();
      return true;
    }
    return false;
  }

  public purgeTrialRecords(workspaceId = DEFAULT_WORKSPACE_ID): { purgedQuotations: number; purgedClients: number } {
    const trialQuoteIds = new Set(
      this.store.quotations
        .filter((q) => q.workspace_id === workspaceId && isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw))
        .map((q) => q.id)
    );
    const trialClientIds = new Set(
      this.store.clients
        .filter((c) => c.workspace_id === workspaceId && isTrialRecord(c.name, c.phone, c.contact_number_raw))
        .map((c) => c.id)
    );

    this.store.quotations = this.store.quotations.filter((q) => !trialQuoteIds.has(q.id));
    this.store.followups = this.store.followups.filter((f) => !trialQuoteIds.has(f.quotation_id));
    this.store.activities = this.store.activities.filter((a) => !a.quotation_id || !trialQuoteIds.has(a.quotation_id));
    this.store.clients = this.store.clients.filter((c) => !trialClientIds.has(c.id));

    this.saveStore();
    return { purgedQuotations: trialQuoteIds.size, purgedClients: trialClientIds.size };
  }

  // --- Activities ---
  public addActivity(activity: Omit<Activity, 'id' | 'created_at'> & { id?: string }): Activity {
    if (activity.id) {
      const existing = this.store.activities.find((x) => x.id === activity.id);
      if (existing) return existing;
    }
    const act: Activity = {
      ...activity,
      id: activity.id || crypto.randomUUID(),
      created_at: new Date().toISOString(),
    };
    this.store.activities.push(act);
    this.saveStore();
    this.syncActivityToSupabase(act);
    return act;
  }

  public getActivitiesByQuotationId(
    quotationId: string,
    workspaceId = DEFAULT_WORKSPACE_ID
  ): Activity[] {
    return this.store.activities
      .filter((a) => a.workspace_id === workspaceId && a.quotation_id === quotationId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  public getAllActivities(workspaceId = DEFAULT_WORKSPACE_ID, limit = 50): Activity[] {
    return this.store.activities
      .filter((a) => a.workspace_id === workspaceId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit);
  }

  public getActivities(
    workspaceId = DEFAULT_WORKSPACE_ID,
    quotationId?: string,
    limit = 50
  ): Activity[] {
    if (quotationId) {
      return this.getActivitiesByQuotationId(quotationId, workspaceId);
    }
    return this.getAllActivities(workspaceId, limit);
  }

  // --- Sync Runs ---
  public createSyncRun(workspaceId = DEFAULT_WORKSPACE_ID): SyncRun {
    const run: SyncRun = {
      id: crypto.randomUUID(),
      workspace_id: workspaceId,
      started_at: new Date().toISOString(),
      rows_found: 0,
      records_created: 0,
      records_updated: 0,
      records_unchanged: 0,
      records_failed: 0,
      status: 'running',
    };
    this.store.sync_runs.unshift(run);
    // Keep max 50 runs in history
    if (this.store.sync_runs.length > 50) {
      this.store.sync_runs = this.store.sync_runs.slice(0, 50);
    }
    this.saveStore();
    return run;
  }

  public updateSyncRun(
    id: string,
    updates: Partial<SyncRun>,
    workspaceId = DEFAULT_WORKSPACE_ID
  ): SyncRun {
    const run = this.store.sync_runs.find(
      (r) => r.id === id && r.workspace_id === workspaceId
    );
    if (!run) throw new Error('Sync run not found');
    Object.assign(run, updates);
    this.saveStore();
    return run;
  }

  public getLatestSyncRun(workspaceId = DEFAULT_WORKSPACE_ID): SyncRun | null {
    return this.store.sync_runs.find((r) => r.workspace_id === workspaceId) || null;
  }

  public getSyncRuns(workspaceId = DEFAULT_WORKSPACE_ID): SyncRun[] {
    return this.store.sync_runs.filter((r) => r.workspace_id === workspaceId);
  }

  public getSyncStatus(workspaceId = DEFAULT_WORKSPACE_ID) {
    const latest = this.getLatestSyncRun(workspaceId);
    const settings = this.getSettings(workspaceId);
    return {
      latestRun: latest,
      status: latest?.status || 'idle',
      lastSyncedAt: latest?.completed_at || latest?.started_at || null,
      autoSyncInterval: settings.auto_sync_interval,
    };
  }

  public getSyncHistory(workspaceId = DEFAULT_WORKSPACE_ID): SyncRun[] {
    return this.getSyncRuns(workspaceId);
  }

  // --- Calendar Events ---
  public getCalendarEvents(workspaceId = DEFAULT_WORKSPACE_ID): CalendarEvent[] {
    return (this.store.calendar_events || []).filter((e) => e.workspace_id === workspaceId);
  }

  public getCalendarEventByFollowUpId(
    followupId: string,
    workspaceId = DEFAULT_WORKSPACE_ID
  ): CalendarEvent | null {
    return (
      (this.store.calendar_events || []).find(
        (e) => e.workspace_id === workspaceId && e.followup_id === followupId
      ) || null
    );
  }

  public upsertCalendarEvent(
    data: {
      followup_id: string;
      provider?: CalendarProvider;
      external_event_id?: string | null;
      calendar_id?: string | null;
      status?: 'active' | 'cancelled' | 'updated';
      start_at: string;
      end_at: string;
      html_link?: string | null;
    },
    workspaceId = DEFAULT_WORKSPACE_ID
  ): CalendarEvent {
    this.store.calendar_events = this.store.calendar_events || [];
    const existingIndex = this.store.calendar_events.findIndex(
      (e) => e.workspace_id === workspaceId && e.followup_id === data.followup_id
    );

    const now = new Date().toISOString();
    if (existingIndex >= 0) {
      const existing = this.store.calendar_events[existingIndex];
      const updated: CalendarEvent = {
        ...existing,
        provider: data.provider || existing.provider,
        external_event_id: data.external_event_id !== undefined ? data.external_event_id : existing.external_event_id,
        calendar_id: data.calendar_id !== undefined ? data.calendar_id : existing.calendar_id,
        status: data.status || 'updated',
        start_at: data.start_at || existing.start_at,
        end_at: data.end_at || existing.end_at,
        html_link: data.html_link !== undefined ? data.html_link : existing.html_link,
        updated_at: now,
      };
      this.store.calendar_events[existingIndex] = updated;
      this.saveStore();
      return updated;
    }

    const newEvent: CalendarEvent = {
      id: crypto.randomUUID(),
      workspace_id: workspaceId,
      followup_id: data.followup_id,
      provider: data.provider || 'google',
      external_event_id: data.external_event_id || null,
      calendar_id: data.calendar_id || 'primary',
      status: data.status || 'active',
      start_at: data.start_at,
      end_at: data.end_at,
      html_link: data.html_link || null,
      created_at: now,
      updated_at: now,
    };
    this.store.calendar_events.push(newEvent);
    this.saveStore();
    return newEvent;
  }

  public deleteCalendarEvent(
    followupId: string,
    workspaceId = DEFAULT_WORKSPACE_ID
  ): boolean {
    if (!this.store.calendar_events) return false;
    const initialLen = this.store.calendar_events.length;
    this.store.calendar_events = this.store.calendar_events.filter(
      (e) => !(e.workspace_id === workspaceId && e.followup_id === followupId)
    );
    if (this.store.calendar_events.length !== initialLen) {
      this.saveStore();
      return true;
    }
    return false;
  }

  // --- Bulk Operations ---
  public bulkAssignFollowUps(
    followupIds: string[],
    senderName: string,
    workspaceId = DEFAULT_WORKSPACE_ID
  ): { updatedCount: number } {
    let count = 0;
    const now = new Date().toISOString();
    for (const fId of followupIds) {
      const followup = this.store.followups.find((f) => f.id === fId && f.workspace_id === workspaceId);
      if (followup) {
        const quotation = this.store.quotations.find((q) => q.id === followup.quotation_id);
        if (quotation) {
          quotation.sender_name = senderName;
          quotation.updated_at = now;
          this.addActivity({
            workspace_id: workspaceId,
            quotation_id: quotation.id,
            activity_type: 'priority_changed',
            description: `Lead re-assigned to ${senderName} in bulk`,
            metadata: { assigned_to: senderName },
          });
          count++;
        }
      }
    }
    if (count > 0) this.saveStore();
    return { updatedCount: count };
  }

  public bulkRescheduleFollowUps(
    followupIds: string[],
    scheduledDate: string,
    notes?: string,
    workspaceId = DEFAULT_WORKSPACE_ID
  ): { updatedCount: number } {
    let count = 0;
    for (const fId of followupIds) {
      try {
        this.rescheduleFollowUp(fId, scheduledDate, '10:30', notes, workspaceId);
        count++;
      } catch (e) {
        console.error(`Failed to bulk reschedule ${fId}:`, e);
      }
    }
    return { updatedCount: count };
  }

  // --- Complete Backup / Export ---
  public getFullBackup(workspaceId = DEFAULT_WORKSPACE_ID) {
    return {
      exported_at: new Date().toISOString(),
      workspace_id: workspaceId,
      quotations: this.store.quotations.filter((q) => q.workspace_id === workspaceId),
      clients: this.store.clients.filter((c) => c.workspace_id === workspaceId),
      followups: this.store.followups.filter((f) => f.workspace_id === workspaceId),
      activities: this.store.activities.filter((a) => a.workspace_id === workspaceId),
      settings: this.getSettings(workspaceId),
      sync_runs: this.store.sync_runs.filter((r) => r.workspace_id === workspaceId),
    };
  }
}

export const db = new Database();
