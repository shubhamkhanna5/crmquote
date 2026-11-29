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
  isSameQuoteDuplicate,
  phonesMatchOrPrefix,
} from './normalizer';

// In serverless environments (like Vercel or AWS Lambda), current working directory is read-only.
// We fallback to /tmp if process.env.VERCEL or process.env.AWS_LAMBDA_FUNCTION_NAME is defined.
const DATA_DIR = process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME
  ? path.join('/tmp', '.data')
  : path.join(process.cwd(), '.data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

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

// Order ids are not stored on quotations, so store-level merges can only compare the terminal outcome
// (source status, else app status). Order-id conflicts are only checkable at sheet-sync time.
function dedupeStatus(q: { source_status?: string | null; app_status?: string | null }): string {
  const t = (v?: string | null) => String(v || '').trim().toUpperCase();
  const ss = t(q.source_status);
  if (ss === 'WON' || ss === 'LOST' || ss === 'CANCELLED' || ss === 'CANCEL') return ss;
  const as = t(q.app_status);
  return as === 'WON' || as === 'LOST' || as === 'CANCELLED' ? as : '';
}

export class Database {
  private store: DBStore;
  private supabase: SupabaseClient | null = null;
  public isSupabaseConnected = false;

  private dataDir = DATA_DIR;
  private dbFile = DB_FILE;
  public keyRole = 'unknown';
  private suppressRemote = false;
  /** Legacy fire-and-forget writers. Permanently off: every remote write goes through crm_apply. */
  private readonly legacyRemoteWrites = false;
  private lastFresh = 0;
  public freshness: { okAt: number; error: string | null } = { okAt: 0, error: null };
  private freshPromise: Promise<any> | null = null;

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

        // NOTE: the former load-time 'same client name + phone' merge was removed. It dropped the loser's
        // follow-ups and activities and ignored price/date. sanitizeInner() below merges only identical
        // quotations (base name + date + price) and re-points history instead of deleting it.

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

  /** Test seam: attach an already-built Supabase-compatible client (used by the end-to-end tests). */
  public useSupabaseClient(client: any) {
    this.supabase = client;
    this.isSupabaseConnected = true;
  }

  public initSupabase(url?: string, key?: string) {
    const supabaseUrl = url || process.env.SUPABASE_URL;
    const supabaseKey = key || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;

    this.keyRole = 'unknown';
    try {
      // Only the non-secret role claim of the JWT is kept (never the key itself).
      const payload = JSON.parse(Buffer.from(String(supabaseKey).split('.')[1] || '', 'base64url').toString('utf8'));
      this.keyRole = String(payload.role || 'unknown');
    } catch { /* not a JWT */ }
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
    if (this.suppressRemote || !this.legacyRemoteWrites) return;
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
    if (this.suppressRemote || !this.legacyRemoteWrites) return;
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.supabase.from('followups').delete().eq('quotation_id', id);
      await this.supabase.from('quotations').delete().eq('id', id);
    } catch (e: any) {
      console.warn('[Supabase deleteQuotation warning]', e?.message || e);
    }
  }

  public async syncFollowUpToSupabase(f: FollowUp) {
    if (this.suppressRemote || !this.legacyRemoteWrites) return;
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
    if (this.suppressRemote || !this.legacyRemoteWrites) return;
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.supabase.from('followups').delete().eq('id', id);
    } catch (e: any) {
      console.warn('[Supabase deleteFollowUp warning]', e?.message || e);
    }
  }

  public async syncClientToSupabase(c: Client) {
    if (this.suppressRemote || !this.legacyRemoteWrites) return;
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
    if (this.suppressRemote || !this.legacyRemoteWrites) return;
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
    // Disabled: pushing a whole (possibly stale) local copy can overwrite newer remote state and re-create deleted rows.
    if (!this.legacyRemoteWrites) return;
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
      const [cRes, qRes, fRes, aRes, ceRes] = await Promise.all([
        this.fetchPaged('clients', workspaceId),
        this.fetchPaged('quotations', workspaceId),
        this.fetchPaged('followups', workspaceId),
        this.fetchPaged('activities', workspaceId),
        this.fetchPaged('calendar_events', workspaceId),
      ]);
      if (ceRes.error) console.warn('[Supabase] calendar_events not loaded:', ceRes.error);
      if (cRes.error || qRes.error || fRes.error || aRes.error) {
        throw new Error('Supabase read failed: ' + (cRes.error || qRes.error || fRes.error || aRes.error));
      }

      if (qRes.data && qRes.data.length > 0) {
        const remoteQuotes = (qRes.data as Quotation[]).filter(
          (q) => !isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw)
        );

        // Supabase is the single source of truth. No local-newer-wins merge by string timestamp (it could pin a stale
        // local value forever, since local copies are no longer pushed) and no local-only quote survives hydration.
        const mergedQuoteMap = new Map<string, Quotation>();
        for (const rq of remoteQuotes) {
          mergedQuoteMap.set(rq.id, { ...rq, source_last_seen_at: (rq as any).source_last_seen_at || rq.source_updated_at || rq.updated_at });
        }
        const mergedQuotes = Array.from(mergedQuoteMap.values());
        const validQuoteIds = new Set(mergedQuotes.map((q) => q.id));

        // Merge clients
        const remoteClients = ((cRes.data as Client[]) || []).filter(
          (c) => !isTrialRecord(c.name, c.phone, c.contact_number_raw)
        );
        const clientMap = new Map<string, Client>();
        for (const rc of remoteClients) clientMap.set(rc.id, rc);

        // Follow-ups and history: Supabase is the single source of truth. Local copies are replaced,
        // never merged, so a stale instance cannot resurrect or overwrite what another instance wrote.
        const remoteFollowups = ((fRes.data as FollowUp[]) || []).filter((f) => validQuoteIds.has(f.quotation_id));
        const followupMap = new Map<string, FollowUp>();
        for (const rf of remoteFollowups) followupMap.set(rf.id, rf);
        const activityMap = new Map<string, Activity>();
        for (const ra of (aRes.data as Activity[]) || []) activityMap.set(ra.id, ra);

        this.store.quotations = mergedQuotes;
        this.store.clients = Array.from(clientMap.values());
        this.store.followups = Array.from(followupMap.values());
        this.store.activities = Array.from(activityMap.values());
        if (!ceRes.error) this.store.calendar_events = ((ceRes.data as any[]) || []).map((r) => this.calFromRemote(r));

        // Deduplicate, repair truncated phones, backfill stages & temperatures
        this.sanitizeAndDeduplicateStore(workspaceId);
        this.saveStore();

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
    // Local view only. This used to write to Supabase (including deleting duplicate quotes, which
    // cascades to their follow-ups) from whichever instance ran it first.
    const prev = this.suppressRemote;
    this.suppressRemote = true;
    try {
      return this.sanitizeInner(workspaceId);
    } finally {
      this.suppressRemote = prev;
    }
  }

  private sanitizeInner(workspaceId = DEFAULT_WORKSPACE_ID): {
    mergedQuotes: number;
    mergedClients: number;
    repairedPhones: number;
  } {
    let changed = false;
    let mergedQuotes = 0;
    let mergedClients = 0;
    let repairedPhones = 0;

    // 1. Collect valid phones per existing client_id relationship.
    //    v6 (final criterion): a truncated/invalid phone is filled only from the SAME client_id (the client row and the
    //    quotes already linked to it), and only when all valid phones recorded for that client_id are one single number.
    //    A name, even an identical one, never links two different client_ids. Otherwise the stored value and raw are kept.
    const phoneDonors = new Map<string, Map<string, { display: string; raw: string }>>();
    const addDonor = (clientId: string | undefined | null, rawPhone: string | undefined | null) => {
      if (!clientId) return;
      const p = normalizePhone(rawPhone);
      if (!isValidPhone(p.normalized)) return;
      if (!phoneDonors.has(clientId)) phoneDonors.set(clientId, new Map());
      const m = phoneDonors.get(clientId)!;
      if (!m.has(p.normalized)) m.set(p.normalized, { display: p.display || p.normalized, raw: p.raw });
    };
    for (const q of this.store.quotations) {
      if (q.workspace_id !== workspaceId) continue;
      addDonor(q.client_id, q.contact_number || q.contact_number_raw);
    }
    for (const c of this.store.clients) {
      if (c.workspace_id !== workspaceId) continue;
      addDonor(c.id, c.phone || c.contact_number_raw);
    }
    const uniqueDonorFor = (clientId?: string | null): { display: string; raw: string } | undefined => {
      const m = clientId ? phoneDonors.get(clientId) : undefined;
      return m && m.size === 1 ? [...m.values()][0] : undefined;
    };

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
        // Never merge rows at store level unless both carry the same non-empty sheet source_id: order id / source identity
        // metadata is not persisted here, so any cross-source or identity-less merge cannot be qualified (sheet-sync stage 1 handles it).
        if (!k.source_id || !q.source_id || k.source_id !== q.source_id) return false;
        return isSameQuoteDuplicate(
          { base, date: q.quotation_date, price: q.quotation_price, status: dedupeStatus(q) },
          { base: normalizeClientBaseName(k.client_name), date: k.quotation_date, price: k.quotation_price, status: dedupeStatus(k) }
        );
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
        // Only a unique same-client_id donor may fill it. Otherwise the stored value (including a truncated
        // raw/display value) is left as it is, never cleared and never taken from a different person.
        const best = uniqueDonorFor(q.client_id);
        if (best && (q.contact_number || '') !== best.display) {
          q.contact_number = best.display;
          q.contact_number_raw = best.raw;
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
        // Unique same-client_id donor only; otherwise leave the stored value untouched (no clearing).
        const best = uniqueDonorFor(c.id);
        if (best && c.phone !== best.display) {
          c.phone = best.display;
          c.contact_number_raw = best.raw;
          changed = true;
        }
      }

      // v5: clients are never merged at load time. The former rule merged on a short normalized name or a
      // loose phone prefix / last-8 match, which attached quotes to a different person's client row in memory
      // (and could be written back on the next quote save). Every client row and every quote client_id stays as stored.
      keptClients.push(c);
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
      let changed = false;
      if (!isValidPhone(client.phone) && safePhone) {
        client.phone = safePhone;
        changed = true;
      }
      if (clientData.contact_number_raw && !client.contact_number_raw) {
        client.contact_number_raw = clientData.contact_number_raw;
        changed = true;
      }
      if (!client.location && clientData.location) {
        client.location = clientData.location;
        changed = true;
      }
      // SAFE-SYNC: a pure match changes nothing, so it must not bump updated_at. The unconditional
      // bump made every sync insert op rewrite the client row, and the next op on the same client
      // then failed its optimistic-concurrency check (phantom "changed by someone else").
      if (!changed) return client;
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
      id: (data as any).id || crypto.randomUUID(),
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

  // ===== Atomic, exactly-once operations (Supabase is the source of truth) =====
  // Every follow-up/history mutation runs as: refresh affected rows from Supabase, compute the change
  // locally, send it as ONE transactional call (crm_apply) keyed by an operation id, then refresh again.
  // The same operation id replayed at any time returns the stored result and writes nothing.

  private async fetchPaged(table: string, workspaceId: string): Promise<{ data: any[]; error: string | null }> {
    const out: any[] = [];
    const size = 1000;
    for (let from = 0; ; from += size) {
      const { data, error } = await this.supabase!
        .from(table)
        .select('*')
        .eq('workspace_id', workspaceId)
        .range(from, from + size - 1);
      if (error) return { data: out, error: error.message || String(error) };
      out.push(...(data || []));
      if (!data || data.length < size) break;
    }
    return { data: out, error: null };
  }

  /** Replace local rows for these quotations with what Supabase holds (remote wins, nothing merged). */
  /** Local CalendarEvent <-> the live calendar_events table. The live table has no calendar_id/html_link columns
   *  (those two cannot be stored there: calendar_id is reconstructed as 'primary', html_link is lost across instances). */
  private calFromRemote(r: any): CalendarEvent {
    return {
      id: r.id,
      workspace_id: r.workspace_id,
      followup_id: r.followup_id,
      provider: (r.external_provider || 'google') as any,
      external_event_id: r.external_event_id ?? null,
      calendar_id: 'primary',
      status: (r.status || 'active') as any,
      start_at: r.start_at,
      end_at: r.end_at,
      html_link: null,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }
  private calToRemote(e: any, isNew: boolean): any {
    const out: any = {};
    for (const [k, v] of Object.entries(e)) {
      if (k === 'provider') out.external_provider = v;
      else if (k === 'calendar_id' || k === 'html_link') continue;
      else out[k] = v;
    }
    if (isNew) {
      const fu = this.store.followups.find((f) => f.id === e.followup_id);
      const q = fu && this.store.quotations.find((x) => x.id === fu.quotation_id);
      out.title = `Follow-up${q ? ': ' + q.client_name : ''}`;
      out.external_provider = out.external_provider || 'google';
    }
    return out;
  }

  /** Read-only self-check used by /api/health: which role the server key has and whether the atomic-save objects exist. */
  public async atomicSaveStatus(): Promise<{ keyRole: string; crmOpsReadable: boolean; error?: string }> {
    if (!this.supabase || !this.isSupabaseConnected) return { keyRole: this.keyRole, crmOpsReadable: false, error: 'supabase not connected' };
    const r = await this.supabase.from('crm_ops').select('op_id').limit(1);
    return { keyRole: this.keyRole, crmOpsReadable: !r.error, error: r.error ? String(r.error.message || r.error.code) : undefined };
  }

  public async refreshScope(quotationIds: string[]): Promise<void> {
    if (!this.supabase || !this.isSupabaseConnected || quotationIds.length === 0) return;
    const ids = Array.from(new Set(quotationIds));
    const [fRes, aRes, qRes] = await Promise.all([
      this.supabase.from('followups').select('*').in('quotation_id', ids),
      this.supabase.from('activities').select('*').in('quotation_id', ids),
      this.supabase.from('quotations').select('*').in('id', ids),
    ]);
    const err = fRes.error || aRes.error || qRes.error;
    if (err) throw new Error('Could not read current state from Supabase: ' + (err.message || err));
    const idset = new Set(ids);
    this.store.followups = this.store.followups.filter((f) => !idset.has(f.quotation_id)).concat((fRes.data as FollowUp[]) || []);
    this.store.activities = this.store.activities.filter((a) => !a.quotation_id || !idset.has(a.quotation_id)).concat((aRes.data as Activity[]) || []);
    for (const rq of (qRes.data as Quotation[]) || []) {
      const i = this.store.quotations.findIndex((q) => q.id === rq.id);
      if (i >= 0) this.store.quotations[i] = { ...this.store.quotations[i], ...rq };
      else this.store.quotations.push(rq);
    }
    const fids = ((fRes.data as FollowUp[]) || []).map((f) => f.id);
    if (fids.length) {
      const cRes2 = await this.supabase.from('calendar_events').select('*').in('followup_id', fids);
      if (cRes2.error) throw new Error('Could not read current state from Supabase: ' + (cRes2.error.message || cRes2.error));
      const fset = new Set(fids);
      this.store.calendar_events = (this.store.calendar_events || [])
        .filter((e) => !fset.has(e.followup_id))
        .concat(((cRes2.data as any[]) || []).map((r) => this.calFromRemote(r)));
    }
    this.saveStore();
  }

  /** Cheap freshness for reads: at most one full pull every few seconds, shared by concurrent requests. */
  public async ensureFresh(workspaceId = DEFAULT_WORKSPACE_ID, maxAgeMs = 4000): Promise<void> {
    if (!this.supabase || !this.isSupabaseConnected) return;
    if (Date.now() - this.lastFresh < maxAgeMs) return;
    if (!this.freshPromise) {
      this.freshPromise = this.hydrateFromSupabase(workspaceId)
        .then((r: any) => {
          this.lastFresh = Date.now();
          this.freshness = { okAt: this.lastFresh, error: null };
        })
        .catch((e: any) => {
          this.freshness = { okAt: this.freshness.okAt, error: String(e?.message || e) };
        })
        .finally(() => {
          this.freshPromise = null;
        });
    }
    await this.freshPromise;
  }

  public async runOp<T>(
    o: { kind: string; opId?: string; intent?: string; workspaceId?: string; quotationIds?: string[]; followupIds?: string[]; guards?: any[] },
    mutate: () => T
  ): Promise<{ applied: boolean; replayed: boolean; conflict?: any; result: T | null }> {
    const ws = o.workspaceId || DEFAULT_WORKSPACE_ID;
    if (!this.supabase || !this.isSupabaseConnected) {
      const r = mutate();
      this.saveStore();
      return { applied: true, replayed: false, result: r };
    }
    const opId = o.opId || 'srv-' + crypto.randomUUID();
    // A known op id replays its stored result without re-running anything (works after deletes, completion, any delay).
    {
      const prior = await this.supabase.from('crm_ops').select('op_id,result,intent_hash').eq('op_id', opId);
      if (prior.error) {
        if (!/crm_ops|does not exist|schema cache/i.test(prior.error.message || '')) {
          throw new Error('Could not read current state from Supabase: ' + (prior.error.message || prior.error));
        }
        throw new Error('CRM atomic save is not installed in the database (crm_ops missing). Nothing was changed.');
      }
      const myHash = o.intent ? crypto.createHash('sha256').update(o.intent).digest('hex') : null;
      if (prior.data && prior.data.length && myHash && prior.data[0].intent_hash && prior.data[0].intent_hash !== myHash) {
        throw new Error('This request id was already used for a different request. Nothing was changed.');
      }
      if (prior.data && prior.data.length) {
        const st: any = prior.data[0].result || {};
        return { applied: !!st.applied, replayed: true, conflict: st.conflict || undefined, result: (st.result ?? null) as T | null };
      }
    }
    const qids = new Set<string>(o.quotationIds || []);
    if (o.followupIds && o.followupIds.length) {
      const { data, error } = await this.supabase.from('followups').select('id,quotation_id').in('id', o.followupIds);
      if (error) throw new Error('Could not read current state from Supabase: ' + (error.message || error));
      for (const r of data || []) qids.add(r.quotation_id);
    }
    await this.refreshScope(Array.from(qids));

    const clone = <X,>(x: X): X => JSON.parse(JSON.stringify(x));
    const before = {
      followups: clone(this.store.followups),
      activities: clone(this.store.activities),
      quotations: clone(this.store.quotations),
      clients: clone(this.store.clients),
      calendar_events: clone(this.store.calendar_events),
    };
    const restore = () => {
      this.store.followups = before.followups;
      this.store.activities = before.activities;
      this.store.quotations = before.quotations;
      this.store.clients = before.clients;
      this.store.calendar_events = before.calendar_events;
    };
    const diff = <R extends { id: string }>(prev: R[], next: R[]) => {
      const pm = new Map(prev.map((r) => [r.id, JSON.stringify(r)]));
      const nm = new Set(next.map((r) => r.id));
      const pr = new Map(prev.map((r) => [r.id, r as any]));
      const sparse = (r: any) => {
        const old = pr.get(r.id);
        if (!old) return r; // new row: full row
        const out: any = { id: r.id };
        for (const k of Object.keys(r)) if (JSON.stringify(r[k]) !== JSON.stringify(old[k])) out[k] = r[k];
        out._update_only = true; // row existed at read time: never insert/resurrect it from a sparse row
        if (old.updated_at) out._expect_updated_at = old.updated_at;
        return out;
      };
      return {
        upsert: next.filter((r) => pm.get(r.id) !== JSON.stringify(r)).map(sparse) as any[],
        removed: prev.filter((r) => !nm.has(r.id)).map((r) => r.id),
      };
    };

    let local: T;
    const prevSuppress = this.suppressRemote;
    this.suppressRemote = true;
    try {
      local = mutate();
    } catch (e) {
      restore();
      throw e;
    } finally {
      this.suppressRemote = prevSuppress;
    }
    const fu = diff(before.followups, this.store.followups);
    const ac = diff(before.activities, this.store.activities);
    const qu = diff(before.quotations, this.store.quotations);
    const cl = diff(before.clients, this.store.clients);
    const ce = diff((before as any).calendar_events || [], (this.store as any).calendar_events || []);
    restore(); // local stays exactly as Supabase had it until the transaction commits

    // SAFE-SYNC: a no-change operation sends nothing. Previously every op fired a crm_apply call even
    // when its diff was empty (e.g. one per unchanged sheet row on every sync).
    const emptyPlan =
      !fu.upsert.length && !fu.removed.length && !ac.upsert.length &&
      !qu.upsert.length && !qu.removed.length && !cl.upsert.length &&
      !ce.upsert.length && !ce.removed.length;
    if (emptyPlan) {
      return { applied: true, replayed: false, result: (local === undefined ? null : local) as T | null };
    }

    const plan = {
      workspace_id: ws,
      guards: o.guards || [],
      followups_upsert: fu.upsert.map((r: any) =>
        (r as any)._update_only === undefined && ['Scheduled', 'Due', 'Overdue'].includes(r.status) ? { ...r, _skip_if_open_like: true } : r
      ),
      followups_delete: fu.removed,
      quotations_delete: qu.removed,
      activities_insert: ac.upsert,
      quotations_upsert: qu.upsert,
      clients_upsert: cl.upsert,
      calendar_events_upsert: ce.upsert.map((r: any) => this.calToRemote(r, r._update_only === undefined)),
      calendar_events_delete: ce.removed,
      intent_hash: o.intent ? crypto.createHash('sha256').update(o.intent).digest('hex') : undefined,
      result: JSON.parse(JSON.stringify(local === undefined ? null : local)),
    };

    let data: any = null;
    let lastErr: any = null;
    for (let attempt = 0; attempt < 3 && !data; attempt++) {
      const r = await this.supabase.rpc('crm_apply', { p_op_id: opId, p_kind: o.kind, p_plan: plan });
      if (r.error) {
        lastErr = r.error;
        if (/crm_stale/.test(r.error.message || '')) throw new Error('This record was changed by someone else a moment ago. Nothing was changed; reload and retry.');
        if (r.error.code === 'PGRST202' || /could not find the function/i.test(r.error.message || '')) {
          throw new Error('CRM atomic save is not installed in the database (crm_apply missing). Nothing was changed.');
        }
        continue;
      }
      data = r.data;
    }
    if (data && data.conflict && data.conflict.guard === 'op_id_reused_with_different_request') throw new Error('This request id was already used for a different request. Nothing was changed.');
    if (!data) throw new Error('Could not save to the database. Nothing was changed: ' + (lastErr?.message || lastErr));

    const touched = new Set(qids);
    for (const row of [...fu.upsert, ...ac.upsert]) if ((row as any).quotation_id) touched.add((row as any).quotation_id);
    for (const q of qu.upsert) touched.add(q.id);
    await this.refreshScope(Array.from(touched));
    // SAFE-SYNC: refreshScope only covers quotations/follow-ups/activities. Client rows committed by
    // this op stayed stale in the local store, so the NEXT op touching the same client failed its
    // _expect_updated_at check (phantom "changed by someone else", e.g. two new sheet quotes sharing
    // one client: the second quote was never imported). Refresh committed client rows too.
    const touchedClientIds = new Set<string>([...cl.upsert.map((r: any) => r.id as string), ...cl.removed]);
    if (touchedClientIds.size) {
      const cRes = await this.supabase.from('clients').select('*').in('id', Array.from(touchedClientIds));
      if (cRes.error) throw new Error('Could not read current state from Supabase: ' + (cRes.error.message || cRes.error));
      this.store.clients = this.store.clients.filter((c) => !touchedClientIds.has(c.id)).concat(((cRes.data as Client[]) || []));
    }
    return { applied: !!data.applied, replayed: !!data.replayed, conflict: data.conflict || undefined, result: (data.result as T) ?? null, skippedFollowups: data.skipped_followups || [] } as any;
  }

  // --- Follow-ups ---
  /** Read-only. Never writes (it used to mutate state and push to Supabase on every GET). */
  public cleanUpDuplicateFollowUps(_workspaceId = DEFAULT_WORKSPACE_ID) {
    return;
  }

  /** The follow-ups to show: one active follow-up per quote (the newest wins), nothing is modified. */
  private activeViewHidden(workspaceId: string): Set<string> {
    const today = new Date().toISOString().split('T')[0];
    const open = new Map<string, FollowUp[]>();
    for (const f of this.store.followups) {
      if (f.workspace_id !== workspaceId || !['Scheduled', 'Due', 'Overdue'].includes(f.status)) continue;
      if (!open.has(f.quotation_id)) open.set(f.quotation_id, []);
      open.get(f.quotation_id)!.push(f);
    }
    const hidden = new Set<string>();
    const ms = (x?: string) => (x ? Date.parse(x) || 0 : 0);
    for (const list of open.values()) {
      if (list.length < 2) continue;
      list.sort((a, b) => {
        const af = a.scheduled_date > today ? 1 : 0;
        const bf = b.scheduled_date > today ? 1 : 0;
        if (af !== bf) return bf - af;
        return ms(b.updated_at || b.created_at) - ms(a.updated_at || a.created_at);
      });
      for (let i = 1; i < list.length; i++) hidden.add(list[i].id);
    }
    return hidden;
  }

  public getAllFollowUpsRaw(workspaceId = DEFAULT_WORKSPACE_ID): FollowUp[] {
    return this.store.followups.filter((f) => f.workspace_id === workspaceId);
  }

  public getFollowUps(workspaceId = DEFAULT_WORKSPACE_ID): FollowUp[] {
    const today = new Date().toISOString().split('T')[0];
    const hidden = this.activeViewHidden(workspaceId);
    return this.store.followups
      .filter((f) => {
        if (f.workspace_id !== workspaceId) return false;
        if (hidden.has(f.id)) return false;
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
    workspaceId = DEFAULT_WORKSPACE_ID
  ): FollowUp {
    const now = new Date().toISOString();
    const today = now.split('T')[0];
    const scheduledDate = data.scheduled_date;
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
      id: crypto.randomUUID(),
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
    });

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
    });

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
        workspaceId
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
        });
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
  public addActivity(activity: Omit<Activity, 'id' | 'created_at'>): Activity {
    const act: Activity = {
      ...activity,
      id: crypto.randomUUID(),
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

  // Durable sync-run receipts. The local store is an ephemeral per-instance JSON file, so on
  // serverless cold starts sync_runs (including skip/conflict receipts) vanish. Each finished run
  // is persisted once through the existing crm_apply RPC as a no-business-write op
  // (kind 'sync.run-summary', deterministic op_id 'sync-run:<run id>' = exactly-once), and status
  // and history read back from crm_ops, falling back to the in-memory store when no receipt exists.
  public async persistSyncRun(run: SyncRun): Promise<SyncRun> {
    let persisted = false;
    let error: string | null = null;
    if (!this.supabase || !this.isSupabaseConnected) {
      error = 'Supabase not connected';
    } else {
      try {
        const r = await this.supabase.rpc('crm_apply', {
          p_op_id: 'sync-run:' + run.id,
          p_kind: 'sync.run-summary',
          p_plan: { workspace_id: run.workspace_id, result: JSON.parse(JSON.stringify(run)) },
        });
        if (r.error) error = r.error.message || String(r.error);
        else persisted = true;
      } catch (e: any) {
        error = e?.message || String(e);
      }
    }
    const flagged: SyncRun = { ...run, history_persisted: persisted, history_error: persisted ? null : error };
    const idx = this.store.sync_runs.findIndex((x) => x.id === run.id && x.workspace_id === run.workspace_id);
    if (idx >= 0) {
      this.store.sync_runs[idx] = flagged;
      this.saveStore();
    }
    if (!persisted) console.error('Sync run receipt NOT persisted (history lost on cold start):', error);
    return flagged;
  }

  private receiptToRun(row: any): SyncRun | null {
    const run = row?.result?.result;
    if (!run || !run.id || !run.started_at) return null;
    return { ...run, history_persisted: true, history_error: null };
  }

  private async getDurableSyncRuns(workspaceId = DEFAULT_WORKSPACE_ID): Promise<SyncRun[]> {
    if (!this.supabase || !this.isSupabaseConnected) return [];
    const { data, error } = await this.supabase
      .from('crm_ops')
      .select('op_id,result,created_at')
      .eq('kind', 'sync.run-summary')
      .eq('workspace_id', workspaceId)
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) throw new Error('Could not read sync history from Supabase: ' + (error.message || error));
    return ((data || []).map((r) => this.receiptToRun(r)).filter(Boolean) as SyncRun[]);
  }

  public async getSyncStatus(workspaceId = DEFAULT_WORKSPACE_ID) {
    const durable = await this.getDurableSyncRuns(workspaceId);
    const latest = durable[0] || this.getLatestSyncRun(workspaceId);
    const settings = this.getSettings(workspaceId);
    return {
      latestRun: latest,
      status: latest?.status || 'idle',
      lastSyncedAt: latest?.completed_at || latest?.started_at || null,
      autoSyncInterval: settings.auto_sync_interval,
    };
  }

  public async getSyncHistory(workspaceId = DEFAULT_WORKSPACE_ID): Promise<SyncRun[]> {
    const durable = await this.getDurableSyncRuns(workspaceId);
    if (durable.length) return durable;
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
