// server/app.ts
import express from "express";
import nodeCrypto from "node:crypto";

// server/db.ts
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { createClient } from "@supabase/supabase-js";

// server/normalizer.ts
function isValidPhone(phone) {
  if (!phone) return false;
  const digits = String(phone).replace(/\D/g, "");
  return digits.length >= 10 && digits.length <= 15;
}
function normalizePhone(raw) {
  let rawStr = String(raw ?? "").trim();
  if (!rawStr) {
    return { raw: "", normalized: "", display: "", digitsOnly: "" };
  }
  if (/^\d+(\.\d+)?[eE]\+?\d+$/.test(rawStr.replace(/\s+/g, ""))) {
    const asNum = Number(rawStr.replace(/\s+/g, ""));
    if (!isNaN(asNum) && isFinite(asNum)) {
      rawStr = Math.round(asNum).toString();
    }
  }
  const parts = rawStr.split(/[\/,;\n|]|\bor\b/i).map((p) => p.trim()).filter(Boolean);
  const candidates = parts.length > 1 ? parts : [rawStr];
  let chosenRaw = rawStr;
  let digits = "";
  for (const part of candidates) {
    const d = part.replace(/\D/g, "");
    if (d.length >= 10 && d.length <= 15) {
      chosenRaw = part;
      digits = d;
      break;
    }
  }
  if (!digits) {
    digits = rawStr.replace(/\D/g, "");
  }
  let normalized = "";
  let digitsOnly = "";
  if (digits.length === 10) {
    normalized = `+91${digits}`;
    digitsOnly = `91${digits}`;
  } else if (digits.length === 11 && digits.startsWith("0")) {
    normalized = `+91${digits.slice(1)}`;
    digitsOnly = `91${digits.slice(1)}`;
  } else if (digits.length === 12 && digits.startsWith("91")) {
    normalized = `+${digits}`;
    digitsOnly = digits;
  } else if (digits.length >= 10 && digits.length <= 15) {
    if (chosenRaw.trim().startsWith("+")) {
      normalized = `+${digits}`;
      digitsOnly = digits;
    } else if (digits.startsWith("00") && digits.length >= 12) {
      normalized = `+${digits.slice(2)}`;
      digitsOnly = digits.slice(2);
    } else {
      const last10 = digits.slice(-10);
      normalized = `+91${last10}`;
      digitsOnly = `91${last10}`;
    }
  } else {
    normalized = "";
    digitsOnly = "";
  }
  let display = normalized;
  if (normalized.startsWith("+91") && normalized.length === 13) {
    display = `+91 ${normalized.slice(3)}`;
  }
  return {
    raw: rawStr,
    normalized,
    display,
    digitsOnly
  };
}
function normalizePrice(raw) {
  if (typeof raw === "number") {
    return isNaN(raw) ? 0 : Math.round(raw);
  }
  const clean = String(raw || "").replace(/[₹,$\s]/g, "").replace(/^rs\.?/i, "").trim();
  const parsed = parseFloat(clean);
  return isNaN(parsed) ? 0 : Math.round(parsed);
}
function formatIndianCurrency(amount) {
  if (isNaN(amount) || amount === null || amount === void 0) return "\u20B90";
  const isNegative = amount < 0;
  const abs = Math.abs(Math.round(amount));
  const s = abs.toString();
  if (s.length <= 3) {
    return `${isNegative ? "-" : ""}\u20B9${s}`;
  }
  const lastThree = s.substring(s.length - 3);
  const otherNumbers = s.substring(0, s.length - 3);
  const formattedOther = otherNumbers.replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return `${isNegative ? "-" : ""}\u20B9${formattedOther},${lastThree}`;
}
function extractNoteFromDateField(raw) {
  if (!raw) return null;
  const str = String(raw).trim();
  if (!str) return null;
  if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T\s].*)?$/.test(str)) return null;
  if (/^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/.test(str)) return null;
  if (/^\d{1,2}[\s-/]+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*[\s,-/]+\d{2,4}$/i.test(
    str
  ) || /^(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*[\s.-]+\d{1,2}(?:st|nd|rd|th)?(?:[\s,-]+\d{2,4})?$/i.test(
    str
  )) {
    return null;
  }
  if (/[a-zA-Z]{3,}/.test(str)) {
    return str;
  }
  return null;
}
function normalizeDate(raw) {
  const parsed = normalizeOptionalDate(raw);
  if (parsed) return parsed;
  return (/* @__PURE__ */ new Date()).toISOString().split("T")[0];
}
function normalizeOptionalDate(raw) {
  if (!raw) return null;
  const str = String(raw).trim();
  if (!str) return null;
  if (extractNoteFromDateField(str)) return null;
  const ymd = str.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (ymd) {
    const year = parseInt(ymd[1], 10);
    const month = parseInt(ymd[2], 10);
    const day = parseInt(ymd[3], 10);
    if (year >= 2e3 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }
  const dmy = str.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (dmy) {
    let day = parseInt(dmy[1], 10);
    let month = parseInt(dmy[2], 10);
    let year = parseInt(dmy[3], 10);
    if (year < 100) year += 2e3;
    if (month > 12 && day <= 12) {
      const temp = day;
      day = month;
      month = temp;
    }
    if (year >= 2e3 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }
  const monthNames = {
    jan: 1,
    feb: 2,
    mar: 3,
    apr: 4,
    may: 5,
    jun: 6,
    jul: 7,
    aug: 8,
    sep: 9,
    sept: 9,
    oct: 10,
    nov: 11,
    dec: 12
  };
  const dMonY = str.match(/^(\d{1,2})[\s-/]+([a-zA-Z]+)[\s,-/]+(\d{2,4})$/);
  if (dMonY) {
    const day = parseInt(dMonY[1], 10);
    const monKey = dMonY[2].toLowerCase().slice(0, 4);
    const month = monthNames[monKey] || monthNames[monKey.slice(0, 3)];
    let year = parseInt(dMonY[3], 10);
    if (year < 100) year += 2e3;
    if (month && day >= 1 && day <= 31 && year >= 2e3 && year <= 2100) {
      return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    const year = parsed.getFullYear();
    if (year >= 2e3 && year <= 2100) {
      return parsed.toISOString().split("T")[0];
    }
  }
  return null;
}
function normalizeClientBaseName(name) {
  if (!name) return "";
  return String(name).toLowerCase().replace(/^(mr\.?|mrs\.?|ms\.?|dr\.?|er\.?|ar\.?|shri|col\.?|colonel)\s+/i, "").replace(/\([^)]*\)/g, " ").replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}
function phonesMatchOrPrefix(phoneA, phoneB) {
  const dA = String(phoneA || "").replace(/\D/g, "");
  const dB = String(phoneB || "").replace(/\D/g, "");
  if (!dA || !dB) return false;
  const cleanA = dA.length === 12 && dA.startsWith("91") ? dA.slice(2) : dA.length === 11 && dA.startsWith("0") ? dA.slice(1) : dA;
  const cleanB = dB.length === 12 && dB.startsWith("91") ? dB.slice(2) : dB.length === 11 && dB.startsWith("0") ? dB.slice(1) : dB;
  if (cleanA === cleanB) return true;
  if (cleanA.length >= 3 && cleanB.length >= 3) {
    if (cleanA.startsWith(cleanB) || cleanB.startsWith(cleanA)) return true;
    if (cleanA.length >= 8 && cleanB.length >= 8 && cleanA.slice(-8) === cleanB.slice(-8)) return true;
  }
  return false;
}
function isTrialRecord(clientName, phone, rawPhone) {
  const nameLower = String(clientName || "").trim().toLowerCase();
  const phoneDigits = String(phone || "").replace(/\D/g, "");
  const rawDigits = String(rawPhone || "").replace(/\D/g, "");
  if (nameLower === "valued client" || nameLower.includes("valued client")) {
    return true;
  }
  if (phoneDigits.includes("9650081896") || rawDigits.includes("9650081896")) {
    return true;
  }
  return false;
}
function normalizeText(raw) {
  if (raw === null || raw === void 0) return "";
  return String(raw).replace(/\s+/g, " ").trim();
}
function computeAgeDays(dateStr) {
  if (!dateStr) return 0;
  const parsed = new Date(dateStr);
  if (isNaN(parsed.getTime())) return 0;
  const now = /* @__PURE__ */ new Date();
  const diffMs = now.getTime() - parsed.getTime();
  return Math.max(0, Math.floor(diffMs / (1e3 * 60 * 60 * 24)));
}
var calculateQuotationAgeDays = computeAgeDays;
function isSameQuoteDuplicate(a, b) {
  if (!a.base || a.base !== b.base) return false;
  if (!a.date || a.date !== b.date) return false;
  if (!(Number(a.price) > 0) || Number(a.price) !== Number(b.price)) return false;
  const terminal = (st) => {
    const u = String(st || "").trim().toUpperCase();
    return u === "WON" || u === "LOST" || u === "CANCELLED" || u === "CANCEL" ? u === "CANCEL" ? "CANCELLED" : u : "";
  };
  if (terminal(a.status) !== terminal(b.status)) return false;
  if (String(a.orderId || "").trim() !== String(b.orderId || "").trim()) return false;
  return true;
}

// server/db.ts
var DATA_DIR = process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME ? path.join("/tmp", ".data") : path.join(process.cwd(), ".data");
var DB_FILE = path.join(DATA_DIR, "db.json");
var DEFAULT_WORKSPACE_ID = "00000000-0000-0000-0000-000000000001";
function dedupeStatus(q) {
  const t = (v) => String(v || "").trim().toUpperCase();
  const ss = t(q.source_status);
  if (ss === "WON" || ss === "LOST" || ss === "CANCELLED" || ss === "CANCEL") return ss;
  const as = t(q.app_status);
  return as === "WON" || as === "LOST" || as === "CANCELLED" ? as : "";
}
var Database = class {
  constructor(opts) {
    this.supabase = null;
    this.isSupabaseConnected = false;
    this.dataDir = DATA_DIR;
    this.dbFile = DB_FILE;
    this.keyRole = "unknown";
    this.suppressRemote = false;
    /** Legacy fire-and-forget writers. Permanently off: every remote write goes through crm_apply. */
    this.legacyRemoteWrites = false;
    this.lastFresh = 0;
    this.freshness = { okAt: 0, error: null };
    this.freshPromise = null;
    if (opts?.dataDir) {
      this.dataDir = opts.dataDir;
      this.dbFile = path.join(opts.dataDir, "db.json");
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
  loadStore() {
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
      if (fs.existsSync(this.dbFile)) {
        const data = fs.readFileSync(this.dbFile, "utf-8");
        const store = JSON.parse(data);
        const trialQuoteIds = new Set(
          (store.quotations || []).filter((q) => isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw)).map((q) => q.id)
        );
        const trialClientIds = new Set(
          (store.clients || []).filter((c) => isTrialRecord(c.name, c.phone, c.contact_number_raw)).map((c) => c.id)
        );
        let storeNeedsSave = false;
        if (trialQuoteIds.size > 0 || trialClientIds.size > 0) {
          store.quotations = (store.quotations || []).filter((q) => !trialQuoteIds.has(q.id));
          store.followups = (store.followups || []).filter((f) => !trialQuoteIds.has(f.quotation_id));
          store.activities = (store.activities || []).filter((a) => !a.quotation_id || !trialQuoteIds.has(a.quotation_id));
          store.clients = (store.clients || []).filter((c) => !trialClientIds.has(c.id));
          storeNeedsSave = true;
        }
        for (const q of store.quotations || []) {
          const s = (q.source_status || "").toUpperCase();
          if (s === "WON" && q.app_status !== "Won") {
            q.app_status = "Won";
            storeNeedsSave = true;
          } else if (s === "LOST" && q.app_status !== "Lost") {
            q.app_status = "Lost";
            storeNeedsSave = true;
          } else if ((s === "CANCELLED" || s === "CANCEL") && q.app_status !== "Cancelled") {
            q.app_status = "Cancelled";
            storeNeedsSave = true;
          }
        }
        if (store.followups && store.followups.length > 0) {
          const initialFollowupLen = store.followups.length;
          const completedByQuote = /* @__PURE__ */ new Map();
          for (const f of store.followups) {
            if (f.status === "Completed") {
              const list = completedByQuote.get(f.quotation_id) || [];
              list.push(f.scheduled_date);
              completedByQuote.set(f.quotation_id, list);
            }
          }
          store.followups = store.followups.filter((f) => {
            if (["Overdue", "Due"].includes(f.status)) {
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
          const PLACEHOLDER_NOTE_SET = /* @__PURE__ */ new Set([
            "initial follow-up for imported quotation",
            "initial follow-up to discuss quote and pool specifications",
            "initial follow-up",
            "batch scheduled follow-up",
            "follow-up date from google sheet",
            "day 3 follow-up",
            "quick scheduled call",
            "quick scheduled whatsapp",
            "quick scheduled email",
            "quick scheduled visit",
            "quick scheduled follow-up",
            "routine follow-up call",
            "routine follow-up",
            "scheduled follow-up",
            "follow-up",
            "followup",
            "none",
            "n/a",
            "null",
            "undefined",
            "-",
            "--",
            "no notes",
            "action taken"
          ]);
          const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          for (const f of store.followups) {
            if (f.notes) {
              const trimmed = f.notes.trim();
              const lower = trimmed.toLowerCase();
              if (PLACEHOLDER_NOTE_SET.has(lower) || UUID_REGEX.test(trimmed) || lower.startsWith("quick scheduled") || lower.startsWith("batch scheduled") || lower.startsWith("initial follow-up for") || lower.startsWith("initial follow up for")) {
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
      console.error("Error loading DB file, initializing fresh store:", e);
    }
    const initial = {
      workspaces: [
        {
          id: DEFAULT_WORKSPACE_ID,
          name: "Main Workspace",
          created_at: (/* @__PURE__ */ new Date()).toISOString(),
          updated_at: (/* @__PURE__ */ new Date()).toISOString()
        }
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
          sheet_id: process.env.GOOGLE_SHEET_ID || "1ReM-fqeHpFqetNa4vPhfDhk4uapexmKKwwZMGPuJR84",
          sheet_gid: process.env.GOOGLE_SHEET_GID || "0",
          auto_sync_interval: "15m",
          followup_days: "3,7,14,21,30",
          default_time: "10:30",
          updated_at: (/* @__PURE__ */ new Date()).toISOString()
        }
      ],
      calendar_events: []
    };
    this.saveStore(initial);
    return initial;
  }
  saveStore(storeToSave) {
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
      fs.writeFileSync(this.dbFile, JSON.stringify(storeToSave || this.store, null, 2), "utf-8");
    } catch (e) {
      console.error("Failed to write database file:", e);
    }
  }
  /** Test seam: attach an already-built Supabase-compatible client (used by the end-to-end tests). */
  useSupabaseClient(client) {
    this.supabase = client;
    this.isSupabaseConnected = true;
  }
  initSupabase(url, key) {
    const supabaseUrl = url || process.env.SUPABASE_URL;
    const supabaseKey = key || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;
    this.keyRole = "unknown";
    try {
      const payload = JSON.parse(Buffer.from(String(supabaseKey).split(".")[1] || "", "base64url").toString("utf8"));
      this.keyRole = String(payload.role || "unknown");
    } catch {
    }
    if (supabaseUrl && supabaseKey && supabaseUrl.startsWith("http")) {
      try {
        this.supabase = createClient(supabaseUrl, supabaseKey, {
          auth: { persistSession: false }
        });
        this.isSupabaseConnected = true;
        console.log("Supabase client initialized with URL:", supabaseUrl);
      } catch (err) {
        console.warn("Failed to initialize Supabase client:", err);
        this.isSupabaseConnected = false;
        this.supabase = null;
      }
    } else {
      this.isSupabaseConnected = false;
      this.supabase = null;
    }
  }
  getSupabaseStatus() {
    return {
      connected: this.isSupabaseConnected,
      url: process.env.SUPABASE_URL || null,
      hasKey: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY)
    };
  }
  async ensureWorkspaceInSupabase(workspaceId = DEFAULT_WORKSPACE_ID) {
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.supabase.from("workspaces").upsert(
        {
          id: workspaceId,
          name: "Main Workspace",
          updated_at: (/* @__PURE__ */ new Date()).toISOString()
        },
        { onConflict: "id" }
      );
    } catch (e) {
      console.warn("[Supabase ensureWorkspace warning]", e);
    }
  }
  async syncQuotationToSupabase(q) {
    if (this.suppressRemote || !this.legacyRemoteWrites) return;
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.ensureWorkspaceInSupabase(q.workspace_id);
      const clean = {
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
        source_status: q.source_status || "SENT",
        temperature: q.temperature || "warm",
        priority: q.priority || "normal",
        app_status: q.app_status || "New",
        source_present: q.source_present ?? true,
        source_updated_at: q.source_updated_at || q.updated_at,
        archived_at: q.archived_at || null,
        internal_notes: q.internal_notes || null,
        created_at: q.created_at,
        updated_at: q.updated_at
      };
      const extended = {
        ...clean,
        source_last_seen_at: q.source_last_seen_at || q.source_updated_at || q.updated_at
      };
      if (q.location) {
        extended.location = q.location;
      }
      let { error } = await this.supabase.from("quotations").upsert(extended, { onConflict: "id" });
      if (error && (error.code === "PGRST204" || error.message?.includes("location") || error.message?.includes("source_last_seen_at") || error.message?.includes("schema cache"))) {
        const retryRes = await this.supabase.from("quotations").upsert(clean, { onConflict: "id" });
        error = retryRes.error;
      }
      if (error) {
        console.warn("[Supabase syncQuotation warning]", error.message || error);
      }
    } catch (e) {
      console.warn("[Supabase syncQuotation warning]", e?.message || e);
    }
  }
  async deleteQuotationFromSupabase(id) {
    if (this.suppressRemote || !this.legacyRemoteWrites) return;
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.supabase.from("followups").delete().eq("quotation_id", id);
      await this.supabase.from("quotations").delete().eq("id", id);
    } catch (e) {
      console.warn("[Supabase deleteQuotation warning]", e?.message || e);
    }
  }
  async syncFollowUpToSupabase(f) {
    if (this.suppressRemote || !this.legacyRemoteWrites) return;
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.ensureWorkspaceInSupabase(f.workspace_id);
      const clean = {
        id: f.id,
        workspace_id: f.workspace_id,
        quotation_id: f.quotation_id,
        scheduled_date: f.scheduled_date,
        scheduled_time: f.scheduled_time || "10:30",
        type: f.type || "Call",
        status: f.status || "Scheduled",
        notes: f.notes || null,
        completed_at: f.completed_at || null,
        outcome: f.outcome || null,
        created_at: f.created_at,
        updated_at: f.updated_at
      };
      const { error } = await this.supabase.from("followups").upsert(clean, { onConflict: "id" });
      if (error) {
        console.warn("[Supabase syncFollowUp warning]", error.message || error);
      }
    } catch (e) {
      console.warn("[Supabase syncFollowUp warning]", e?.message || e);
    }
  }
  async deleteFollowUpFromSupabase(id) {
    if (this.suppressRemote || !this.legacyRemoteWrites) return;
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.supabase.from("followups").delete().eq("id", id);
    } catch (e) {
      console.warn("[Supabase deleteFollowUp warning]", e?.message || e);
    }
  }
  async syncClientToSupabase(c) {
    if (this.suppressRemote || !this.legacyRemoteWrites) return;
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.ensureWorkspaceInSupabase(c.workspace_id);
      const clean = {
        id: c.id,
        workspace_id: c.workspace_id,
        name: c.name,
        phone: c.phone,
        contact_number_raw: c.contact_number_raw || null,
        notes: c.notes || null,
        created_at: c.created_at,
        updated_at: c.updated_at
      };
      let payload = clean;
      if (c.location) {
        payload = { ...clean, location: c.location };
      }
      let { error } = await this.supabase.from("clients").upsert(payload, { onConflict: "id" });
      if (error && (error.code === "PGRST204" || error.message?.includes("location") || error.message?.includes("schema cache"))) {
        const retryRes = await this.supabase.from("clients").upsert(clean, { onConflict: "id" });
        error = retryRes.error;
      }
      if (error) {
        console.warn("[Supabase syncClient warning]", error.message || error);
      }
    } catch (e) {
      console.warn("[Supabase syncClient warning]", e?.message || e);
    }
  }
  async syncActivityToSupabase(a) {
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
        created_at: a.created_at
      };
      const { error } = await this.supabase.from("activities").upsert(clean, { onConflict: "id" });
      if (error) {
        console.warn("[Supabase syncActivity warning]", error.message || error);
      }
    } catch (e) {
      console.warn("[Supabase syncActivity warning]", e?.message || e);
    }
  }
  async syncAllToSupabase(workspaceId = DEFAULT_WORKSPACE_ID) {
    if (!this.legacyRemoteWrites) return;
    if (!this.supabase || !this.isSupabaseConnected) return;
    try {
      await this.ensureWorkspaceInSupabase(workspaceId);
      const clients = this.store.clients.filter((c) => c.workspace_id === workspaceId && !isTrialRecord(c.name, c.phone, c.contact_number_raw)).map((c) => ({
        id: c.id,
        workspace_id: c.workspace_id,
        name: c.name,
        phone: c.phone,
        contact_number_raw: c.contact_number_raw || null,
        location: c.location || null,
        notes: c.notes || null,
        created_at: c.created_at,
        updated_at: c.updated_at
      }));
      if (clients.length > 0) {
        let { error: cErr } = await this.supabase.from("clients").upsert(clients, { onConflict: "id" });
        if (cErr && (cErr.code === "PGRST204" || cErr.message?.includes("location"))) {
          const clientsWithoutLoc = clients.map(({ location: _loc, ...rest }) => rest);
          const retryRes = await this.supabase.from("clients").upsert(clientsWithoutLoc, { onConflict: "id" });
          cErr = retryRes.error;
        }
        if (cErr) {
          console.warn("[Supabase Sync All Clients Warning]", cErr.message || cErr);
        }
      }
      const quotations = this.store.quotations.filter((q) => q.workspace_id === workspaceId && !isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw)).map((q) => ({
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
        source_status: q.source_status || "SENT",
        temperature: q.temperature || "warm",
        priority: q.priority || "normal",
        app_status: q.app_status || "New",
        source_present: q.source_present ?? true,
        source_last_seen_at: q.source_last_seen_at || q.source_updated_at || q.updated_at,
        source_updated_at: q.source_updated_at || q.updated_at,
        archived_at: q.archived_at || null,
        internal_notes: q.internal_notes || null,
        created_at: q.created_at,
        updated_at: q.updated_at
      }));
      if (quotations.length > 0) {
        let { error: qErr } = await this.supabase.from("quotations").upsert(quotations, { onConflict: "id" });
        if (qErr && (qErr.code === "PGRST204" || qErr.message?.includes("location") || qErr.message?.includes("source_last_seen_at"))) {
          const quotationsClean = quotations.map(({ location: _loc, source_last_seen_at: _ls, ...rest }) => rest);
          const retryRes = await this.supabase.from("quotations").upsert(quotationsClean, { onConflict: "id" });
          qErr = retryRes.error;
        }
        if (qErr) {
          console.warn("[Supabase Sync All Quotations Warning]", qErr.message || qErr);
        }
      }
      const validQuoteIds = new Set(quotations.map((q) => q.id));
      const followups = this.store.followups.filter((f) => f.workspace_id === workspaceId && validQuoteIds.has(f.quotation_id)).map((f) => ({
        id: f.id,
        workspace_id: f.workspace_id,
        quotation_id: f.quotation_id,
        scheduled_date: f.scheduled_date,
        scheduled_time: f.scheduled_time || "10:30",
        type: f.type || "Call",
        status: f.status || "Scheduled",
        notes: f.notes || null,
        completed_at: f.completed_at || null,
        outcome: f.outcome || null,
        created_at: f.created_at,
        updated_at: f.updated_at
      }));
      if (followups.length > 0) {
        const { error: fErr } = await this.supabase.from("followups").upsert(followups, { onConflict: "id" });
        if (fErr) {
          console.warn("[Supabase Sync All Followups Warning]", fErr.message || fErr);
        }
      }
      const activities = this.store.activities.filter((a) => a.workspace_id === workspaceId && (!a.quotation_id || validQuoteIds.has(a.quotation_id))).map((a) => ({
        id: a.id,
        workspace_id: a.workspace_id,
        quotation_id: a.quotation_id || null,
        activity_type: a.activity_type,
        description: a.description,
        metadata: a.metadata || null,
        created_at: a.created_at
      }));
      if (activities.length > 0) {
        const { error: aErr } = await this.supabase.from("activities").upsert(activities, { onConflict: "id" });
        if (aErr) {
          console.warn("[Supabase Sync All Activities Warning]", aErr.message || aErr);
        }
      }
      console.log(`[Supabase] Complete sync finished: ${quotations.length} quotes, ${clients.length} clients, ${followups.length} followups, ${activities.length} activities.`);
    } catch (err) {
      console.warn("[Supabase Sync All Warning]", err?.message || err);
    }
  }
  async hydrateFromSupabase(workspaceId = DEFAULT_WORKSPACE_ID) {
    if (!this.supabase || !this.isSupabaseConnected) {
      return false;
    }
    try {
      const [cRes, qRes, fRes, aRes, ceRes] = await Promise.all([
        this.fetchPaged("clients", workspaceId),
        this.fetchPaged("quotations", workspaceId),
        this.fetchPaged("followups", workspaceId),
        this.fetchPaged("activities", workspaceId),
        this.fetchPaged("calendar_events", workspaceId)
      ]);
      if (ceRes.error) console.warn("[Supabase] calendar_events not loaded:", ceRes.error);
      if (cRes.error || qRes.error || fRes.error || aRes.error) {
        throw new Error("Supabase read failed: " + (cRes.error || qRes.error || fRes.error || aRes.error));
      }
      if (qRes.data && qRes.data.length > 0) {
        const remoteQuotes = qRes.data.filter(
          (q) => !isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw)
        );
        const mergedQuoteMap = /* @__PURE__ */ new Map();
        for (const rq of remoteQuotes) {
          mergedQuoteMap.set(rq.id, { ...rq, source_last_seen_at: rq.source_last_seen_at || rq.source_updated_at || rq.updated_at });
        }
        const mergedQuotes = Array.from(mergedQuoteMap.values());
        const validQuoteIds = new Set(mergedQuotes.map((q) => q.id));
        const remoteClients = (cRes.data || []).filter(
          (c) => !isTrialRecord(c.name, c.phone, c.contact_number_raw)
        );
        const clientMap = /* @__PURE__ */ new Map();
        for (const rc of remoteClients) clientMap.set(rc.id, rc);
        const remoteFollowups = (fRes.data || []).filter((f) => validQuoteIds.has(f.quotation_id));
        const followupMap = /* @__PURE__ */ new Map();
        for (const rf of remoteFollowups) followupMap.set(rf.id, rf);
        const activityMap = /* @__PURE__ */ new Map();
        for (const ra of aRes.data || []) activityMap.set(ra.id, ra);
        this.store.quotations = mergedQuotes;
        this.store.clients = Array.from(clientMap.values());
        this.store.followups = Array.from(followupMap.values());
        this.store.activities = Array.from(activityMap.values());
        if (!ceRes.error) this.store.calendar_events = (ceRes.data || []).map((r) => this.calFromRemote(r));
        this.sanitizeAndDeduplicateStore(workspaceId);
        this.saveStore();
        console.log(`[Supabase] Hydrated & merged ${this.store.quotations.length} quotations, ${this.store.clients.length} clients, ${this.store.followups.length} followups, ${this.store.activities.length} activities.`);
        return true;
      } else if (this.store.quotations.length > 0) {
        console.log("[Supabase] Supabase empty; migrating local store to Supabase...");
        this.sanitizeAndDeduplicateStore(workspaceId);
        await this.syncAllToSupabase(workspaceId);
        return true;
      }
    } catch (err) {
      console.warn("[Supabase Hydration Warning]", err?.message || err);
    }
    return false;
  }
  /**
   * Derives the appropriate CRM pipeline stage progression from a logged follow-up outcome.
   */
  deriveStageFromOutcome(currentStatus, outcome) {
    if (!outcome) return currentStatus;
    if (outcome === "Not interested") return "Lost";
    if (currentStatus === "Won") return "Won";
    switch (outcome) {
      case "Interested":
      case "Meeting fixed":
      case "Asked for revision":
      case "Asked for better price":
      case "Sent quotation/specs":
        return "In Discussion";
      case "Waiting for decision":
      case "Call back later":
      case "Decision maker not available":
        return currentStatus === "In Discussion" ? "In Discussion" : "Waiting for Client";
      case "Spoke to client":
      case "No answer":
      case "Other":
        return currentStatus === "New" ? "Active" : currentStatus;
      default:
        return currentStatus === "New" ? "Active" : currentStatus;
    }
  }
  /**
   * Non-destructively deduplicates duplicate quotes & clients (e.g. Inscape Eco Village x6,
   * Raj Palace x4, Harshit Raju x4, Pravin Patel x4), repairs truncated phone numbers,
   * backfills source_last_seen_at, progresses stages for engaged leads, and scores flat temperatures.
   */
  sanitizeAndDeduplicateStore(workspaceId = DEFAULT_WORKSPACE_ID) {
    const prev = this.suppressRemote;
    this.suppressRemote = true;
    try {
      return this.sanitizeInner(workspaceId);
    } finally {
      this.suppressRemote = prev;
    }
  }
  sanitizeInner(workspaceId = DEFAULT_WORKSPACE_ID) {
    let changed = false;
    let mergedQuotes = 0;
    let mergedClients = 0;
    let repairedPhones = 0;
    const phoneDonors = /* @__PURE__ */ new Map();
    const addDonor = (clientId, rawPhone) => {
      if (!clientId) return;
      const p = normalizePhone(rawPhone);
      if (!isValidPhone(p.normalized)) return;
      if (!phoneDonors.has(clientId)) phoneDonors.set(clientId, /* @__PURE__ */ new Map());
      const m = phoneDonors.get(clientId);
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
    const uniqueDonorFor = (clientId) => {
      const m = clientId ? phoneDonors.get(clientId) : void 0;
      return m && m.size === 1 ? [...m.values()][0] : void 0;
    };
    const wsQuotes = this.store.quotations.filter((q) => q.workspace_id === workspaceId);
    const otherQuotes = this.store.quotations.filter((q) => q.workspace_id !== workspaceId);
    const scoreQuotation = (q) => {
      let score = 0;
      if (isValidPhone(q.contact_number)) score += 1e3;
      if (q.app_status && q.app_status !== "New") score += 500;
      const actCount = this.store.activities.filter((a) => a.quotation_id === q.id).length;
      const compCount = this.store.followups.filter((f) => f.quotation_id === q.id && f.status === "Completed").length;
      score += actCount * 50 + compCount * 100;
      if (q.internal_notes && q.internal_notes.trim()) score += 20;
      if (q.location) score += 10;
      return score;
    };
    const keptQuotes = [];
    const duplicateToWinnerId = /* @__PURE__ */ new Map();
    for (const q of wsQuotes) {
      if (isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw)) continue;
      const base = normalizeClientBaseName(q.client_name);
      const dupIdx = keptQuotes.findIndex((k) => {
        if (k.archived_at !== q.archived_at) return false;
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
        if (!isValidPhone(winner.contact_number) && isValidPhone(loser.contact_number)) {
          winner.contact_number = loser.contact_number;
          winner.contact_number_raw = loser.contact_number_raw;
        }
        if (!winner.location && loser.location) winner.location = loser.location;
        if (loser.internal_notes && (!winner.internal_notes || !winner.internal_notes.includes(loser.internal_notes))) {
          winner.internal_notes = winner.internal_notes ? `${winner.internal_notes}
${loser.internal_notes}` : loser.internal_notes;
        }
        duplicateToWinnerId.set(loser.id, winner.id);
        mergedQuotes++;
        changed = true;
      } else {
        keptQuotes.push(q);
      }
    }
    if (duplicateToWinnerId.size > 0) {
      const resolveWinner = (id) => {
        let cur = id;
        const visited = /* @__PURE__ */ new Set();
        while (duplicateToWinnerId.has(cur) && !visited.has(cur)) {
          visited.add(cur);
          cur = duplicateToWinnerId.get(cur);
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
      for (const loserId of duplicateToWinnerId.keys()) {
        this.deleteQuotationFromSupabase(loserId);
      }
      this.store.quotations = [...otherQuotes, ...keptQuotes];
    }
    for (const q of this.store.quotations) {
      if (q.workspace_id !== workspaceId) continue;
      const base = normalizeClientBaseName(q.client_name);
      if (!isValidPhone(q.contact_number)) {
        const best = uniqueDonorFor(q.client_id);
        if (best && (q.contact_number || "") !== best.display) {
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
    const wsClients = this.store.clients.filter((c) => c.workspace_id === workspaceId);
    const otherClients = this.store.clients.filter((c) => c.workspace_id !== workspaceId);
    const keptClients = [];
    const dupClientMap = /* @__PURE__ */ new Map();
    for (const c of wsClients) {
      if (isTrialRecord(c.name, c.phone, c.contact_number_raw)) continue;
      const base = normalizeClientBaseName(c.name);
      if (!isValidPhone(c.phone)) {
        const best = uniqueDonorFor(c.id);
        if (best && c.phone !== best.display) {
          c.phone = best.display;
          c.contact_number_raw = best.raw;
          changed = true;
        }
      }
      keptClients.push(c);
    }
    if (dupClientMap.size > 0) {
      for (const q of this.store.quotations) {
        if (q.workspace_id === workspaceId && q.client_id && dupClientMap.has(q.client_id)) {
          q.client_id = dupClientMap.get(q.client_id);
        }
      }
      this.store.clients = [...otherClients, ...keptClients];
    }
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
    const manuallyTempChangedIds = new Set(
      this.store.activities.filter((a) => a.activity_type === "temperature_changed" && a.quotation_id).map((a) => a.quotation_id)
    );
    const manuallyStageChangedIds = new Set(
      this.store.activities.filter((a) => a.activity_type === "status_changed" && a.quotation_id).map((a) => a.quotation_id)
    );
    const activeWsQuotes = this.store.quotations.filter((q) => q.workspace_id === workspaceId && !q.archived_at);
    const openWsQuotes = activeWsQuotes.filter((q) => !["Won", "Lost", "Cancelled"].includes(q.app_status));
    const warmCount = openWsQuotes.filter((q) => q.temperature === "warm").length;
    const coldCount = openWsQuotes.filter((q) => q.temperature === "cold").length;
    const hotCount = openWsQuotes.filter((q) => q.temperature === "hot").length;
    const needsTempScoring = openWsQuotes.length > 10 && (warmCount / openWsQuotes.length > 0.85 || hotCount === 0 && coldCount / openWsQuotes.length > 0.75);
    const todayStr = (/* @__PURE__ */ new Date()).toISOString().split("T")[0];
    const todayMs = (/* @__PURE__ */ new Date(`${todayStr}T00:00:00Z`)).getTime();
    for (const q of activeWsQuotes) {
      if (q.sender_name && /^[a-z]/.test(q.sender_name.trim())) {
        const normalizedSender = q.sender_name.trim().split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
        if (normalizedSender !== q.sender_name) {
          q.sender_name = normalizedSender;
          changed = true;
        }
      }
      const qFollowups = this.store.followups.filter((f) => f.quotation_id === q.id);
      const completed = qFollowups.filter((f) => f.status === "Completed").sort((a, b) => (b.completed_at || b.updated_at || "").localeCompare(a.completed_at || a.updated_at || ""));
      const activeF = qFollowups.find(
        (f) => f.status === "Scheduled" || f.status === "Due" || f.status === "Overdue"
      );
      let activeFDeltaDays = null;
      if (activeF && /^\d{4}-\d{2}-\d{2}$/.test(activeF.scheduled_date)) {
        const schedMs = (/* @__PURE__ */ new Date(`${activeF.scheduled_date}T00:00:00Z`)).getTime();
        activeFDeltaDays = Math.round((schedMs - todayMs) / (1e3 * 60 * 60 * 24));
      }
      const ageDays = calculateQuotationAgeDays(q.quotation_date);
      if (q.app_status === "New" && !manuallyStageChangedIds.has(q.id)) {
        let nextStage = "New";
        if (completed.length > 0) {
          nextStage = this.deriveStageFromOutcome("New", completed[0].outcome);
        } else if (q.internal_notes && /spoke|called|client|discuss|meeting|visit|confirmed/i.test(q.internal_notes)) {
          nextStage = "In Discussion";
        } else if (activeF && activeFDeltaDays !== null && activeFDeltaDays >= 0) {
          nextStage = "Active";
        } else if (activeF && activeFDeltaDays !== null && activeFDeltaDays < -30) {
          nextStage = "Waiting for Client";
        } else if (activeF && activeFDeltaDays !== null && activeFDeltaDays < 0) {
          nextStage = "Active";
        } else if (ageDays > 21) {
          nextStage = "Waiting for Client";
        }
        if (nextStage !== q.app_status) {
          q.app_status = nextStage;
          changed = true;
        }
      }
      if (needsTempScoring && !manuallyTempChangedIds.has(q.id)) {
        const latestOutcome = completed[0]?.outcome;
        let derived = q.temperature;
        if (q.app_status === "Lost" || q.app_status === "Cancelled" || latestOutcome === "Not interested") {
          derived = "cold";
        } else if (q.app_status === "Won" || q.app_status === "In Discussion" || latestOutcome === "Interested" || latestOutcome === "Meeting fixed" || latestOutcome === "Asked for revision" || latestOutcome === "Asked for better price" || activeFDeltaDays !== null && activeFDeltaDays >= 0 && activeFDeltaDays <= 21 || ageDays <= 21 && (q.quotation_price || 0) >= 1e6 || ageDays <= 10) {
          derived = "hot";
        } else if (ageDays <= 45 || activeFDeltaDays !== null && activeFDeltaDays >= -30 || ageDays <= 65 && (q.quotation_price || 0) >= 12e5) {
          derived = "warm";
        } else {
          derived = "cold";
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
  getSettings(workspaceId = DEFAULT_WORKSPACE_ID) {
    let s = this.store.settings.find((item) => item.workspace_id === workspaceId);
    if (!s) {
      s = {
        id: crypto.randomUUID(),
        workspace_id: workspaceId,
        sheet_id: process.env.GOOGLE_SHEET_ID || "1ReM-fqeHpFqetNa4vPhfDhk4uapexmKKwwZMGPuJR84",
        sheet_gid: process.env.GOOGLE_SHEET_GID || "0",
        auto_sync_interval: "15m",
        followup_days: "3,7,14,21,30",
        default_time: "10:30",
        updated_at: (/* @__PURE__ */ new Date()).toISOString()
      };
      this.store.settings.push(s);
      this.saveStore();
    }
    return s;
  }
  updateSettings(workspaceId = DEFAULT_WORKSPACE_ID, updates) {
    const s = this.getSettings(workspaceId);
    Object.assign(s, updates, { updated_at: (/* @__PURE__ */ new Date()).toISOString() });
    this.saveStore();
    return s;
  }
  // --- Clients ---
  getClients(workspaceId = DEFAULT_WORKSPACE_ID) {
    const clients = this.store.clients.filter(
      (c) => c.workspace_id === workspaceId && !isTrialRecord(c.name, c.phone, c.contact_number_raw)
    );
    return clients.map((client) => {
      const quotes = this.store.quotations.filter(
        (q) => q.client_id === client.id && !q.archived_at
      );
      const activeQuotes = quotes.filter(
        (q) => ["New", "Active", "In Discussion", "Waiting for Client", "On Hold"].includes(q.app_status)
      );
      const totalValue = quotes.reduce((acc, q) => acc + (q.quotation_price || 0), 0);
      return {
        ...client,
        quotations_count: quotes.length,
        active_quotations_count: activeQuotes.length,
        total_quoted_value: totalValue
      };
    }).sort((a, b) => {
      const quotesA = this.store.quotations.filter((q) => q.client_id === a.id);
      const quotesB = this.store.quotations.filter((q) => q.client_id === b.id);
      const latestA = quotesA.reduce((max, q) => q.quotation_date > max ? q.quotation_date : max, "");
      const latestB = quotesB.reduce((max, q) => q.quotation_date > max ? q.quotation_date : max, "");
      if (latestA !== latestB) return latestB.localeCompare(latestA);
      return a.name.localeCompare(b.name);
    });
  }
  getClientById(id, workspaceId = DEFAULT_WORKSPACE_ID) {
    const client = this.store.clients.find(
      (c) => c.id === id && c.workspace_id === workspaceId && !isTrialRecord(c.name, c.phone, c.contact_number_raw)
    );
    if (!client) return null;
    const quotes = this.store.quotations.filter(
      (q) => q.client_id === client.id && !q.archived_at
    );
    const activeQuotes = quotes.filter(
      (q) => ["New", "Active", "In Discussion", "Waiting for Client", "On Hold"].includes(q.app_status)
    );
    const totalValue = quotes.reduce((acc, q) => acc + (q.quotation_price || 0), 0);
    return {
      ...client,
      quotations_count: quotes.length,
      active_quotations_count: activeQuotes.length,
      total_quoted_value: totalValue
    };
  }
  findClientByPhoneOrName(phone, name, workspaceId = DEFAULT_WORKSPACE_ID) {
    if (isValidPhone(phone)) {
      const matchPhone = this.store.clients.find(
        (c) => c.workspace_id === workspaceId && isValidPhone(c.phone) && phonesMatchOrPrefix(c.phone, phone)
      );
      if (matchPhone) return matchPhone;
    }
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
  upsertClient(clientData, workspaceId = DEFAULT_WORKSPACE_ID) {
    let client = this.findClientByPhoneOrName(clientData.phone, clientData.name, workspaceId);
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const safePhone = isValidPhone(clientData.phone) ? clientData.phone : "";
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
        updated_at: now
      };
      this.store.clients.push(client);
    } else {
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
      if (!changed) return client;
      client.updated_at = now;
    }
    this.saveStore();
    this.syncClientToSupabase(client);
    return client;
  }
  updateClientNotes(id, notes, workspaceId = DEFAULT_WORKSPACE_ID) {
    const client = this.store.clients.find((c) => c.id === id && c.workspace_id === workspaceId);
    if (!client) return null;
    client.notes = notes;
    client.updated_at = (/* @__PURE__ */ new Date()).toISOString();
    this.saveStore();
    this.syncClientToSupabase(client);
    return client;
  }
  updateClientLocation(id, location, workspaceId = DEFAULT_WORKSPACE_ID) {
    const client = this.store.clients.find((c) => c.id === id && c.workspace_id === workspaceId);
    if (!client) return null;
    client.location = location;
    client.updated_at = (/* @__PURE__ */ new Date()).toISOString();
    this.saveStore();
    this.syncClientToSupabase(client);
    return client;
  }
  updateClient(id, updates, workspaceId = DEFAULT_WORKSPACE_ID) {
    if (updates.notes !== void 0) {
      this.updateClientNotes(id, updates.notes, workspaceId);
    }
    if (updates.location !== void 0) {
      this.updateClientLocation(id, updates.location, workspaceId);
    }
    return this.getClientById(id, workspaceId);
  }
  // --- Quotations ---
  getQuotations(workspaceId = DEFAULT_WORKSPACE_ID) {
    const today = (/* @__PURE__ */ new Date()).toISOString().split("T")[0];
    const quotes = this.store.quotations.filter(
      (q) => q.workspace_id === workspaceId && !q.archived_at && !isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw)
    ).sort((a, b) => b.quotation_date.localeCompare(a.quotation_date));
    return quotes.map((q) => {
      const followups = this.store.followups.filter((f) => f.quotation_id === q.id && ["Scheduled", "Due", "Overdue"].includes(f.status)).sort((a, b) => (a.scheduled_date + a.scheduled_time).localeCompare(b.scheduled_date + b.scheduled_time));
      const activeFollowups = followups.map((f) => {
        let currentStatus = f.status;
        if (["Scheduled", "Due", "Overdue"].includes(currentStatus)) {
          if (f.scheduled_date < today) currentStatus = "Overdue";
          else if (f.scheduled_date === today) currentStatus = "Due";
          else currentStatus = "Scheduled";
        }
        return { ...f, status: currentStatus };
      });
      const completedFollowups = this.store.followups.filter((f) => f.quotation_id === q.id && f.status === "Completed").sort((a, b) => (b.completed_at || b.updated_at).localeCompare(a.completed_at || a.updated_at));
      const latestCompleted = completedFollowups[0] || null;
      const hasActionTaken = Boolean(
        latestCompleted || q.app_status === "Won" || q.app_status === "Lost" || q.app_status === "Cancelled"
      );
      return {
        ...q,
        age_days: calculateQuotationAgeDays(q.quotation_date),
        next_followup: activeFollowups[0] || null,
        latest_completed_followup: latestCompleted,
        has_action_taken: hasActionTaken
      };
    });
  }
  getQuotationById(id, workspaceId = DEFAULT_WORKSPACE_ID) {
    const q = this.store.quotations.find(
      (item) => item.id === id && item.workspace_id === workspaceId && !isTrialRecord(item.client_name, item.contact_number, item.contact_number_raw)
    );
    if (!q) return null;
    const today = (/* @__PURE__ */ new Date()).toISOString().split("T")[0];
    const followups = this.store.followups.filter((f) => f.quotation_id === q.id && ["Scheduled", "Due", "Overdue"].includes(f.status)).sort((a, b) => (a.scheduled_date + a.scheduled_time).localeCompare(b.scheduled_date + b.scheduled_time));
    const nextFollowup = followups[0] ? {
      ...followups[0],
      status: followups[0].scheduled_date < today ? "Overdue" : followups[0].scheduled_date === today ? "Due" : "Scheduled"
    } : null;
    return {
      ...q,
      age_days: calculateQuotationAgeDays(q.quotation_date),
      next_followup: nextFollowup
    };
  }
  findQuotationBySourceId(sourceId, workspaceId = DEFAULT_WORKSPACE_ID) {
    return this.store.quotations.find(
      (q) => q.workspace_id === workspaceId && q.source_id === sourceId
    ) || null;
  }
  insertQuotation(data, workspaceId = DEFAULT_WORKSPACE_ID) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const newQuote = {
      ...data,
      id: data.id || crypto.randomUUID(),
      workspace_id: workspaceId,
      created_at: now,
      updated_at: now
    };
    this.store.quotations.push(newQuote);
    this.saveStore();
    this.syncQuotationToSupabase(newQuote);
    this.addActivity({
      workspace_id: workspaceId,
      quotation_id: newQuote.id,
      activity_type: "quotation_created",
      description: `Quotation created from Google Sheet for ${newQuote.client_name}`,
      metadata: {
        source_id: newQuote.source_id,
        price: newQuote.quotation_price,
        pool_type: newQuote.pool_type
      }
    });
    return newQuote;
  }
  createDirectQuotation(quoteData, workspaceId = DEFAULT_WORKSPACE_ID) {
    const normPhone = normalizePhone(quoteData.contact_number);
    const clientPhone = normPhone.display || quoteData.contact_number.trim();
    const client = this.upsertClient(
      {
        name: quoteData.client_name.trim(),
        phone: clientPhone,
        contact_number_raw: quoteData.contact_number.trim()
      },
      workspaceId
    );
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const cleanPrice = normalizePrice(quoteData.quotation_price);
    const sourceId = `crm_manual_${Date.now()}_${Math.floor(Math.random() * 1e3)}`;
    const newQuote = {
      id: crypto.randomUUID(),
      workspace_id: workspaceId,
      source_id: sourceId,
      client_id: client.id,
      quotation_date: quoteData.quotation_date || now.split("T")[0],
      client_name: quoteData.client_name.trim(),
      quotation_price: cleanPrice,
      sender_name: quoteData.sender_name?.trim() || "Direct CRM",
      pool_dimensions: quoteData.pool_dimensions?.trim() || "",
      pool_type: quoteData.pool_type?.trim() || "Swimming Pool",
      contact_number: clientPhone,
      contact_number_raw: quoteData.contact_number.trim(),
      source_status: "SENT",
      temperature: quoteData.temperature || "warm",
      priority: quoteData.priority || "normal",
      app_status: quoteData.app_status || "New",
      source_present: false,
      // Direct CRM quotation (not from sheet backend sync)
      source_last_seen_at: now,
      source_updated_at: now,
      internal_notes: quoteData.internal_notes?.trim() || null,
      created_at: now,
      updated_at: now
    };
    this.store.quotations.push(newQuote);
    this.saveStore();
    this.syncQuotationToSupabase(newQuote);
    this.addActivity({
      workspace_id: workspaceId,
      quotation_id: newQuote.id,
      activity_type: "quotation_created",
      description: `Direct quotation created in CRM for ${newQuote.client_name}`,
      metadata: {
        price: newQuote.quotation_price,
        pool_type: newQuote.pool_type,
        pool_dimensions: newQuote.pool_dimensions,
        is_manual: true
      }
    });
    let followup = null;
    if (quoteData.initial_followup && quoteData.initial_followup.scheduled_date) {
      followup = this.createFollowUp(
        {
          quotation_id: newQuote.id,
          scheduled_date: quoteData.initial_followup.scheduled_date,
          scheduled_time: quoteData.initial_followup.scheduled_time || "10:30",
          type: quoteData.initial_followup.type || "Call",
          notes: quoteData.initial_followup.notes ? quoteData.initial_followup.notes.trim() : null
        },
        workspaceId
      );
    }
    return {
      quotation: {
        ...newQuote,
        age_days: calculateQuotationAgeDays(newQuote.quotation_date),
        next_followup: followup
      },
      followup
    };
  }
  updateQuotationSheetFields(id, sheetFields, workspaceId = DEFAULT_WORKSPACE_ID) {
    const quote = this.store.quotations.find(
      (q) => q.id === id && q.workspace_id === workspaceId
    );
    if (!quote) throw new Error("Quotation not found");
    let changed = false;
    const priceChanged = sheetFields.quotation_price !== void 0 && sheetFields.quotation_price !== quote.quotation_price;
    const oldPrice = quote.quotation_price;
    for (const [key, value] of Object.entries(sheetFields)) {
      if (quote[key] !== value) {
        quote[key] = value;
        changed = true;
      }
    }
    if (sheetFields.source_status) {
      const s = sheetFields.source_status.toUpperCase();
      if (s === "WON" && quote.app_status !== "Won") {
        quote.app_status = "Won";
        changed = true;
      } else if (s === "LOST" && quote.app_status !== "Lost") {
        quote.app_status = "Lost";
        changed = true;
      } else if ((s === "CANCELLED" || s === "CANCEL") && quote.app_status !== "Cancelled") {
        quote.app_status = "Cancelled";
        changed = true;
      }
    }
    if (changed) {
      quote.updated_at = (/* @__PURE__ */ new Date()).toISOString();
      this.saveStore();
      this.syncQuotationToSupabase(quote);
      if (priceChanged) {
        this.addActivity({
          workspace_id: workspaceId,
          quotation_id: quote.id,
          activity_type: "quotation_updated",
          description: `Price updated from Google Sheet: \u20B9${oldPrice?.toLocaleString("en-IN")} \u2192 \u20B9${quote.quotation_price.toLocaleString("en-IN")}`,
          metadata: { old_price: oldPrice, new_price: quote.quotation_price }
        });
      }
    }
    return { quotation: quote, changed };
  }
  updateQuotationAppFields(id, updates, workspaceId = DEFAULT_WORKSPACE_ID) {
    const quote = this.store.quotations.find(
      (q) => q.id === id && q.workspace_id === workspaceId
    );
    if (!quote) throw new Error("Quotation not found");
    const now = (/* @__PURE__ */ new Date()).toISOString();
    if (updates.location !== void 0) {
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
        activity_type: "temperature_changed",
        description: `Temperature changed from ${oldTemp} to ${updates.temperature}`,
        metadata: { old: oldTemp, new: updates.temperature }
      });
    }
    if (updates.priority && updates.priority !== quote.priority) {
      const oldPrio = quote.priority;
      quote.priority = updates.priority;
      this.addActivity({
        workspace_id: workspaceId,
        quotation_id: quote.id,
        activity_type: "priority_changed",
        description: `Priority set to ${updates.priority}`,
        metadata: { old: oldPrio, new: updates.priority }
      });
    }
    if (updates.app_status && updates.app_status !== quote.app_status) {
      const oldStatus = quote.app_status;
      quote.app_status = updates.app_status;
      this.addActivity({
        workspace_id: workspaceId,
        quotation_id: quote.id,
        activity_type: "status_changed",
        description: `Status changed from ${oldStatus} to ${updates.app_status}`,
        metadata: { old: oldStatus, new: updates.app_status }
      });
    }
    if (updates.internal_notes !== void 0) {
      quote.internal_notes = updates.internal_notes;
      this.addActivity({
        workspace_id: workspaceId,
        quotation_id: quote.id,
        activity_type: "note_added",
        description: `Internal notes updated`
      });
    }
    quote.updated_at = now;
    this.saveStore();
    this.syncQuotationToSupabase(quote);
    return quote;
  }
  updateQuotation(id, updates, workspaceId = DEFAULT_WORKSPACE_ID) {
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
        internal_notes: updates.internal_notes || void 0,
        location: updates.location
      },
      workspaceId
    );
  }
  archiveQuotation(id, workspaceId = DEFAULT_WORKSPACE_ID) {
    const quote = this.store.quotations.find(
      (q) => q.id === id && q.workspace_id === workspaceId
    );
    if (!quote) return null;
    const now = (/* @__PURE__ */ new Date()).toISOString();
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
  async fetchPaged(table, workspaceId) {
    const out = [];
    const size = 1e3;
    for (let from = 0; ; from += size) {
      const { data, error } = await this.supabase.from(table).select("*").eq("workspace_id", workspaceId).range(from, from + size - 1);
      if (error) return { data: out, error: error.message || String(error) };
      out.push(...data || []);
      if (!data || data.length < size) break;
    }
    return { data: out, error: null };
  }
  /** Replace local rows for these quotations with what Supabase holds (remote wins, nothing merged). */
  /** Local CalendarEvent <-> the live calendar_events table. The live table has no calendar_id/html_link columns
   *  (those two cannot be stored there: calendar_id is reconstructed as 'primary', html_link is lost across instances). */
  calFromRemote(r) {
    return {
      id: r.id,
      workspace_id: r.workspace_id,
      followup_id: r.followup_id,
      provider: r.external_provider || "google",
      external_event_id: r.external_event_id ?? null,
      calendar_id: "primary",
      status: r.status || "active",
      start_at: r.start_at,
      end_at: r.end_at,
      html_link: null,
      created_at: r.created_at,
      updated_at: r.updated_at
    };
  }
  calToRemote(e, isNew) {
    const out = {};
    for (const [k, v] of Object.entries(e)) {
      if (k === "provider") out.external_provider = v;
      else if (k === "calendar_id" || k === "html_link") continue;
      else out[k] = v;
    }
    if (isNew) {
      const fu = this.store.followups.find((f) => f.id === e.followup_id);
      const q = fu && this.store.quotations.find((x) => x.id === fu.quotation_id);
      out.title = `Follow-up${q ? ": " + q.client_name : ""}`;
      out.external_provider = out.external_provider || "google";
    }
    return out;
  }
  /** Read-only self-check used by /api/health: which role the server key has and whether the atomic-save objects exist. */
  async atomicSaveStatus() {
    if (!this.supabase || !this.isSupabaseConnected) return { keyRole: this.keyRole, crmOpsReadable: false, error: "supabase not connected" };
    const r = await this.supabase.from("crm_ops").select("op_id").limit(1);
    return { keyRole: this.keyRole, crmOpsReadable: !r.error, error: r.error ? String(r.error.message || r.error.code) : void 0 };
  }
  async refreshScope(quotationIds) {
    if (!this.supabase || !this.isSupabaseConnected || quotationIds.length === 0) return;
    const ids = Array.from(new Set(quotationIds));
    const [fRes, aRes, qRes] = await Promise.all([
      this.supabase.from("followups").select("*").in("quotation_id", ids),
      this.supabase.from("activities").select("*").in("quotation_id", ids),
      this.supabase.from("quotations").select("*").in("id", ids)
    ]);
    const err = fRes.error || aRes.error || qRes.error;
    if (err) throw new Error("Could not read current state from Supabase: " + (err.message || err));
    const idset = new Set(ids);
    this.store.followups = this.store.followups.filter((f) => !idset.has(f.quotation_id)).concat(fRes.data || []);
    this.store.activities = this.store.activities.filter((a) => !a.quotation_id || !idset.has(a.quotation_id)).concat(aRes.data || []);
    for (const rq of qRes.data || []) {
      const i = this.store.quotations.findIndex((q) => q.id === rq.id);
      if (i >= 0) this.store.quotations[i] = { ...this.store.quotations[i], ...rq };
      else this.store.quotations.push(rq);
    }
    const fids = (fRes.data || []).map((f) => f.id);
    if (fids.length) {
      const cRes2 = await this.supabase.from("calendar_events").select("*").in("followup_id", fids);
      if (cRes2.error) throw new Error("Could not read current state from Supabase: " + (cRes2.error.message || cRes2.error));
      const fset = new Set(fids);
      this.store.calendar_events = (this.store.calendar_events || []).filter((e) => !fset.has(e.followup_id)).concat((cRes2.data || []).map((r) => this.calFromRemote(r)));
    }
    this.saveStore();
  }
  /** Cheap freshness for reads: at most one full pull every few seconds, shared by concurrent requests. */
  async ensureFresh(workspaceId = DEFAULT_WORKSPACE_ID, maxAgeMs = 4e3) {
    if (!this.supabase || !this.isSupabaseConnected) return;
    if (Date.now() - this.lastFresh < maxAgeMs) return;
    if (!this.freshPromise) {
      this.freshPromise = this.hydrateFromSupabase(workspaceId).then((r) => {
        this.lastFresh = Date.now();
        this.freshness = { okAt: this.lastFresh, error: null };
      }).catch((e) => {
        this.freshness = { okAt: this.freshness.okAt, error: String(e?.message || e) };
      }).finally(() => {
        this.freshPromise = null;
      });
    }
    await this.freshPromise;
  }
  async runOp(o, mutate) {
    const ws = o.workspaceId || DEFAULT_WORKSPACE_ID;
    if (!this.supabase || !this.isSupabaseConnected) {
      const r = mutate();
      this.saveStore();
      return { applied: true, replayed: false, result: r };
    }
    const opId = o.opId || "srv-" + crypto.randomUUID();
    {
      const prior = await this.supabase.from("crm_ops").select("op_id,result,intent_hash").eq("op_id", opId);
      if (prior.error) {
        if (!/crm_ops|does not exist|schema cache/i.test(prior.error.message || "")) {
          throw new Error("Could not read current state from Supabase: " + (prior.error.message || prior.error));
        }
        throw new Error("CRM atomic save is not installed in the database (crm_ops missing). Nothing was changed.");
      }
      const myHash = o.intent ? crypto.createHash("sha256").update(o.intent).digest("hex") : null;
      if (prior.data && prior.data.length && myHash && prior.data[0].intent_hash && prior.data[0].intent_hash !== myHash) {
        throw new Error("This request id was already used for a different request. Nothing was changed.");
      }
      if (prior.data && prior.data.length) {
        const st = prior.data[0].result || {};
        return { applied: !!st.applied, replayed: true, conflict: st.conflict || void 0, result: st.result ?? null };
      }
    }
    const qids = new Set(o.quotationIds || []);
    if (o.followupIds && o.followupIds.length) {
      const { data: data2, error } = await this.supabase.from("followups").select("id,quotation_id").in("id", o.followupIds);
      if (error) throw new Error("Could not read current state from Supabase: " + (error.message || error));
      for (const r of data2 || []) qids.add(r.quotation_id);
    }
    await this.refreshScope(Array.from(qids));
    const clone = (x) => JSON.parse(JSON.stringify(x));
    const before = {
      followups: clone(this.store.followups),
      activities: clone(this.store.activities),
      quotations: clone(this.store.quotations),
      clients: clone(this.store.clients),
      calendar_events: clone(this.store.calendar_events)
    };
    const restore = () => {
      this.store.followups = before.followups;
      this.store.activities = before.activities;
      this.store.quotations = before.quotations;
      this.store.clients = before.clients;
      this.store.calendar_events = before.calendar_events;
    };
    const diff = (prev, next) => {
      const pm = new Map(prev.map((r) => [r.id, JSON.stringify(r)]));
      const nm = new Set(next.map((r) => r.id));
      const pr = new Map(prev.map((r) => [r.id, r]));
      const sparse = (r) => {
        const old = pr.get(r.id);
        if (!old) return r;
        const out = { id: r.id };
        for (const k of Object.keys(r)) if (JSON.stringify(r[k]) !== JSON.stringify(old[k])) out[k] = r[k];
        out._update_only = true;
        if (old.updated_at) out._expect_updated_at = old.updated_at;
        return out;
      };
      return {
        upsert: next.filter((r) => pm.get(r.id) !== JSON.stringify(r)).map(sparse),
        removed: prev.filter((r) => !nm.has(r.id)).map((r) => r.id)
      };
    };
    let local;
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
    const ce = diff(before.calendar_events || [], this.store.calendar_events || []);
    restore();
    const emptyPlan = !fu.upsert.length && !fu.removed.length && !ac.upsert.length && !qu.upsert.length && !qu.removed.length && !cl.upsert.length && !ce.upsert.length && !ce.removed.length;
    if (emptyPlan) {
      return { applied: true, replayed: false, result: local === void 0 ? null : local };
    }
    const plan = {
      workspace_id: ws,
      guards: o.guards || [],
      followups_upsert: fu.upsert.map(
        (r) => r._update_only === void 0 && ["Scheduled", "Due", "Overdue"].includes(r.status) ? { ...r, _skip_if_open_like: true } : r
      ),
      followups_delete: fu.removed,
      quotations_delete: qu.removed,
      activities_insert: ac.upsert,
      quotations_upsert: qu.upsert,
      clients_upsert: cl.upsert,
      calendar_events_upsert: ce.upsert.map((r) => this.calToRemote(r, r._update_only === void 0)),
      calendar_events_delete: ce.removed,
      intent_hash: o.intent ? crypto.createHash("sha256").update(o.intent).digest("hex") : void 0,
      result: JSON.parse(JSON.stringify(local === void 0 ? null : local))
    };
    let data = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3 && !data; attempt++) {
      const r = await this.supabase.rpc("crm_apply", { p_op_id: opId, p_kind: o.kind, p_plan: plan });
      if (r.error) {
        lastErr = r.error;
        if (/crm_stale/.test(r.error.message || "")) throw new Error("This record was changed by someone else a moment ago. Nothing was changed; reload and retry.");
        if (r.error.code === "PGRST202" || /could not find the function/i.test(r.error.message || "")) {
          throw new Error("CRM atomic save is not installed in the database (crm_apply missing). Nothing was changed.");
        }
        continue;
      }
      data = r.data;
    }
    if (data && data.conflict && data.conflict.guard === "op_id_reused_with_different_request") throw new Error("This request id was already used for a different request. Nothing was changed.");
    if (!data) throw new Error("Could not save to the database. Nothing was changed: " + (lastErr?.message || lastErr));
    const touched = new Set(qids);
    for (const row of [...fu.upsert, ...ac.upsert]) if (row.quotation_id) touched.add(row.quotation_id);
    for (const q of qu.upsert) touched.add(q.id);
    await this.refreshScope(Array.from(touched));
    const touchedClientIds = /* @__PURE__ */ new Set([...cl.upsert.map((r) => r.id), ...cl.removed]);
    if (touchedClientIds.size) {
      const cRes = await this.supabase.from("clients").select("*").in("id", Array.from(touchedClientIds));
      if (cRes.error) throw new Error("Could not read current state from Supabase: " + (cRes.error.message || cRes.error));
      this.store.clients = this.store.clients.filter((c) => !touchedClientIds.has(c.id)).concat(cRes.data || []);
    }
    return { applied: !!data.applied, replayed: !!data.replayed, conflict: data.conflict || void 0, result: data.result ?? null, skippedFollowups: data.skipped_followups || [] };
  }
  // --- Follow-ups ---
  /** Read-only. Never writes (it used to mutate state and push to Supabase on every GET). */
  cleanUpDuplicateFollowUps(_workspaceId = DEFAULT_WORKSPACE_ID) {
    return;
  }
  /** The follow-ups to show: one active follow-up per quote (the newest wins), nothing is modified. */
  activeViewHidden(workspaceId) {
    const today = (/* @__PURE__ */ new Date()).toISOString().split("T")[0];
    const open = /* @__PURE__ */ new Map();
    for (const f of this.store.followups) {
      if (f.workspace_id !== workspaceId || !["Scheduled", "Due", "Overdue"].includes(f.status)) continue;
      if (!open.has(f.quotation_id)) open.set(f.quotation_id, []);
      open.get(f.quotation_id).push(f);
    }
    const hidden = /* @__PURE__ */ new Set();
    const ms = (x) => x ? Date.parse(x) || 0 : 0;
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
  getAllFollowUpsRaw(workspaceId = DEFAULT_WORKSPACE_ID) {
    return this.store.followups.filter((f) => f.workspace_id === workspaceId);
  }
  getFollowUps(workspaceId = DEFAULT_WORKSPACE_ID) {
    const today = (/* @__PURE__ */ new Date()).toISOString().split("T")[0];
    const hidden = this.activeViewHidden(workspaceId);
    return this.store.followups.filter((f) => {
      if (f.workspace_id !== workspaceId) return false;
      if (hidden.has(f.id)) return false;
      const quote = this.store.quotations.find((q) => q.id === f.quotation_id);
      if (!quote || quote.archived_at || quote.app_status === "Won" || quote.app_status === "Lost" || quote.app_status === "Cancelled" || isTrialRecord(quote.client_name, quote.contact_number, quote.contact_number_raw)) {
        return false;
      }
      return true;
    }).map((f) => {
      let status = f.status;
      if (["Scheduled", "Due", "Overdue"].includes(status)) {
        if (f.scheduled_date < today) status = "Overdue";
        else if (f.scheduled_date === today) status = "Due";
        else status = "Scheduled";
      }
      const quote = this.store.quotations.find((q) => q.id === f.quotation_id);
      const calendarEvent = this.getCalendarEventByFollowUpId(f.id, workspaceId);
      return {
        ...f,
        status,
        calendar_event: calendarEvent,
        quotation: quote ? {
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
          location: quote.location || null
        } : void 0
      };
    }).sort((a, b) => {
      const dateA = a.quotation?.quotation_date || "";
      const dateB = b.quotation?.quotation_date || "";
      if (dateA !== dateB) return dateB.localeCompare(dateA);
      return b.scheduled_date.localeCompare(a.scheduled_date);
    });
  }
  getFollowUpsByQuotationId(quotationId, workspaceId = DEFAULT_WORKSPACE_ID) {
    const quote = this.store.quotations.find((q) => q.id === quotationId);
    if (quote && isTrialRecord(quote.client_name, quote.contact_number, quote.contact_number_raw)) {
      return [];
    }
    const today = (/* @__PURE__ */ new Date()).toISOString().split("T")[0];
    return this.store.followups.filter((f) => f.workspace_id === workspaceId && f.quotation_id === quotationId).map((f) => {
      let status = f.status;
      if (["Scheduled", "Due", "Overdue"].includes(status)) {
        if (f.scheduled_date < today) status = "Overdue";
        else if (f.scheduled_date === today) status = "Due";
        else status = "Scheduled";
      }
      const calendarEvent = this.getCalendarEventByFollowUpId(f.id, workspaceId);
      return { ...f, status, calendar_event: calendarEvent };
    }).sort((a, b) => {
      const aActive = ["Scheduled", "Due", "Overdue"].includes(a.status);
      const bActive = ["Scheduled", "Due", "Overdue"].includes(b.status);
      if (aActive && !bActive) return -1;
      if (!aActive && bActive) return 1;
      return (a.scheduled_date + (a.scheduled_time || "")).localeCompare(b.scheduled_date + (b.scheduled_time || ""));
    });
  }
  createFollowUp(data, workspaceId = DEFAULT_WORKSPACE_ID) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const today = now.split("T")[0];
    const scheduledDate = data.scheduled_date;
    let status = "Scheduled";
    if (scheduledDate < today) status = "Overdue";
    else if (scheduledDate === today) status = "Due";
    let cleanNotes = data.notes ? data.notes.trim() : null;
    if (cleanNotes) {
      const lower = cleanNotes.toLowerCase();
      if (lower === "initial follow-up for imported quotation" || lower === "initial follow-up to discuss quote and pool specifications" || lower === "initial follow-up" || lower === "batch scheduled follow-up" || lower === "follow-up date from google sheet" || lower === "day 3 follow-up" || lower === "routine follow-up call" || lower === "none" || lower === "n/a" || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanNotes) || lower.startsWith("quick scheduled") || lower.startsWith("batch scheduled") || lower.startsWith("initial follow-up for") || lower.startsWith("initial follow up for")) {
        cleanNotes = null;
      }
    }
    const followup = {
      id: crypto.randomUUID(),
      workspace_id: workspaceId,
      quotation_id: data.quotation_id,
      scheduled_date: scheduledDate,
      scheduled_time: data.scheduled_time || "10:30",
      type: data.type || "Call",
      status,
      notes: cleanNotes,
      created_at: now,
      updated_at: now
    };
    this.store.followups.push(followup);
    this.saveStore();
    this.syncFollowUpToSupabase(followup);
    this.addActivity({
      workspace_id: workspaceId,
      quotation_id: followup.quotation_id,
      activity_type: "followup_created",
      description: `Follow-up scheduled for ${followup.scheduled_date} at ${followup.scheduled_time} (${followup.type})`,
      metadata: { followup_id: followup.id, date: followup.scheduled_date, type: followup.type }
    });
    return followup;
  }
  completeFollowUp(followupId, data, workspaceId = DEFAULT_WORKSPACE_ID) {
    const followup = this.store.followups.find(
      (f) => f.id === followupId && f.workspace_id === workspaceId
    );
    if (!followup) throw new Error("Follow-up not found");
    const now = (/* @__PURE__ */ new Date()).toISOString();
    followup.status = "Completed";
    followup.outcome = data.outcome;
    followup.notes = data.notes || followup.notes;
    followup.completed_at = now;
    followup.updated_at = now;
    this.store.followups.forEach((f) => {
      if (f.id !== followup.id && f.quotation_id === followup.quotation_id && ["Scheduled", "Due", "Overdue"].includes(f.status)) {
        f.status = "Completed";
        f.outcome = data.outcome;
        f.completed_at = now;
        f.updated_at = now;
        this.syncFollowUpToSupabase(f);
      }
    });
    this.addActivity({
      workspace_id: workspaceId,
      quotation_id: followup.quotation_id,
      activity_type: "followup_completed",
      description: `Follow-up completed: ${data.outcome}${data.notes ? ` \u2014 "${data.notes}"` : ""}`,
      metadata: {
        followup_id: followup.id,
        outcome: data.outcome,
        notes: data.notes
      }
    });
    let nextFollowup = null;
    if (data.nextAction && data.nextAction.type !== "none") {
      const targetDate = /* @__PURE__ */ new Date();
      if (data.nextAction.type === "tomorrow") {
        targetDate.setDate(targetDate.getDate() + 1);
      } else if (data.nextAction.type === "3_days") {
        targetDate.setDate(targetDate.getDate() + 3);
      } else if (data.nextAction.type === "7_days") {
        targetDate.setDate(targetDate.getDate() + 7);
      } else if (data.nextAction.type === "custom" && data.nextAction.customDate) {
        const parsed = new Date(data.nextAction.customDate);
        if (!isNaN(parsed.getTime())) {
          targetDate.setTime(parsed.getTime());
        }
      }
      const nextDateStr = targetDate.toISOString().split("T")[0];
      nextFollowup = this.createFollowUp(
        {
          quotation_id: followup.quotation_id,
          scheduled_date: nextDateStr,
          scheduled_time: data.nextAction.customTime || "10:30",
          type: data.nextAction.followupType || followup.type,
          notes: data.notes ? `Follow-up after outcome: ${data.outcome}` : void 0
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
          activity_type: "status_changed",
          description: `Pipeline stage auto-advanced: ${oldStatus} \u2192 ${autoStage}`,
          metadata: { old: oldStatus, new: autoStage, trigger: data.outcome }
        });
      }
      if (data.outcome === "Not interested") {
        quote.temperature = "cold";
      } else if (data.outcome === "Interested" || data.outcome === "Meeting fixed") {
        quote.temperature = "hot";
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
        calendar_event: this.getCalendarEventByFollowUpId(followup.id, workspaceId)
      },
      nextFollowup: nextFollowup ? {
        ...nextFollowup,
        calendar_event: this.getCalendarEventByFollowUpId(nextFollowup.id, workspaceId)
      } : null
    };
  }
  rescheduleFollowUp(followupId, newDate, newTime = "10:30", notes, workspaceId = DEFAULT_WORKSPACE_ID) {
    const followup = this.store.followups.find(
      (f) => f.id === followupId && f.workspace_id === workspaceId
    );
    if (!followup) throw new Error("Follow-up not found");
    const originalDate = followup.scheduled_date;
    const originalTime = followup.scheduled_time;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const today = now.split("T")[0];
    let status = "Scheduled";
    if (newDate < today) status = "Overdue";
    else if (newDate === today) status = "Due";
    followup.scheduled_date = newDate;
    followup.scheduled_time = newTime;
    followup.status = status;
    followup.updated_at = now;
    if (notes) {
      followup.notes = notes;
    }
    this.store.followups.forEach((f) => {
      if (f.id !== followup.id && f.quotation_id === followup.quotation_id && ["Scheduled", "Due", "Overdue"].includes(f.status)) {
        f.status = "Rescheduled";
        f.outcome = "Other";
        f.notes = f.notes ? `${f.notes} (Superseded by newer schedule)` : "Superseded by newer schedule";
        f.completed_at = now;
        f.updated_at = now;
        this.syncFollowUpToSupabase(f);
      }
    });
    this.addActivity({
      workspace_id: workspaceId,
      quotation_id: followup.quotation_id,
      activity_type: "followup_rescheduled",
      description: `Follow-up rescheduled from ${originalDate} ${originalTime} to ${newDate} ${newTime}`,
      metadata: {
        original_date: originalDate,
        new_date: newDate,
        original_time: originalTime,
        new_time: newTime
      }
    });
    this.saveStore();
    this.syncFollowUpToSupabase(followup);
    return {
      ...followup,
      calendar_event: this.getCalendarEventByFollowUpId(followup.id, workspaceId)
    };
  }
  logQuotationAction(quotationId, actionData, workspaceId = DEFAULT_WORKSPACE_ID) {
    const quote = this.store.quotations.find(
      (q) => q.id === quotationId && q.workspace_id === workspaceId
    );
    if (!quote) throw new Error("Quotation not found");
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const today = now.split("T")[0];
    const outcome = actionData.outcome || "Spoke to client";
    const actionType = actionData.type || "Call";
    const followup = {
      id: crypto.randomUUID(),
      workspace_id: workspaceId,
      quotation_id: quotationId,
      scheduled_date: today,
      scheduled_time: (/* @__PURE__ */ new Date()).toTimeString().slice(0, 5) || "10:30",
      type: actionType,
      status: "Completed",
      outcome,
      notes: actionData.notes || null,
      completed_at: now,
      created_at: now,
      updated_at: now
    };
    this.store.followups.push(followup);
    const oldStatus = quote.app_status;
    if (actionData.app_status) {
      quote.app_status = actionData.app_status;
    } else {
      quote.app_status = this.deriveStageFromOutcome(quote.app_status, outcome);
    }
    if (outcome === "Not interested") {
      quote.app_status = "Lost";
      quote.temperature = "cold";
    } else if (actionData.temperature) {
      quote.temperature = actionData.temperature;
    } else if (outcome === "Interested" || outcome === "Meeting fixed") {
      quote.temperature = "hot";
    }
    if (actionData.notes && actionData.notes.trim()) {
      const entry = `[${actionType} - ${outcome}]: ${actionData.notes.trim()}`;
      quote.internal_notes = quote.internal_notes ? `${quote.internal_notes}
${entry}` : entry;
    }
    quote.updated_at = now;
    this.saveStore();
    this.syncFollowUpToSupabase(followup);
    this.syncQuotationToSupabase(quote);
    this.addActivity({
      workspace_id: workspaceId,
      quotation_id: quotationId,
      activity_type: "followup_completed",
      description: `Action logged: ${actionType} \u2014 ${outcome}${actionData.notes ? ` ("${actionData.notes}")` : ""}`,
      metadata: { followup_id: followup.id, type: actionType, outcome, notes: actionData.notes }
    });
    if (quote.app_status !== oldStatus) {
      this.addActivity({
        workspace_id: workspaceId,
        quotation_id: quotationId,
        activity_type: "status_changed",
        description: `Pipeline stage updated: ${oldStatus} \u2192 ${quote.app_status}`,
        metadata: { old: oldStatus, new: quote.app_status }
      });
    }
    return { followup, quotation: quote };
  }
  cancelFollowUp(followupId, workspaceId = DEFAULT_WORKSPACE_ID) {
    const followup = this.store.followups.find(
      (f) => f.id === followupId && f.workspace_id === workspaceId
    );
    if (!followup) throw new Error("Follow-up not found");
    followup.status = "Cancelled";
    followup.updated_at = (/* @__PURE__ */ new Date()).toISOString();
    this.addActivity({
      workspace_id: workspaceId,
      quotation_id: followup.quotation_id,
      activity_type: "followup_cancelled",
      description: `Follow-up cancelled for ${followup.scheduled_date}`,
      metadata: { followup_id: followup.id }
    });
    this.saveStore();
    this.syncFollowUpToSupabase(followup);
    return {
      ...followup,
      calendar_event: this.getCalendarEventByFollowUpId(followup.id, workspaceId)
    };
  }
  deleteFollowUp(followupId, workspaceId = DEFAULT_WORKSPACE_ID) {
    const idx = this.store.followups.findIndex((f) => f.id === followupId && f.workspace_id === workspaceId);
    if (idx !== -1) {
      this.store.followups.splice(idx, 1);
      this.saveStore();
      this.deleteFollowUpFromSupabase(followupId);
      return true;
    }
    return false;
  }
  deleteQuotation(quotationId, workspaceId = DEFAULT_WORKSPACE_ID) {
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
  deleteClient(clientId, workspaceId = DEFAULT_WORKSPACE_ID) {
    const idx = this.store.clients.findIndex((c) => c.id === clientId && c.workspace_id === workspaceId);
    if (idx !== -1) {
      this.store.clients.splice(idx, 1);
      this.saveStore();
      return true;
    }
    return false;
  }
  purgeTrialRecords(workspaceId = DEFAULT_WORKSPACE_ID) {
    const trialQuoteIds = new Set(
      this.store.quotations.filter((q) => q.workspace_id === workspaceId && isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw)).map((q) => q.id)
    );
    const trialClientIds = new Set(
      this.store.clients.filter((c) => c.workspace_id === workspaceId && isTrialRecord(c.name, c.phone, c.contact_number_raw)).map((c) => c.id)
    );
    this.store.quotations = this.store.quotations.filter((q) => !trialQuoteIds.has(q.id));
    this.store.followups = this.store.followups.filter((f) => !trialQuoteIds.has(f.quotation_id));
    this.store.activities = this.store.activities.filter((a) => !a.quotation_id || !trialQuoteIds.has(a.quotation_id));
    this.store.clients = this.store.clients.filter((c) => !trialClientIds.has(c.id));
    this.saveStore();
    return { purgedQuotations: trialQuoteIds.size, purgedClients: trialClientIds.size };
  }
  // --- Activities ---
  addActivity(activity) {
    const act = {
      ...activity,
      id: crypto.randomUUID(),
      created_at: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.store.activities.push(act);
    this.saveStore();
    this.syncActivityToSupabase(act);
    return act;
  }
  getActivitiesByQuotationId(quotationId, workspaceId = DEFAULT_WORKSPACE_ID) {
    return this.store.activities.filter((a) => a.workspace_id === workspaceId && a.quotation_id === quotationId).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }
  getAllActivities(workspaceId = DEFAULT_WORKSPACE_ID, limit = 50) {
    return this.store.activities.filter((a) => a.workspace_id === workspaceId).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, limit);
  }
  getActivities(workspaceId = DEFAULT_WORKSPACE_ID, quotationId, limit = 50) {
    if (quotationId) {
      return this.getActivitiesByQuotationId(quotationId, workspaceId);
    }
    return this.getAllActivities(workspaceId, limit);
  }
  // --- Sync Runs ---
  createSyncRun(workspaceId = DEFAULT_WORKSPACE_ID) {
    const run = {
      id: crypto.randomUUID(),
      workspace_id: workspaceId,
      started_at: (/* @__PURE__ */ new Date()).toISOString(),
      rows_found: 0,
      records_created: 0,
      records_updated: 0,
      records_unchanged: 0,
      records_failed: 0,
      status: "running"
    };
    this.store.sync_runs.unshift(run);
    if (this.store.sync_runs.length > 50) {
      this.store.sync_runs = this.store.sync_runs.slice(0, 50);
    }
    this.saveStore();
    return run;
  }
  updateSyncRun(id, updates, workspaceId = DEFAULT_WORKSPACE_ID) {
    const run = this.store.sync_runs.find(
      (r) => r.id === id && r.workspace_id === workspaceId
    );
    if (!run) throw new Error("Sync run not found");
    Object.assign(run, updates);
    this.saveStore();
    return run;
  }
  getLatestSyncRun(workspaceId = DEFAULT_WORKSPACE_ID) {
    return this.store.sync_runs.find((r) => r.workspace_id === workspaceId) || null;
  }
  getSyncRuns(workspaceId = DEFAULT_WORKSPACE_ID) {
    return this.store.sync_runs.filter((r) => r.workspace_id === workspaceId);
  }
  // Durable sync-run receipts. The local store is an ephemeral per-instance JSON file, so on
  // serverless cold starts sync_runs (including skip/conflict receipts) vanish. Each finished run
  // is persisted once through the existing crm_apply RPC as a no-business-write op
  // (kind 'sync.run-summary', deterministic op_id 'sync-run:<run id>' = exactly-once), and status
  // and history read back from crm_ops, falling back to the in-memory store when no receipt exists.
  async persistSyncRun(run) {
    let persisted = false;
    let error = null;
    if (!this.supabase || !this.isSupabaseConnected) {
      error = "Supabase not connected";
    } else {
      try {
        const r = await this.supabase.rpc("crm_apply", {
          p_op_id: "sync-run:" + run.id,
          p_kind: "sync.run-summary",
          p_plan: { workspace_id: run.workspace_id, result: JSON.parse(JSON.stringify(run)) }
        });
        if (r.error) error = r.error.message || String(r.error);
        else persisted = true;
      } catch (e) {
        error = e?.message || String(e);
      }
    }
    const flagged = { ...run, history_persisted: persisted, history_error: persisted ? null : error };
    const idx = this.store.sync_runs.findIndex((x) => x.id === run.id && x.workspace_id === run.workspace_id);
    if (idx >= 0) {
      this.store.sync_runs[idx] = flagged;
      this.saveStore();
    }
    if (!persisted) console.error("Sync run receipt NOT persisted (history lost on cold start):", error);
    return flagged;
  }
  receiptToRun(row) {
    const run = row?.result?.result;
    if (!run || !run.id || !run.started_at) return null;
    return { ...run, history_persisted: true, history_error: null };
  }
  async getDurableSyncRuns(workspaceId = DEFAULT_WORKSPACE_ID) {
    if (!this.supabase || !this.isSupabaseConnected) return [];
    const { data, error } = await this.supabase.from("crm_ops").select("op_id,result,created_at").eq("kind", "sync.run-summary").eq("workspace_id", workspaceId).order("created_at", { ascending: false }).limit(50);
    if (error) throw new Error("Could not read sync history from Supabase: " + (error.message || error));
    return (data || []).map((r) => this.receiptToRun(r)).filter(Boolean);
  }
  async getSyncStatus(workspaceId = DEFAULT_WORKSPACE_ID) {
    const durable = await this.getDurableSyncRuns(workspaceId);
    const latest = durable[0] || this.getLatestSyncRun(workspaceId);
    const settings = this.getSettings(workspaceId);
    return {
      latestRun: latest,
      status: latest?.status || "idle",
      lastSyncedAt: latest?.completed_at || latest?.started_at || null,
      autoSyncInterval: settings.auto_sync_interval
    };
  }
  async getSyncHistory(workspaceId = DEFAULT_WORKSPACE_ID) {
    const durable = await this.getDurableSyncRuns(workspaceId);
    if (durable.length) return durable;
    return this.getSyncRuns(workspaceId);
  }
  // --- Calendar Events ---
  getCalendarEvents(workspaceId = DEFAULT_WORKSPACE_ID) {
    return (this.store.calendar_events || []).filter((e) => e.workspace_id === workspaceId);
  }
  getCalendarEventByFollowUpId(followupId, workspaceId = DEFAULT_WORKSPACE_ID) {
    return (this.store.calendar_events || []).find(
      (e) => e.workspace_id === workspaceId && e.followup_id === followupId
    ) || null;
  }
  upsertCalendarEvent(data, workspaceId = DEFAULT_WORKSPACE_ID) {
    this.store.calendar_events = this.store.calendar_events || [];
    const existingIndex = this.store.calendar_events.findIndex(
      (e) => e.workspace_id === workspaceId && e.followup_id === data.followup_id
    );
    const now = (/* @__PURE__ */ new Date()).toISOString();
    if (existingIndex >= 0) {
      const existing = this.store.calendar_events[existingIndex];
      const updated = {
        ...existing,
        provider: data.provider || existing.provider,
        external_event_id: data.external_event_id !== void 0 ? data.external_event_id : existing.external_event_id,
        calendar_id: data.calendar_id !== void 0 ? data.calendar_id : existing.calendar_id,
        status: data.status || "updated",
        start_at: data.start_at || existing.start_at,
        end_at: data.end_at || existing.end_at,
        html_link: data.html_link !== void 0 ? data.html_link : existing.html_link,
        updated_at: now
      };
      this.store.calendar_events[existingIndex] = updated;
      this.saveStore();
      return updated;
    }
    const newEvent = {
      id: crypto.randomUUID(),
      workspace_id: workspaceId,
      followup_id: data.followup_id,
      provider: data.provider || "google",
      external_event_id: data.external_event_id || null,
      calendar_id: data.calendar_id || "primary",
      status: data.status || "active",
      start_at: data.start_at,
      end_at: data.end_at,
      html_link: data.html_link || null,
      created_at: now,
      updated_at: now
    };
    this.store.calendar_events.push(newEvent);
    this.saveStore();
    return newEvent;
  }
  deleteCalendarEvent(followupId, workspaceId = DEFAULT_WORKSPACE_ID) {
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
  bulkAssignFollowUps(followupIds, senderName, workspaceId = DEFAULT_WORKSPACE_ID) {
    let count = 0;
    const now = (/* @__PURE__ */ new Date()).toISOString();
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
            activity_type: "priority_changed",
            description: `Lead re-assigned to ${senderName} in bulk`,
            metadata: { assigned_to: senderName }
          });
          count++;
        }
      }
    }
    if (count > 0) this.saveStore();
    return { updatedCount: count };
  }
  bulkRescheduleFollowUps(followupIds, scheduledDate, notes, workspaceId = DEFAULT_WORKSPACE_ID) {
    let count = 0;
    for (const fId of followupIds) {
      try {
        this.rescheduleFollowUp(fId, scheduledDate, "10:30", notes, workspaceId);
        count++;
      } catch (e) {
        console.error(`Failed to bulk reschedule ${fId}:`, e);
      }
    }
    return { updatedCount: count };
  }
  // --- Complete Backup / Export ---
  getFullBackup(workspaceId = DEFAULT_WORKSPACE_ID) {
    return {
      exported_at: (/* @__PURE__ */ new Date()).toISOString(),
      workspace_id: workspaceId,
      quotations: this.store.quotations.filter((q) => q.workspace_id === workspaceId),
      clients: this.store.clients.filter((c) => c.workspace_id === workspaceId),
      followups: this.store.followups.filter((f) => f.workspace_id === workspaceId),
      activities: this.store.activities.filter((a) => a.workspace_id === workspaceId),
      settings: this.getSettings(workspaceId),
      sync_runs: this.store.sync_runs.filter((r) => r.workspace_id === workspaceId)
    };
  }
};
var db = new Database();

// server/syncService.ts
import { createHash } from "node:crypto";
import Papa from "papaparse";

// src/utils/locationUtils.ts
var CITY_KEYWORDS = [
  {
    label: "Delhi NCR",
    keywords: [
      "delhi",
      "ncr",
      "gurgaon",
      "gurugram",
      "noida",
      "greater noida",
      "ghaziabad",
      "faridabad",
      "manesar",
      "sonipat",
      "dwarka",
      "saket",
      "vasant",
      "chhatarpur",
      "sainik farm"
    ]
  },
  {
    label: "Mumbai",
    keywords: [
      "mumbai",
      "bombay",
      "navi mumbai",
      "thane",
      "bandra",
      "andheri",
      "juhu",
      "worli",
      "borivali",
      "powai",
      "malad",
      "goregaon",
      "colaba",
      "dharavi"
    ]
  },
  {
    label: "Maharashtra",
    keywords: [
      "maharashtra",
      "mumbai",
      "bombay",
      "pune",
      "nagpur",
      "nashik",
      "aurangabad",
      "chhatrapati sambhajinagar",
      "thane",
      "navi mumbai",
      "solapur",
      "kolhapur",
      "alibaug",
      "alibag",
      "lonavala",
      "khandala",
      "mahabaleshwar",
      "satara",
      "panvel",
      "kalyan",
      "dombivli",
      "vasai",
      "virar",
      "chembur",
      "dadar",
      "andheri",
      "bandra"
    ]
  },
  {
    label: "Goa",
    keywords: [
      "goa",
      "panaji",
      "panjim",
      "margao",
      "madgaon",
      "vasco",
      "mapusa",
      "ponda",
      "candolim",
      "calangute",
      "baga",
      "anjuna",
      "vagator",
      "morjim",
      "ashwem",
      "arambol",
      "porvorim",
      "colva",
      "benaulim",
      "palolem"
    ]
  },
  {
    label: "Karnataka",
    keywords: [
      "karnataka",
      "gokarna",
      "bangalore",
      "bengaluru",
      "mysore",
      "mysuru",
      "mangalore",
      "mangaluru",
      "hubli",
      "hubballi",
      "dharwad",
      "belgaum",
      "belagavi",
      "udupi",
      "manipal",
      "coorg",
      "kodagu",
      "madikeri",
      "hampi",
      "hospet",
      "bellary",
      "ballari",
      "shimoga",
      "shivamogga",
      "davangere",
      "davanagere",
      "gulbarga",
      "kalaburagi",
      "tumkur",
      "tumakuru",
      "bidar",
      "bijapur",
      "vijayapura",
      "raichur",
      "chitradurga",
      "karwar",
      "chikmagalur",
      "chikkamagaluru",
      "kolar",
      "mandya",
      "whitefield",
      "koramangala",
      "indiranagar",
      "sarjapur",
      "electronic city",
      "yelahanka",
      "hebbal",
      "jayanagar"
    ]
  },
  {
    label: "Telangana",
    keywords: [
      "telangana",
      "hyderabad",
      "secunderabad",
      "cyberabad",
      "gachibowli",
      "jubilee hills",
      "banjara hills",
      "madhapur",
      "kondapur",
      "warangal",
      "nizamabad",
      "karimnagar"
    ]
  },
  {
    label: "Tamil Nadu",
    keywords: [
      "tamil nadu",
      "tamilnadu",
      "chennai",
      "madras",
      "coimbatore",
      "madurai",
      "ecr",
      "omr",
      "salem",
      "trichy",
      "tiruppur",
      "tirunelveli",
      "vellore",
      "erode"
    ]
  },
  {
    label: "Rajasthan",
    keywords: [
      "rajasthan",
      "jaipur",
      "udaipur",
      "jodhpur",
      "ajmer",
      "kota",
      "bhiwadi",
      "neemrana",
      "pushkar",
      "alwar",
      "bikaner",
      "bhilwara",
      "jaisalmer"
    ]
  },
  {
    label: "Gujarat",
    keywords: [
      "gujarat",
      "ahmedabad",
      "surat",
      "vadodara",
      "baroda",
      "rajkot",
      "gandhinagar",
      "bhavnagar",
      "vapi",
      "valsad",
      "jamnagar",
      "junagadh",
      "anand"
    ]
  },
  {
    label: "Punjab / Chandigarh",
    keywords: [
      "punjab",
      "chandigarh",
      "mohali",
      "panchkula",
      "ludhiana",
      "amritsar",
      "jalandhar",
      "patiala",
      "zirakpur",
      "bathinda",
      "pathankot"
    ]
  },
  {
    label: "Uttar Pradesh",
    keywords: [
      "uttar pradesh",
      "lucknow",
      "kanpur",
      "varanasi",
      "banaras",
      "kashi",
      "agra",
      "meerut",
      "prayagraj",
      "allahabad",
      "bareilly",
      "ayodhya",
      "gorakhpur",
      "aligarh",
      "mathura",
      "vrindavan"
    ]
  },
  {
    label: "West Bengal",
    keywords: [
      "west bengal",
      "bengal",
      "kolkata",
      "calcutta",
      "howrah",
      "salt lake",
      "new town",
      "siliguri",
      "durgapur",
      "asansol",
      "darjeeling"
    ]
  },
  {
    label: "Uttarakhand",
    keywords: [
      "uttarakhand",
      "dehradun",
      "rishikesh",
      "haridwar",
      "mussoorie",
      "nainital",
      "haldwani",
      "roorkee",
      "rudrapur"
    ]
  },
  {
    label: "Himachal Pradesh",
    keywords: ["himachal pradesh", "himachal", "shimla", "manali", "kasauli", "dharamshala", "solan", "kullu", "mandi"]
  },
  {
    label: "Kerala",
    keywords: [
      "kerala",
      "kochi",
      "cochin",
      "trivandrum",
      "thiruvananthapuram",
      "calicut",
      "kozhikode",
      "wayanad",
      "kottayam",
      "munnar",
      "thrissur",
      "alleppey",
      "alappuzha"
    ]
  },
  {
    label: "Andhra Pradesh",
    keywords: ["andhra pradesh", "andhra", "visakhapatnam", "vizag", "vijayawada", "guntur", "tirupati", "nellore", "kurnool"]
  },
  {
    label: "Madhya Pradesh",
    keywords: ["madhya pradesh", "indore", "bhopal", "jabalpur", "gwalior", "ujjain"]
  },
  {
    label: "Assam / Northeast",
    keywords: ["guwahati", "assam", "shillong", "dimapur", "imphal", "agartala"]
  }
];
var PHONE_PREFIX_MAP = {
  // Delhi NCR
  "9810": "Delhi NCR",
  "9811": "Delhi NCR",
  "9818": "Delhi NCR",
  "9899": "Delhi NCR",
  "9910": "Delhi NCR",
  "9971": "Delhi NCR",
  "9990": "Delhi NCR",
  "9999": "Delhi NCR",
  "9871": "Delhi NCR",
  "9873": "Delhi NCR",
  "9310": "Delhi NCR",
  "9311": "Delhi NCR",
  "9312": "Delhi NCR",
  "9313": "Delhi NCR",
  "9212": "Delhi NCR",
  "9213": "Delhi NCR",
  "9711": "Delhi NCR",
  "9717": "Delhi NCR",
  "9718": "Delhi NCR",
  "9650": "Delhi NCR",
  "9654": "Delhi NCR",
  "8800": "Delhi NCR",
  "8826": "Delhi NCR",
  "8527": "Delhi NCR",
  "8588": "Delhi NCR",
  "8447": "Delhi NCR",
  "8448": "Delhi NCR",
  "8377": "Delhi NCR",
  "8130": "Delhi NCR",
  "8010": "Delhi NCR",
  // Mumbai
  "9820": "Mumbai",
  "9821": "Mumbai",
  "9819": "Mumbai",
  "9833": "Mumbai",
  "9869": "Mumbai",
  "9892": "Mumbai",
  "9920": "Mumbai",
  "9930": "Mumbai",
  "9969": "Mumbai",
  "9987": "Mumbai",
  "9769": "Mumbai",
  "9702": "Mumbai",
  "9619": "Mumbai",
  "9664": "Mumbai",
  "9167": "Mumbai",
  "9029": "Mumbai",
  "9004": "Mumbai",
  "8879": "Mumbai",
  "8652": "Mumbai",
  "8655": "Mumbai",
  "8451": "Mumbai",
  "8452": "Mumbai",
  "8454": "Mumbai",
  "8291": "Mumbai",
  "8108": "Mumbai",
  "8591": "Mumbai",
  // Maharashtra & Goa
  "9822": "Maharashtra & Goa",
  "9823": "Maharashtra & Goa",
  "9850": "Maharashtra & Goa",
  "9860": "Maharashtra & Goa",
  "9881": "Maharashtra & Goa",
  "9890": "Maharashtra & Goa",
  "9921": "Maharashtra & Goa",
  "9922": "Maharashtra & Goa",
  "9923": "Maharashtra & Goa",
  "9960": "Maharashtra & Goa",
  "9970": "Maharashtra & Goa",
  "9975": "Maharashtra & Goa",
  "9604": "Maharashtra & Goa",
  "9637": "Maharashtra & Goa",
  "9762": "Maharashtra & Goa",
  "9763": "Maharashtra & Goa",
  "9764": "Maharashtra & Goa",
  "9765": "Maharashtra & Goa",
  "9766": "Maharashtra & Goa",
  "9767": "Maharashtra & Goa",
  "8446": "Maharashtra & Goa",
  "8007": "Maharashtra & Goa",
  "8380": "Maharashtra & Goa",
  "8390": "Maharashtra & Goa",
  "8888": "Maharashtra & Goa",
  "9158": "Maharashtra & Goa",
  "9011": "Maharashtra & Goa",
  "9028": "Maharashtra & Goa",
  "9049": "Maharashtra & Goa",
  "9096": "Maharashtra & Goa",
  "9130": "Maharashtra & Goa",
  "9145": "Maharashtra & Goa",
  "9146": "Maharashtra & Goa",
  "9175": "Maharashtra & Goa",
  // Bangalore / Karnataka
  "9845": "Bangalore / Karnataka",
  "9880": "Bangalore / Karnataka",
  "9886": "Bangalore / Karnataka",
  "9900": "Bangalore / Karnataka",
  "9901": "Bangalore / Karnataka",
  "9902": "Bangalore / Karnataka",
  "9945": "Bangalore / Karnataka",
  "9972": "Bangalore / Karnataka",
  "9980": "Bangalore / Karnataka",
  "9986": "Bangalore / Karnataka",
  "9731": "Bangalore / Karnataka",
  "9739": "Bangalore / Karnataka",
  "9740": "Bangalore / Karnataka",
  "9741": "Bangalore / Karnataka",
  "9742": "Bangalore / Karnataka",
  "9743": "Bangalore / Karnataka",
  "9611": "Bangalore / Karnataka",
  "9620": "Bangalore / Karnataka",
  "9632": "Bangalore / Karnataka",
  "9663": "Bangalore / Karnataka",
  "9686": "Bangalore / Karnataka",
  "8884": "Bangalore / Karnataka",
  "8892": "Bangalore / Karnataka",
  "8970": "Bangalore / Karnataka",
  "8971": "Bangalore / Karnataka",
  "8050": "Bangalore / Karnataka",
  "8088": "Bangalore / Karnataka",
  "8095": "Bangalore / Karnataka",
  "8105": "Bangalore / Karnataka",
  "8123": "Bangalore / Karnataka",
  "8147": "Bangalore / Karnataka",
  "8197": "Bangalore / Karnataka",
  "8277": "Bangalore / Karnataka",
  "8296": "Bangalore / Karnataka",
  "9538": "Bangalore / Karnataka",
  // Tamil Nadu / Chennai
  "9840": "Tamil Nadu / Chennai",
  "9841": "Tamil Nadu / Chennai",
  "9884": "Tamil Nadu / Chennai",
  "9940": "Tamil Nadu / Chennai",
  "9941": "Tamil Nadu / Chennai",
  "9952": "Tamil Nadu / Chennai",
  "9962": "Tamil Nadu / Chennai",
  "9789": "Tamil Nadu / Chennai",
  "9790": "Tamil Nadu / Chennai",
  "9791": "Tamil Nadu / Chennai",
  "9710": "Tamil Nadu / Chennai",
  "9600": "Tamil Nadu / Chennai",
  "9677": "Tamil Nadu / Chennai",
  "9486": "Tamil Nadu / Chennai",
  "9444": "Tamil Nadu / Chennai",
  "9445": "Tamil Nadu / Chennai",
  "9442": "Tamil Nadu / Chennai",
  "9443": "Tamil Nadu / Chennai",
  // Hyderabad / Telangana
  "9848": "Hyderabad / Telangana",
  "9849": "Hyderabad / Telangana",
  "9866": "Hyderabad / Telangana",
  "9885": "Hyderabad / Telangana",
  "9908": "Hyderabad / Telangana",
  "9912": "Hyderabad / Telangana",
  "9948": "Hyderabad / Telangana",
  "9949": "Hyderabad / Telangana",
  "9951": "Hyderabad / Telangana",
  "9959": "Hyderabad / Telangana",
  "9963": "Hyderabad / Telangana",
  "9966": "Hyderabad / Telangana",
  "9985": "Hyderabad / Telangana",
  "9989": "Hyderabad / Telangana",
  "9701": "Hyderabad / Telangana",
  "9703": "Hyderabad / Telangana",
  "9704": "Hyderabad / Telangana",
  "9705": "Hyderabad / Telangana",
  "9603": "Hyderabad / Telangana",
  "9618": "Hyderabad / Telangana",
  "9640": "Hyderabad / Telangana",
  "9642": "Hyderabad / Telangana",
  "9652": "Hyderabad / Telangana",
  "9666": "Hyderabad / Telangana",
  "9676": "Hyderabad / Telangana",
  "8978": "Hyderabad / Telangana",
  "8985": "Hyderabad / Telangana",
  "9000": "Hyderabad / Telangana",
  "9010": "Hyderabad / Telangana",
  "9030": "Hyderabad / Telangana",
  "9032": "Hyderabad / Telangana",
  "9052": "Hyderabad / Telangana",
  "9160": "Hyderabad / Telangana",
  "9177": "Hyderabad / Telangana",
  "9502": "Hyderabad / Telangana",
  "9505": "Hyderabad / Telangana",
  "9550": "Hyderabad / Telangana",
  "9553": "Hyderabad / Telangana",
  "9573": "Hyderabad / Telangana",
  "9581": "Hyderabad / Telangana",
  // Rajasthan / Jaipur
  "9828": "Rajasthan / Jaipur",
  "9829": "Rajasthan / Jaipur",
  "9887": "Rajasthan / Jaipur",
  "9928": "Rajasthan / Jaipur",
  "9929": "Rajasthan / Jaipur",
  "9950": "Rajasthan / Jaipur",
  "9982": "Rajasthan / Jaipur",
  "9983": "Rajasthan / Jaipur",
  "9782": "Rajasthan / Jaipur",
  "9783": "Rajasthan / Jaipur",
  "9784": "Rajasthan / Jaipur",
  "9785": "Rajasthan / Jaipur",
  "9799": "Rajasthan / Jaipur",
  "9602": "Rajasthan / Jaipur",
  "9610": "Rajasthan / Jaipur",
  "9636": "Rajasthan / Jaipur",
  "9649": "Rajasthan / Jaipur",
  "9660": "Rajasthan / Jaipur",
  "9667": "Rajasthan / Jaipur",
  "9672": "Rajasthan / Jaipur",
  "9680": "Rajasthan / Jaipur",
  "9694": "Rajasthan / Jaipur",
  "9772": "Rajasthan / Jaipur",
  "8003": "Rajasthan / Jaipur",
  "8005": "Rajasthan / Jaipur",
  "8094": "Rajasthan / Jaipur",
  "8104": "Rajasthan / Jaipur",
  "8107": "Rajasthan / Jaipur",
  "8233": "Rajasthan / Jaipur",
  "8239": "Rajasthan / Jaipur",
  "8290": "Rajasthan / Jaipur",
  "8824": "Rajasthan / Jaipur",
  "8875": "Rajasthan / Jaipur",
  "8890": "Rajasthan / Jaipur",
  "8946": "Rajasthan / Jaipur",
  "8947": "Rajasthan / Jaipur",
  "8952": "Rajasthan / Jaipur",
  "8955": "Rajasthan / Jaipur",
  "9001": "Rajasthan / Jaipur",
  "9024": "Rajasthan / Jaipur",
  "9057": "Rajasthan / Jaipur",
  "9116": "Rajasthan / Jaipur",
  "9119": "Rajasthan / Jaipur",
  "9166": "Rajasthan / Jaipur",
  "9413": "Rajasthan / Jaipur",
  "9414": "Rajasthan / Jaipur",
  "9460": "Rajasthan / Jaipur",
  "9461": "Rajasthan / Jaipur",
  "9462": "Rajasthan / Jaipur",
  // Gujarat
  "9824": "Gujarat",
  "9825": "Gujarat",
  "9879": "Gujarat",
  "9898": "Gujarat",
  "9904": "Gujarat",
  "9909": "Gujarat",
  "9913": "Gujarat",
  "9924": "Gujarat",
  "9925": "Gujarat",
  "9974": "Gujarat",
  "9978": "Gujarat",
  "9979": "Gujarat",
  "9998": "Gujarat",
  "9712": "Gujarat",
  "9714": "Gujarat",
  "9722": "Gujarat",
  "9723": "Gujarat",
  "9724": "Gujarat",
  "9725": "Gujarat",
  "9726": "Gujarat",
  "9727": "Gujarat",
  "9737": "Gujarat",
  "9601": "Gujarat",
  "9624": "Gujarat",
  "9638": "Gujarat",
  "9662": "Gujarat",
  "9687": "Gujarat",
  "8000": "Gujarat",
  "8128": "Gujarat",
  "8140": "Gujarat",
  "8141": "Gujarat",
  "8153": "Gujarat",
  "8154": "Gujarat",
  "8155": "Gujarat",
  "8156": "Gujarat",
  "8160": "Gujarat",
  "8200": "Gujarat",
  "8238": "Gujarat",
  "8320": "Gujarat",
  "8347": "Gujarat",
  "8401": "Gujarat",
  "8460": "Gujarat",
  "8469": "Gujarat",
  "8487": "Gujarat",
  "8488": "Gujarat",
  "8511": "Gujarat",
  "8732": "Gujarat",
  "8733": "Gujarat",
  "8734": "Gujarat",
  "8735": "Gujarat",
  "8758": "Gujarat",
  "8849": "Gujarat",
  "8866": "Gujarat",
  "8905": "Gujarat",
  "8980": "Gujarat",
  // Punjab / Chandigarh
  "9814": "Punjab / Chandigarh",
  "9815": "Punjab / Chandigarh",
  "9855": "Punjab / Chandigarh",
  "9872": "Punjab / Chandigarh",
  "9876": "Punjab / Chandigarh",
  "9878": "Punjab / Chandigarh",
  "9888": "Punjab / Chandigarh",
  "9914": "Punjab / Chandigarh",
  "9915": "Punjab / Chandigarh",
  "9988": "Punjab / Chandigarh",
  "9779": "Punjab / Chandigarh",
  "9780": "Punjab / Chandigarh",
  "9781": "Punjab / Chandigarh",
  "9646": "Punjab / Chandigarh",
  "9653": "Punjab / Chandigarh",
  "8054": "Punjab / Chandigarh",
  "8146": "Punjab / Chandigarh",
  "8194": "Punjab / Chandigarh",
  "8195": "Punjab / Chandigarh",
  "8196": "Punjab / Chandigarh",
  "8198": "Punjab / Chandigarh",
  "8283": "Punjab / Chandigarh",
  "8284": "Punjab / Chandigarh",
  "8288": "Punjab / Chandigarh",
  "8427": "Punjab / Chandigarh",
  "8437": "Punjab / Chandigarh",
  "8528": "Punjab / Chandigarh",
  "8556": "Punjab / Chandigarh",
  "8557": "Punjab / Chandigarh",
  "8558": "Punjab / Chandigarh",
  "8559": "Punjab / Chandigarh",
  "8566": "Punjab / Chandigarh",
  "8567": "Punjab / Chandigarh",
  "8568": "Punjab / Chandigarh",
  "8569": "Punjab / Chandigarh",
  "8699": "Punjab / Chandigarh",
  "8725": "Punjab / Chandigarh",
  "8727": "Punjab / Chandigarh",
  "8728": "Punjab / Chandigarh",
  "8729": "Punjab / Chandigarh",
  "8847": "Punjab / Chandigarh",
  "8872": "Punjab / Chandigarh",
  "8968": "Punjab / Chandigarh",
  "9023": "Punjab / Chandigarh",
  "9041": "Punjab / Chandigarh",
  "9056": "Punjab / Chandigarh",
  "9115": "Punjab / Chandigarh",
  "9417": "Punjab / Chandigarh",
  "9463": "Punjab / Chandigarh",
  "9464": "Punjab / Chandigarh",
  "9465": "Punjab / Chandigarh",
  // Uttar Pradesh
  "9838": "Uttar Pradesh",
  "9839": "Uttar Pradesh",
  "9889": "Uttar Pradesh",
  "9918": "Uttar Pradesh",
  "9919": "Uttar Pradesh",
  "9935": "Uttar Pradesh",
  "9936": "Uttar Pradesh",
  "9956": "Uttar Pradesh",
  "9984": "Uttar Pradesh",
  "9792": "Uttar Pradesh",
  "9793": "Uttar Pradesh",
  "9794": "Uttar Pradesh",
  "9795": "Uttar Pradesh",
  "9616": "Uttar Pradesh",
  "9621": "Uttar Pradesh",
  "9628": "Uttar Pradesh",
  "9648": "Uttar Pradesh",
  "9651": "Uttar Pradesh",
  "9670": "Uttar Pradesh",
  "9695": "Uttar Pradesh",
  "9696": "Uttar Pradesh",
  "8004": "Uttar Pradesh",
  "8009": "Uttar Pradesh",
  "8052": "Uttar Pradesh",
  "8090": "Uttar Pradesh",
  "8115": "Uttar Pradesh",
  "8127": "Uttar Pradesh",
  "8172": "Uttar Pradesh",
  "8173": "Uttar Pradesh",
  "8174": "Uttar Pradesh",
  "8175": "Uttar Pradesh",
  "8176": "Uttar Pradesh",
  "8181": "Uttar Pradesh",
  "8182": "Uttar Pradesh",
  "8188": "Uttar Pradesh",
  "8189": "Uttar Pradesh",
  "8191": "Uttar Pradesh",
  "8192": "Uttar Pradesh",
  "8193": "Uttar Pradesh",
  "8299": "Uttar Pradesh",
  "8318": "Uttar Pradesh",
  "8353": "Uttar Pradesh",
  "8354": "Uttar Pradesh",
  "8355": "Uttar Pradesh",
  "8381": "Uttar Pradesh",
  "8382": "Uttar Pradesh",
  "8400": "Uttar Pradesh",
  "8416": "Uttar Pradesh",
  "8417": "Uttar Pradesh",
  "8418": "Uttar Pradesh",
  "8419": "Uttar Pradesh",
  "8423": "Uttar Pradesh",
  "8429": "Uttar Pradesh",
  "8542": "Uttar Pradesh",
  "8543": "Uttar Pradesh",
  "8545": "Uttar Pradesh",
  "8573": "Uttar Pradesh",
  "8574": "Uttar Pradesh",
  "8576": "Uttar Pradesh",
  "8577": "Uttar Pradesh",
  "8601": "Uttar Pradesh",
  "8604": "Uttar Pradesh",
  "8707": "Uttar Pradesh",
  "8726": "Uttar Pradesh",
  "8736": "Uttar Pradesh",
  "8737": "Uttar Pradesh",
  "8738": "Uttar Pradesh",
  "8739": "Uttar Pradesh",
  "8756": "Uttar Pradesh",
  "8765": "Uttar Pradesh",
  "8795": "Uttar Pradesh",
  "8808": "Uttar Pradesh",
  "8840": "Uttar Pradesh",
  "8853": "Uttar Pradesh",
  "8858": "Uttar Pradesh",
  "8874": "Uttar Pradesh",
  "8887": "Uttar Pradesh",
  "8896": "Uttar Pradesh",
  "8922": "Uttar Pradesh",
  "8924": "Uttar Pradesh",
  "8931": "Uttar Pradesh",
  "8932": "Uttar Pradesh",
  "8933": "Uttar Pradesh",
  "8934": "Uttar Pradesh",
  "8935": "Uttar Pradesh",
  "8948": "Uttar Pradesh",
  "8953": "Uttar Pradesh",
  "8957": "Uttar Pradesh",
  "8960": "Uttar Pradesh",
  "9005": "Uttar Pradesh",
  "9026": "Uttar Pradesh",
  "9044": "Uttar Pradesh",
  "9125": "Uttar Pradesh",
  "9129": "Uttar Pradesh",
  "9140": "Uttar Pradesh",
  "9151": "Uttar Pradesh",
  "9161": "Uttar Pradesh",
  "9169": "Uttar Pradesh",
  "9198": "Uttar Pradesh",
  "9415": "Uttar Pradesh",
  "9450": "Uttar Pradesh",
  "9451": "Uttar Pradesh",
  "9452": "Uttar Pradesh",
  "9453": "Uttar Pradesh",
  "9454": "Uttar Pradesh",
  "9455": "Uttar Pradesh",
  // Kolkata / West Bengal
  "9830": "Kolkata / West Bengal",
  "9831": "Kolkata / West Bengal",
  "9832": "Kolkata / West Bengal",
  "9836": "Kolkata / West Bengal",
  "9874": "Kolkata / West Bengal",
  "9903": "Kolkata / West Bengal",
  "9748": "Kolkata / West Bengal",
  "9674": "Kolkata / West Bengal",
  "9051": "Kolkata / West Bengal",
  "9007": "Kolkata / West Bengal",
  "8981": "Kolkata / West Bengal",
  "8961": "Kolkata / West Bengal",
  "8697": "Kolkata / West Bengal",
  "8584": "Kolkata / West Bengal",
  "8583": "Kolkata / West Bengal",
  "8582": "Kolkata / West Bengal",
  "8420": "Kolkata / West Bengal",
  "8336": "Kolkata / West Bengal",
  "8335": "Kolkata / West Bengal",
  "8334": "Kolkata / West Bengal",
  "8100": "Kolkata / West Bengal",
  "8017": "Kolkata / West Bengal",
  "8013": "Kolkata / West Bengal",
  // Assam / Northeast
  "9401": "Assam / Northeast",
  "9435": "Assam / Northeast",
  "9864": "Assam / Northeast",
  "9854": "Assam / Northeast",
  "9954": "Assam / Northeast",
  "9957": "Assam / Northeast",
  "9706": "Assam / Northeast",
  "9678": "Assam / Northeast",
  "8876": "Assam / Northeast",
  "8811": "Assam / Northeast",
  "8812": "Assam / Northeast",
  "8822": "Assam / Northeast",
  "8011": "Assam / Northeast",
  "8486": "Assam / Northeast",
  "8473": "Assam / Northeast",
  "8472": "Assam / Northeast",
  "8471": "Assam / Northeast",
  // Kerala
  "9846": "Kerala",
  "9847": "Kerala",
  "9895": "Kerala",
  "9946": "Kerala",
  "9947": "Kerala",
  "9961": "Kerala",
  "9995": "Kerala",
  "9744": "Kerala",
  "9745": "Kerala",
  "9746": "Kerala",
  "9747": "Kerala",
  "9605": "Kerala",
  "9633": "Kerala",
  "9645": "Kerala",
  "9656": "Kerala",
  "8086": "Kerala",
  "8089": "Kerala",
  "8111": "Kerala",
  "8113": "Kerala",
  "8129": "Kerala",
  "8136": "Kerala",
  "8137": "Kerala",
  "8138": "Kerala",
  "8139": "Kerala",
  "8157": "Kerala",
  "8281": "Kerala",
  "8547": "Kerala",
  "8589": "Kerala",
  "8590": "Kerala",
  "8592": "Kerala",
  "8593": "Kerala",
  "8594": "Kerala",
  "8921": "Kerala",
  "8943": "Kerala",
  "9048": "Kerala",
  "9061": "Kerala",
  "9072": "Kerala",
  "9074": "Kerala",
  "9446": "Kerala",
  "9447": "Kerala",
  "9495": "Kerala",
  "9496": "Kerala",
  "9497": "Kerala"
};
function inferLocationFromText(text) {
  if (!text) return null;
  const lower = text.toLowerCase();
  for (const entry of CITY_KEYWORDS) {
    for (const kw of entry.keywords) {
      const regex = new RegExp(`\\b${kw}\\b`, "i");
      if (regex.test(lower)) {
        return entry.label;
      }
    }
  }
  return null;
}
function inferLocationFromPhone(phoneStr) {
  if (!phoneStr) return null;
  const digits = phoneStr.replace(/\D/g, "");
  const tenDigit = digits.length >= 10 ? digits.slice(-10) : digits;
  if (tenDigit.length === 10) {
    const prefix4 = tenDigit.slice(0, 4);
    if (PHONE_PREFIX_MAP[prefix4]) {
      return PHONE_PREFIX_MAP[prefix4];
    }
    const prefix3 = tenDigit.slice(0, 3);
    for (const [key, loc] of Object.entries(PHONE_PREFIX_MAP)) {
      if (key.startsWith(prefix3)) {
        return loc;
      }
    }
  }
  return null;
}

// server/syncService.ts
var REQUIRED_COLUMNS = [
  "id",
  "Timestamp",
  "Client Name",
  "Quotation Price",
  "Sender Name",
  "Pool Dimensions",
  "Pool Type",
  "Contact Number",
  "Status"
];
var stableQuoteId = (ws, sourceId) => {
  const h = createHash("sha1").update(`crm-quote:${ws}:${sourceId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
var SyncService = class {
  /**
   * Fetches raw CSV from Google Sheet URL or custom content
   */
  static async fetchSheetCsv(sheetId, gid = "0") {
    const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(
      sheetId
    )}/export?format=csv&gid=${encodeURIComponent(gid)}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15e3);
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": "Quotation-FollowUp-Manager/1.0",
          Accept: "text/csv, text/plain, */*"
        },
        signal: controller.signal
      });
      if (!response.ok) {
        throw new Error(
          `Google Sheets responded with HTTP ${response.status}: ${response.statusText}. Please verify that the sheet is shared or accessible.`
        );
      }
      return await response.text();
    } catch (err) {
      if (err.name === "AbortError") {
        throw new Error("Google Sheets request timed out after 15 seconds.");
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }
  /**
   * Main synchronization routine adhering to PRD Sections 7, 8, 9, 12, 13, 14, 36, 37
   */
  static async runSync(options) {
    const workspaceId = options?.workspaceId || DEFAULT_WORKSPACE_ID;
    const settings = db.getSettings(workspaceId);
    const sheetId = options?.sheetId || settings.sheet_id;
    const sheetGid = options?.sheetGid || settings.sheet_gid || "0";
    await db.ensureFresh(workspaceId, 0);
    const syncRun = db.createSyncRun(workspaceId);
    try {
      let csvData = options?.csvContent;
      if (!csvData) {
        if (!sheetId) {
          throw new Error("No Google Sheet ID configured.");
        }
        csvData = await this.fetchSheetCsv(sheetId, sheetGid);
      }
      const parseResult = Papa.parse(csvData, {
        header: true,
        skipEmptyLines: "greedy"
      });
      if (parseResult.errors && parseResult.errors.length > 0) {
        console.warn("CSV parse warnings:", parseResult.errors);
      }
      const rows = parseResult.data;
      const headers = parseResult.meta.fields || [];
      const missingColumns = [];
      for (const reqCol of REQUIRED_COLUMNS) {
        const found = headers.some(
          (h) => h.trim().toLowerCase() === reqCol.toLowerCase()
        );
        if (!found) {
          missingColumns.push(reqCol);
        }
      }
      if (missingColumns.length > 0) {
        throw new Error(
          `Sheet schema validation failed. Missing required columns: ${missingColumns.join(
            ", "
          )}. Expected exactly: ${REQUIRED_COLUMNS.join(", ")}`
        );
      }
      const colMap = {};
      for (const reqCol of REQUIRED_COLUMNS) {
        const matchingHeader = headers.find(
          (h) => h.trim().toLowerCase() === reqCol.toLowerCase()
        );
        colMap[reqCol] = matchingHeader || reqCol;
      }
      const rowsFound = rows.length;
      let createdCount = 0;
      let updatedCount = 0;
      let unchangedCount = 0;
      let failedCount = 0;
      const errorDetails = [];
      const skippedRows = [];
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const todayStr = now.split("T")[0];
      const seenSourceIds = /* @__PURE__ */ new Set();
      const dedupeLosers = /* @__PURE__ */ new Map();
      {
        const termOf = (st) => {
          const u = String(st || "").trim().toUpperCase();
          return u === "WON" || u === "LOST" || u === "CANCELLED" || u === "CANCEL" ? u === "CANCEL" ? "CANCELLED" : u : "";
        };
        const groups = /* @__PURE__ */ new Map();
        for (let j = 0; j < rows.length; j++) {
          const r = rows[j];
          let rId = r[colMap["id"]];
          let rName = r[colMap["Client Name"]];
          let rContact = r[colMap["Contact Number"]];
          let rPrice = r[colMap["Quotation Price"]];
          const rDims = r[colMap["Pool Dimensions"]];
          if (!rName && rId && typeof rId === "string" && rId.includes("_")) {
            const parts = rId.split("_");
            rName = parts[0];
            if (!rContact && parts[1]) rContact = parts[1];
          }
          if (!rPrice && rDims && /^\d+$/.test(String(rDims).trim())) rPrice = rDims;
          const sid = normalizeText(rId);
          const nm = normalizeText(rName);
          if (!sid || !nm) continue;
          const ph = normalizePhone(rContact);
          if (isTrialRecord(nm, ph.normalized, ph.raw)) continue;
          if (/^test[\s-]*only\b/i.test(nm)) continue;
          const date = normalizeDate(r[colMap["Timestamp"]]);
          const price = normalizePrice(rPrice);
          if (!date || !(Number(price) > 0)) continue;
          const key = [normalizeClientBaseName(nm), date, String(price), termOf(normalizeText(r[colMap["Status"]]) || "SENT"), normalizeText(r["OrderId"] || r["order_id"] || "")].join("|");
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push({ sourceId: sid, clientName: nm, phoneRaw: ph.raw, phoneDisplay: ph.display || ph.normalized });
        }
        for (const g of groups.values()) {
          if (g.length < 2) continue;
          let win = g[0];
          for (const cand of g.slice(1)) {
            if (cand.phoneRaw.replace(/\D/g, "").length > win.phoneRaw.replace(/\D/g, "").length) win = cand;
          }
          for (const cand of g) {
            if (cand === win) continue;
            dedupeLosers.set(cand.sourceId, { winnerName: win.clientName, winnerPhone: win.phoneDisplay || win.phoneRaw });
          }
        }
      }
      const followupDaysConfig = (settings.followup_days || "3,7,14,21,30").split(",").map((n) => parseInt(n.trim(), 10)).filter((n) => !isNaN(n) && n > 0);
      const defaultTime = settings.default_time || "10:30";
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        try {
          let rawId = row[colMap["id"]];
          let rawClientName = row[colMap["Client Name"]];
          let rawTimestamp = row[colMap["Timestamp"]];
          let rawPrice = row[colMap["Quotation Price"]];
          let rawSender = row[colMap["Sender Name"]];
          let rawDimensions = row[colMap["Pool Dimensions"]];
          let rawPoolType = row[colMap["Pool Type"]];
          let rawContact = row[colMap["Contact Number"]];
          let rawStatus = row[colMap["Status"]];
          if (!rawClientName && rawId && typeof rawId === "string" && rawId.includes("_")) {
            const parts = rawId.split("_");
            rawClientName = parts[0];
            if (!rawContact && parts[1]) rawContact = parts[1];
          }
          if (!rawPrice && rawDimensions && /^\d+$/.test(String(rawDimensions).trim())) {
            rawPrice = rawDimensions;
          }
          const rawFollowUpDate = row["FollowUpDate"] || row["followup_date"] || row["Follow Up Date"];
          const rawTemperature = row["Temperature"] || row["temperature"];
          const rawNotes = row["Notes"] || row["notes"];
          const rawNextAction = row["NextAction"] || row["next_action"];
          const sourceId = normalizeText(rawId);
          if (!sourceId) {
            skippedRows.push({
              row_number: i + 1,
              reason: "Empty id column (shifted or empty row)",
              raw: row
            });
            throw new Error(`Row #${i + 1} has an empty 'id'`);
          }
          const clientName = normalizeText(rawClientName);
          if (!clientName) {
            skippedRows.push({
              row_number: i + 1,
              source_id: sourceId,
              reason: "Empty Client Name column",
              raw: row
            });
            throw new Error(`Row #${i + 1} (id: ${sourceId}) has an empty 'Client Name'`);
          }
          seenSourceIds.add(sourceId);
          const quotationDateNote = extractNoteFromDateField(rawTimestamp);
          const quotationDate = normalizeDate(rawTimestamp);
          const followUpDateNote = extractNoteFromDateField(rawFollowUpDate);
          const sheetFollowUpDate = rawFollowUpDate && String(rawFollowUpDate).trim() ? normalizeOptionalDate(rawFollowUpDate) : null;
          const quotationPrice = normalizePrice(rawPrice);
          const phoneObj = normalizePhone(rawContact);
          if (/^test[\s-]*only\b/i.test(clientName)) {
            skippedRows.push({
              row_number: i + 1,
              source_id: sourceId,
              client_name: clientName,
              contact_number: phoneObj.display || phoneObj.raw,
              reason: 'Test record (row declares "TEST ONLY" in its name); not imported',
              raw: row
            });
            continue;
          }
          if (isTrialRecord(clientName, phoneObj.normalized, phoneObj.raw)) {
            skippedRows.push({
              row_number: i + 1,
              source_id: sourceId,
              client_name: clientName,
              contact_number: phoneObj.display || phoneObj.raw,
              reason: 'Trial record ("Valued Client" / test contact number)',
              raw: row
            });
            const existingQuotation2 = db.findQuotationBySourceId(sourceId, workspaceId);
            if (existingQuotation2) {
              await db.runOp(
                { kind: "sync.delete-trial", workspaceId, quotationIds: [existingQuotation2.id] },
                () => db.deleteQuotation(existingQuotation2.id, workspaceId)
              );
            }
            continue;
          }
          const poolDimensions = normalizeText(rawDimensions);
          const poolType = normalizeText(rawPoolType);
          const senderName = normalizeText(rawSender);
          const sourceStatus = normalizeText(rawStatus) || "SENT";
          const upperStatus = sourceStatus.toUpperCase();
          let mappedAppStatus = "New";
          if (upperStatus === "WON") {
            mappedAppStatus = "Won";
          } else if (upperStatus === "LOST") {
            mappedAppStatus = "Lost";
          } else if (upperStatus === "CANCELLED" || upperStatus === "CANCEL") {
            mappedAppStatus = "Cancelled";
          }
          const dupLoser = dedupeLosers.get(sourceId);
          if (dupLoser) {
            skippedRows.push({
              row_number: i + 1,
              source_id: sourceId,
              client_name: clientName,
              contact_number: phoneObj.display || phoneObj.raw,
              reason: `Duplicate of ${dupLoser.winnerName} (${dupLoser.winnerPhone}) - merged into complete record`,
              raw: row
            });
            unchangedCount++;
            continue;
          }
          const ageDaysForTemp = calculateQuotationAgeDays(quotationDate);
          let initialTemperature = mappedAppStatus === "Lost" || mappedAppStatus === "Cancelled" ? "cold" : ageDaysForTemp > 45 ? "cold" : ageDaysForTemp <= 7 && quotationPrice >= 1e6 ? "hot" : "warm";
          if (rawTemperature) {
            const t = String(rawTemperature).trim().toLowerCase();
            if (t === "hot" || t === "cold" || t === "warm") {
              initialTemperature = t;
            }
          }
          const noteParts = [
            rawNotes && String(rawNotes).trim() ? String(rawNotes).trim() : null,
            quotationDateNote ? `[Sheet Date Note]: ${quotationDateNote}` : null,
            followUpDateNote ? `[Sheet Follow-Up Note]: ${followUpDateNote}` : null
          ].filter(Boolean);
          const initialNotes = noteParts.length > 0 ? noteParts.join("\n") : null;
          const rawLocation = row["Location"] || row["location"] || row["City"] || row["city"] || row["Region"] || row["region"];
          const explicitLocation = normalizeText(rawLocation);
          const inferredLocation = explicitLocation || inferLocationFromText(initialNotes) || inferLocationFromText(clientName) || inferLocationFromPhone(phoneObj.raw || phoneObj.normalized);
          const upsertClientNow = () => db.upsertClient(
            {
              name: clientName,
              phone: phoneObj.display || phoneObj.normalized,
              contact_number_raw: phoneObj.raw,
              location: inferredLocation || null
            },
            workspaceId
          );
          const existingQuotation = db.findQuotationBySourceId(sourceId, workspaceId);
          if (existingQuotation) {
            let targetAppStatus = existingQuotation.app_status;
            if (upperStatus === "WON") {
              targetAppStatus = "Won";
            } else if (upperStatus === "LOST") {
              targetAppStatus = "Lost";
            } else if (upperStatus === "CANCELLED" || upperStatus === "CANCEL") {
              targetAppStatus = "Cancelled";
            }
            const TERMINAL_SRC = ["WON", "LOST", "CANCELLED", "CANCEL"];
            const normTerm = (s) => s === "CANCEL" ? "CANCELLED" : s;
            const existingSrcUpper = (existingQuotation.source_status || "").trim().toUpperCase();
            const existingSrcTerminal = TERMINAL_SRC.includes(existingSrcUpper);
            const existingAppTerminal = ["Won", "Lost", "Cancelled"].includes(existingQuotation.app_status);
            let statusConflict = false;
            if (existingSrcTerminal && normTerm(upperStatus) !== normTerm(existingSrcUpper)) {
              statusConflict = true;
              skippedRows.push({
                row_number: i + 1,
                source_id: sourceId,
                client_name: clientName,
                contact_number: phoneObj.display || phoneObj.raw,
                reason: `CONFLICT: sheet Status is "${sourceStatus}" but the CRM recorded "${existingQuotation.source_status}" (stage "${existingQuotation.app_status}"). Kept the recorded outcome and changed no status; review and correct it in one place.`,
                raw: row
              });
              targetAppStatus = existingQuotation.app_status;
            } else if (!existingSrcTerminal && !TERMINAL_SRC.includes(upperStatus) && existingAppTerminal) {
              statusConflict = true;
              skippedRows.push({
                row_number: i + 1,
                source_id: sourceId,
                client_name: clientName,
                contact_number: phoneObj.display || phoneObj.raw,
                reason: `CONFLICT: app stage is "${existingQuotation.app_status}" but the sheet Status ("${sourceStatus}") and CRM source status ("${existingQuotation.source_status}") do not confirm it. Kept the recorded stage; review manually.`,
                raw: row
              });
              targetAppStatus = existingQuotation.app_status;
            }
            const incomingPhone = phoneObj.display || phoneObj.normalized;
            const safeContactNumber = isValidPhone(incomingPhone) ? incomingPhone : isValidPhone(existingQuotation.contact_number) ? existingQuotation.contact_number : "";
            const safeContactRaw = isValidPhone(incomingPhone) ? phoneObj.raw : isValidPhone(existingQuotation.contact_number) ? existingQuotation.contact_number_raw || phoneObj.raw : phoneObj.raw;
            const sheetFieldUpdates = {
              client_name: clientName,
              quotation_price: quotationPrice,
              sender_name: senderName,
              pool_dimensions: poolDimensions,
              pool_type: poolType,
              contact_number: safeContactNumber,
              contact_number_raw: safeContactRaw,
              source_present: true
            };
            if (!statusConflict) {
              sheetFieldUpdates.source_status = sourceStatus;
              if (targetAppStatus !== existingQuotation.app_status) {
                sheetFieldUpdates.app_status = targetAppStatus;
              }
            }
            const updOp = await db.runOp({ kind: "sync.update-quote", workspaceId, quotationIds: [existingQuotation.id] }, () => {
              const upd = db.updateQuotationSheetFields(
                existingQuotation.id,
                sheetFieldUpdates,
                workspaceId
              );
              if (upd.changed) {
                db.updateQuotationSheetFields(
                  existingQuotation.id,
                  { source_last_seen_at: now, source_updated_at: now },
                  workspaceId
                );
              }
              let appChanged = false;
              if (initialNotes && (!existingQuotation.internal_notes || !existingQuotation.internal_notes.includes(initialNotes))) {
                const mergedNotes = existingQuotation.internal_notes ? `${existingQuotation.internal_notes}
${initialNotes}` : initialNotes;
                db.updateQuotationAppFields(existingQuotation.id, { internal_notes: mergedNotes }, workspaceId);
                appChanged = true;
              }
              if (!existingQuotation.location && inferredLocation) {
                db.updateQuotationAppFields(existingQuotation.id, { location: inferredLocation }, workspaceId);
                appChanged = true;
              }
              return { changed: upd.changed || appChanged };
            });
            const changed = !!(updOp.result && updOp.result.changed);
            if (changed) {
              updatedCount++;
            } else {
              unchangedCount++;
            }
            continue;
          }
          const newOp = await db.runOp({ kind: "sync.new-quote", opId: `sync-new:${workspaceId}:${sourceId}`, workspaceId, quotationIds: [stableQuoteId(workspaceId, String(sourceId))] }, () => {
            if (db.getQuotationById(stableQuoteId(workspaceId, String(sourceId)), workspaceId)) return { id: stableQuoteId(workspaceId, String(sourceId)), existed: true };
            const client = upsertClientNow();
            const newQuote = db.insertQuotation(
              {
                ...{ id: stableQuoteId(workspaceId, String(sourceId)) },
                workspace_id: workspaceId,
                source_id: sourceId,
                client_id: client.id,
                quotation_date: quotationDate,
                client_name: clientName,
                quotation_price: quotationPrice,
                sender_name: senderName,
                pool_dimensions: poolDimensions,
                pool_type: poolType,
                contact_number: phoneObj.display || phoneObj.normalized,
                contact_number_raw: phoneObj.raw,
                source_status: sourceStatus,
                temperature: initialTemperature,
                priority: "normal",
                app_status: mappedAppStatus,
                source_present: true,
                source_last_seen_at: now,
                source_updated_at: now,
                archived_at: null,
                internal_notes: initialNotes,
                location: inferredLocation || null
              },
              workspaceId
            );
            if (sheetFollowUpDate) {
              db.createFollowUp(
                {
                  quotation_id: newQuote.id,
                  scheduled_date: sheetFollowUpDate,
                  scheduled_time: defaultTime,
                  type: "Call",
                  notes: rawNextAction ? rawNextAction.trim() : null
                },
                workspaceId
              );
            } else {
              const ageDays = calculateQuotationAgeDays(quotationDate);
              if (ageDays <= 7) {
                const target = new Date(quotationDate);
                target.setDate(target.getDate() + 3);
                const targetDateStr = target.toISOString().split("T")[0];
                db.createFollowUp(
                  {
                    quotation_id: newQuote.id,
                    scheduled_date: targetDateStr,
                    scheduled_time: defaultTime,
                    type: "Call",
                    notes: null
                  },
                  workspaceId
                );
              }
            }
            return { id: newQuote.id };
          });
          if (newOp.replayed || newOp.conflict) {
            unchangedCount++;
            continue;
          }
          createdCount++;
        } catch (rowErr) {
          failedCount++;
          errorDetails.push({
            source_id: row?.[colMap["id"]] || void 0,
            client_name: row?.[colMap["Client Name"]] || void 0,
            error: rowErr.message || "Row processing error",
            raw: row
          });
        }
      }
      db.sanitizeAndDeduplicateStore(workspaceId);
      let finalStatus = "completed";
      if (failedCount > 0) {
        finalStatus = createdCount + updatedCount + unchangedCount > 0 ? "completed_with_errors" : "failed";
      }
      const completedRun = db.updateSyncRun(
        syncRun.id,
        {
          completed_at: (/* @__PURE__ */ new Date()).toISOString(),
          rows_found: rowsFound,
          records_created: createdCount,
          records_updated: updatedCount,
          records_unchanged: unchangedCount,
          records_failed: failedCount,
          status: finalStatus,
          error_details: errorDetails,
          skipped_rows: skippedRows,
          error_message: failedCount > 0 ? `${failedCount} row(s) failed during sync.` : null
        },
        workspaceId
      );
      return await db.persistSyncRun(completedRun);
    } catch (fatalErr) {
      console.error("Fatal sync failure:", fatalErr);
      return await db.persistSyncRun(
        db.updateSyncRun(
          syncRun.id,
          {
            completed_at: (/* @__PURE__ */ new Date()).toISOString(),
            status: "failed",
            error_message: fatalErr.message || "Fatal synchronization failure"
          },
          workspaceId
        )
      );
    }
  }
};

// server/app.ts
var hydrationPromise = null;
async function ensureDataReady() {
  if (db.getQuotations(DEFAULT_WORKSPACE_ID).length > 0) return;
  if (!hydrationPromise) {
    hydrationPromise = (async () => {
      try {
        const hydrated = await db.hydrateFromSupabase(DEFAULT_WORKSPACE_ID);
        if (!hydrated && !db.getSupabaseStatus().connected && db.getQuotations(DEFAULT_WORKSPACE_ID).length === 0) {
          await SyncService.runSync({ workspaceId: DEFAULT_WORKSPACE_ID });
        }
      } catch (e) {
        console.warn("[Data Init Warning]", e);
      } finally {
        hydrationPromise = null;
      }
    })();
  }
  await hydrationPromise;
}
function createExpressApp() {
  const app = express();
  app.use(express.json({ limit: "10mb" }));
  app.use((_req, res, next) => {
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
    next();
  });
  app.use(async (req, res, next) => {
    try {
      if (db.getQuotations(DEFAULT_WORKSPACE_ID).length === 0) {
        await ensureDataReady();
      }
    } catch (e) {
      console.warn("[Cold-start hydration warning]", e);
    }
    next();
  });
  app.use(async (req, _res, next) => {
    try {
      if (req.method === "GET" && !/\/(health|sync|settings|supabase)/.test(req.path)) {
        await db.ensureFresh(DEFAULT_WORKSPACE_ID);
        if (db.freshness.error) {
          _res.setHeader("X-Data-Stale", "1");
          _res.setHeader("X-Data-Age-Seconds", String(Math.round((Date.now() - db.freshness.okAt) / 1e3)));
        }
      }
    } catch (e) {
      console.warn("[Freshness warning]", e);
    }
    next();
  });
  const opIdOf = (req) => {
    const h = req.header("x-op-id") || req.body && req.body.op_id;
    return typeof h === "string" && h.length >= 8 && h.length <= 100 ? "ui-" + h : void 0;
  };
  const intentOf = (req) => {
    const { op_id, ...rest } = req.body || {};
    return `${req.method} ${req.baseUrl}${req.path} ${JSON.stringify(rest)}`;
  };
  const saveFailed = (res, err) => res.status(/changed by someone else|already used for a different request/.test(err?.message || "") ? 409 : /not installed|Could not save|Could not read/.test(err?.message || "") ? 503 : 400).json({ error: err.message });
  const OPEN = ["Scheduled", "Due", "Overdue"];
  const NF = "NOT_FOUND";
  const runRoute = async (req, res, spec, mutate, shape = (r) => r) => {
    try {
      const op = await db.runOp({ kind: spec.kind, opId: opIdOf(req), intent: intentOf(req), quotationIds: spec.quotationIds }, () => {
        const r = mutate();
        if (r === null || r === void 0 || r === false) throw new Error(NF);
        return r;
      });
      if (op.replayed) res.setHeader("X-Op-Replayed", "1");
      res.status(spec.status || 200).json(shape(op.result));
    } catch (err) {
      if (err?.message === NF) return res.status(404).json({ error: spec.notFound || "Not found" });
      saveFailed(res, err);
    }
  };
  const apiRouter = express.Router();
  let healthCache = null;
  apiRouter.get("/health", async (req, res) => {
    if (!healthCache || Date.now() - healthCache.at > 6e4) {
      const a = await db.atomicSaveStatus().catch(() => ({ keyRole: db.keyRole, crmOpsReadable: false }));
      healthCache = { at: Date.now(), atomic: { keyRole: a.keyRole, ready: !!a.crmOpsReadable } };
    }
    res.setHeader("Cache-Control", "public, max-age=60");
    res.json({
      status: "ok",
      supabase: db.getSupabaseStatus(),
      atomicSave: healthCache.atomic,
      timestamp: (/* @__PURE__ */ new Date()).toISOString()
    });
  });
  apiRouter.get("/dashboard", (req, res) => {
    try {
      let quotations = db.getQuotations(DEFAULT_WORKSPACE_ID).filter(
        (q) => !isTrialRecord(q.client_name, q.contact_number, q.contact_number_raw)
      );
      let followups = db.getFollowUps(DEFAULT_WORKSPACE_ID);
      const sender = req.query.sender || req.query.user;
      if (sender && sender !== "All") {
        quotations = quotations.filter(
          (q) => q.sender_name && q.sender_name.toLowerCase().includes(sender.toLowerCase())
        );
      }
      followups = followups.filter((f) => {
        const q = quotations.find((quote) => quote.id === f.quotation_id);
        return Boolean(q);
      });
      const activeStatuses = [
        "New",
        "Active",
        "In Discussion",
        "Waiting for Client",
        "On Hold"
      ];
      const totalQuotations = quotations.length;
      const activeQuotations = quotations.filter((q) => activeStatuses.includes(q.app_status));
      const wonQuotations = quotations.filter((q) => q.app_status === "Won");
      const lostQuotations = quotations.filter((q) => q.app_status === "Lost" || q.app_status === "Cancelled");
      const latestActiveByClient = /* @__PURE__ */ new Map();
      for (const q of activeQuotations) {
        const key = q.client_id || normalizeClientBaseName(q.client_name) || q.id;
        const existing = latestActiveByClient.get(key);
        if (!existing || (q.quotation_date || "") > (existing.quotation_date || "")) {
          latestActiveByClient.set(key, q);
        }
      }
      const uniqueActiveQuotes = Array.from(latestActiveByClient.values());
      const activeQuotedValue = uniqueActiveQuotes.reduce((sum, q) => sum + (q.quotation_price || 0), 0);
      const wonQuotedValue = wonQuotations.reduce((sum, q) => sum + (q.quotation_price || 0), 0);
      const hotValue = uniqueActiveQuotes.filter((q) => q.temperature === "hot").reduce((sum, q) => sum + (q.quotation_price || 0), 0);
      const warmValue = uniqueActiveQuotes.filter((q) => q.temperature === "warm").reduce((sum, q) => sum + (q.quotation_price || 0), 0);
      const coldValue = uniqueActiveQuotes.filter((q) => q.temperature === "cold").reduce((sum, q) => sum + (q.quotation_price || 0), 0);
      const todayStr = (/* @__PURE__ */ new Date()).toISOString().split("T")[0];
      const activeFupByQuote = /* @__PURE__ */ new Map();
      for (const f of followups) {
        if (!["Scheduled", "Due", "Overdue"].includes(f.status)) continue;
        const existing = activeFupByQuote.get(f.quotation_id);
        if (!existing) {
          activeFupByQuote.set(f.quotation_id, f);
        } else {
          const fFut = f.scheduled_date > todayStr ? 1 : 0;
          const eFut = existing.scheduled_date > todayStr ? 1 : 0;
          if (fFut > eFut || fFut === eFut && (f.updated_at || "") > (existing.updated_at || "")) {
            activeFupByQuote.set(f.quotation_id, f);
          }
        }
      }
      const dedupActiveFollowups = Array.from(activeFupByQuote.values());
      const overdueFollowups = dedupActiveFollowups.filter((f) => f.status === "Overdue");
      const dueTodayFollowups = dedupActiveFollowups.filter((f) => f.status === "Due");
      const upcomingFollowups = dedupActiveFollowups.filter((f) => f.status === "Scheduled");
      const quotationsWithNoNextAction = activeQuotations.filter((q) => {
        const hasFutureFollowup = activeFupByQuote.has(q.id);
        if (hasFutureFollowup) return false;
        const hasActionTaken = followups.some(
          (f) => f.quotation_id === q.id && f.status === "Completed"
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
          hot: { count: uniqueActiveQuotes.filter((q) => q.temperature === "hot").length, value: hotValue },
          warm: { count: uniqueActiveQuotes.filter((q) => q.temperature === "warm").length, value: warmValue },
          cold: { count: uniqueActiveQuotes.filter((q) => q.temperature === "cold").length, value: coldValue }
        }
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.get("/quotations", (req, res) => {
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
        sort
      } = req.query;
      if (search) {
        const q = search.trim().toLowerCase();
        list = list.filter(
          (item) => item.client_name.toLowerCase().includes(q) || item.contact_number.toLowerCase().includes(q) || item.contact_number_raw && item.contact_number_raw.includes(q) || item.pool_dimensions && item.pool_dimensions.toLowerCase().includes(q) || item.pool_type && item.pool_type.toLowerCase().includes(q) || item.sender_name && item.sender_name.toLowerCase().includes(q)
        );
      }
      if (status && status !== "All") {
        list = list.filter((item) => item.app_status.toLowerCase() === status.toLowerCase());
      }
      if (temperature && temperature !== "All") {
        list = list.filter((item) => item.temperature.toLowerCase() === temperature.toLowerCase());
      }
      if (priority && priority !== "All") {
        list = list.filter((item) => item.priority.toLowerCase() === priority.toLowerCase());
      }
      if (pool_type && pool_type !== "All") {
        list = list.filter(
          (item) => item.pool_type && item.pool_type.toLowerCase() === pool_type.toLowerCase()
        );
      }
      if (sender && sender !== "All") {
        list = list.filter(
          (item) => item.sender_name && item.sender_name.toLowerCase() === sender.toLowerCase()
        );
      }
      if (followup) {
        if (followup === "Overdue") {
          list = list.filter((item) => item.next_followup?.status === "Overdue");
        } else if (followup === "Due Today") {
          list = list.filter((item) => item.next_followup?.status === "Due");
        } else if (followup === "Upcoming") {
          list = list.filter((item) => item.next_followup?.status === "Scheduled");
        } else if (followup === "No Next Action") {
          list = list.filter((item) => !item.next_followup);
        }
      }
      if (age) {
        if (age === "0-7") {
          list = list.filter((item) => (item.age_days || 0) <= 7);
        } else if (age === "8-14") {
          list = list.filter((item) => (item.age_days || 0) >= 8 && (item.age_days || 0) <= 14);
        } else if (age === "15-30") {
          list = list.filter((item) => (item.age_days || 0) >= 15 && (item.age_days || 0) <= 30);
        } else if (age === "30+") {
          list = list.filter((item) => (item.age_days || 0) > 30);
        }
      }
      if (sort) {
        if (sort === "newest") {
          list.sort((a, b) => b.quotation_date.localeCompare(a.quotation_date));
        } else if (sort === "oldest") {
          list.sort((a, b) => a.quotation_date.localeCompare(b.quotation_date));
        } else if (sort === "highest_value") {
          list.sort((a, b) => (b.quotation_price || 0) - (a.quotation_price || 0));
        } else if (sort === "lowest_value") {
          list.sort((a, b) => (a.quotation_price || 0) - (b.quotation_price || 0));
        } else if (sort === "client_name") {
          list.sort((a, b) => a.client_name.localeCompare(b.client_name));
        } else if (sort === "next_followup") {
          list.sort((a, b) => {
            const dateA = a.next_followup ? a.next_followup.scheduled_date : "9999-99-99";
            const dateB = b.next_followup ? b.next_followup.scheduled_date : "9999-99-99";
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
          senders: uniqueSenders
        }
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.get("/quotations/:id", (req, res) => {
    try {
      const quote = db.getQuotationById(req.params.id, DEFAULT_WORKSPACE_ID);
      if (!quote) {
        return res.status(404).json({ error: "Quotation not found" });
      }
      const client = quote.client_id ? db.getClientById(quote.client_id, DEFAULT_WORKSPACE_ID) : null;
      const followups = db.getFollowUpsByQuotationId(quote.id, DEFAULT_WORKSPACE_ID);
      const activities = db.getActivitiesByQuotationId(quote.id, DEFAULT_WORKSPACE_ID);
      res.json({
        quotation: quote,
        client,
        followups,
        activities,
        ...quote
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.patch("/quotations/:id", (req, res) => {
    const { app_status, temperature, priority, internal_notes, location } = req.body;
    const updates = {};
    if (app_status) updates.app_status = app_status;
    if (temperature) updates.temperature = temperature;
    if (priority) updates.priority = priority;
    if (internal_notes !== void 0) updates.internal_notes = internal_notes;
    if (location !== void 0) updates.location = location;
    return runRoute(
      req,
      res,
      { kind: "quotation.update", quotationIds: [req.params.id], notFound: "Quotation not found" },
      () => db.updateQuotation(req.params.id, updates, DEFAULT_WORKSPACE_ID)
    );
  });
  apiRouter.post("/quotations/:id/status", (req, res) => {
    const { status, reason } = req.body;
    if (!["Won", "Lost", "Cancelled", "Active", "In Discussion", "Waiting for Client", "On Hold"].includes(status)) {
      return res.status(400).json({ error: "Invalid status" });
    }
    return runRoute(req, res, { kind: "quotation.status", quotationIds: [req.params.id], notFound: "Quotation not found" }, () => {
      const quote = db.getQuotationById(req.params.id, DEFAULT_WORKSPACE_ID);
      if (!quote) return null;
      const updates = { app_status: status };
      if (reason) {
        updates.internal_notes = quote.internal_notes ? `${quote.internal_notes}
[Status update note]: ${reason}` : `[Status update note]: ${reason}`;
      }
      return db.updateQuotation(req.params.id, updates, DEFAULT_WORKSPACE_ID);
    });
  });
  apiRouter.post("/quotations/:id/action", (req, res) => {
    const { type, outcome, notes, app_status, temperature } = req.body;
    return runRoute(
      req,
      res,
      { kind: "quotation.action", quotationIds: [req.params.id], notFound: "Quotation not found" },
      () => {
        const r = db.logQuotationAction(
          req.params.id,
          { type: type || "Call", outcome: outcome || "Spoke to client", notes, app_status, temperature },
          DEFAULT_WORKSPACE_ID
        );
        return { followup: r.followup, quotation: r.quotation };
      }
    );
  });
  apiRouter.post("/quotations/:id/quote-pdf", (req, res) => {
    const configured = process.env.QUOTE_PDF_WRITE_KEY || "";
    if (configured.length < 24) return res.status(503).json({ error: "Quote PDF attachment is not enabled" });
    const supplied = String(req.header("x-quote-pdf-key") || "");
    const a = Buffer.from(supplied);
    const b = Buffer.from(configured);
    if (a.length !== b.length || !nodeCrypto.timingSafeEqual(a, b)) return res.status(401).json({ error: "Not allowed" });
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const allowed = ["drive_file_id", "ast_ref", "generated_at", "calc_price", "crm_price_at_generation", "calc_model"];
    if (Object.keys(body).some((k) => !allowed.includes(k))) return res.status(400).json({ error: "Unknown field" });
    const { drive_file_id, ast_ref, generated_at, calc_price, crm_price_at_generation, calc_model } = body;
    const int = (v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1e9;
    if (typeof drive_file_id !== "string" || !/^[A-Za-z0-9_-]{20,100}$/.test(drive_file_id)) return res.status(400).json({ error: "Invalid drive_file_id" });
    if (typeof ast_ref !== "string" || !/^AST-\d{4}-\d{4}-[BSM]$/.test(ast_ref)) return res.status(400).json({ error: "Invalid ast_ref" });
    const validDay = (v) => {
      const m = typeof v === "string" ? /^(\d{4})-(\d{2})-(\d{2})(T00:00:00(\.0+)?Z)?$/.exec(v) : null;
      if (!m) return false;
      const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
      return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
    };
    if (!validDay(generated_at)) return res.status(400).json({ error: "Invalid generated_at" });
    if (!int(calc_price) || !int(crm_price_at_generation)) return res.status(400).json({ error: "Invalid price" });
    if (!["aston", "steela", "move"].includes(calc_model)) return res.status(400).json({ error: "Invalid calc_model" });
    return runRoute(req, res, { kind: "quotation.quote_pdf", quotationIds: [req.params.id], notFound: "Quotation not found" }, () => {
      if (!db.getQuotationById(req.params.id, DEFAULT_WORKSPACE_ID)) return null;
      const prior = db.getActivitiesByQuotationId(req.params.id, DEFAULT_WORKSPACE_ID).filter((x) => x.metadata && x.metadata.kind === "quote_pdf");
      const same = prior.find((x) => x.metadata.drive_file_id === drive_file_id);
      if (same) return { activity: same, existing: true };
      if (prior.length >= 5) throw new Error("Too many quote PDFs on this quotation");
      const act = db.addActivity({
        workspace_id: DEFAULT_WORKSPACE_ID,
        quotation_id: req.params.id,
        activity_type: "note_added",
        description: `Calculator quote PDF attached (${ast_ref}), newly generated ${generated_at.slice(0, 10)}`,
        metadata: { kind: "quote_pdf", drive_file_id, ast_ref, generated_at, calc_price, crm_price_at_generation, calc_model }
      });
      return { activity: act, existing: false };
    });
  });
  apiRouter.post("/quotations/:id/archive", (req, res) => {
    return runRoute(
      req,
      res,
      { kind: "quotation.archive", quotationIds: [req.params.id], notFound: "Quotation not found" },
      () => db.archiveQuotation(req.params.id, DEFAULT_WORKSPACE_ID),
      (q) => ({ success: true, quotation: q })
    );
  });
  apiRouter.delete("/quotations/:id", (req, res) => {
    return runRoute(
      req,
      res,
      { kind: "quotation.delete", quotationIds: [req.params.id], notFound: "Quotation not found" },
      () => db.deleteQuotation(req.params.id, DEFAULT_WORKSPACE_ID),
      () => ({ success: true })
    );
  });
  apiRouter.post("/quotations", (req, res) => {
    const { client_name, contact_number, quotation_price } = req.body;
    if (!client_name || !contact_number || quotation_price === void 0) {
      return res.status(400).json({ error: "client_name, contact_number, and quotation_price are required" });
    }
    return runRoute(req, res, { kind: "quotation.create", status: 201 }, () => db.createDirectQuotation(req.body, DEFAULT_WORKSPACE_ID));
  });
  apiRouter.get("/followups", (req, res) => {
    try {
      let followups = db.getFollowUps(DEFAULT_WORKSPACE_ID);
      const { tab, quotation_id, date, status } = req.query;
      if (quotation_id) {
        followups = followups.filter((f) => f.quotation_id === quotation_id);
      }
      if (date) {
        followups = followups.filter((f) => f.scheduled_date === date);
      }
      if (status && status !== "All") {
        followups = followups.filter((f) => f.status.toLowerCase() === status.toLowerCase());
      }
      if (tab) {
        if (tab === "today") {
          followups = followups.filter((f) => f.status === "Due");
        } else if (tab === "overdue") {
          followups = followups.filter((f) => f.status === "Overdue");
        } else if (tab === "upcoming") {
          followups = followups.filter((f) => f.status === "Scheduled");
        } else if (tab === "completed") {
          followups = followups.filter((f) => f.status === "Completed");
        }
      }
      const sender = req.query.sender || req.query.user;
      if (sender && sender !== "All") {
        const quotes = db.getQuotations(DEFAULT_WORKSPACE_ID);
        followups = followups.filter((f) => {
          const q = quotes.find((quote) => quote.id === f.quotation_id);
          return q && q.sender_name && q.sender_name.toLowerCase().includes(sender.toLowerCase());
        });
      }
      followups.sort((a, b) => {
        if (a.status === "Overdue" && b.status !== "Overdue") return -1;
        if (b.status === "Overdue" && a.status !== "Overdue") return 1;
        if (a.status === "Due" && b.status !== "Due") return -1;
        if (b.status === "Due" && a.status !== "Due") return 1;
        return a.scheduled_date.localeCompare(b.scheduled_date);
      });
      res.json(followups);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.post("/followups", async (req, res) => {
    try {
      const { quotation_id, scheduled_date, scheduled_time, type, notes } = req.body;
      if (!quotation_id || !scheduled_date) {
        return res.status(400).json({ error: "quotation_id and scheduled_date are required" });
      }
      const data = { quotation_id, scheduled_date, scheduled_time: scheduled_time || "10:30", type: type || "Call", notes };
      const op = await db.runOp(
        {
          kind: "followup.create",
          opId: opIdOf(req),
          intent: intentOf(req),
          quotationIds: [quotation_id],
          guards: [{ guard: "no_open_like", quotation_id, scheduled_date, scheduled_time: data.scheduled_time, type: data.type }]
        },
        () => db.createFollowUp(data, DEFAULT_WORKSPACE_ID)
      );
      if (op.conflict) {
        const existing = db.getAllFollowUpsRaw(DEFAULT_WORKSPACE_ID).find((f) => f.quotation_id === quotation_id && f.scheduled_date === scheduled_date && (f.scheduled_time || "10:30") === data.scheduled_time && (f.type || "Call") === data.type && OPEN.includes(f.status));
        return res.status(200).json(existing || { error: "An identical open follow-up already exists" });
      }
      if (op.replayed) res.setHeader("X-Op-Replayed", "1");
      res.status(op.replayed ? 200 : 201).json(op.result);
    } catch (err) {
      saveFailed(res, err);
    }
  });
  const handleFollowupComplete = async (req, res) => {
    try {
      const { outcome, notes, next_followup_date, next_followup_time, next_followup_type, temperature, app_status } = req.body;
      if (!outcome) {
        return res.status(400).json({ error: "Outcome is required to log follow-up completion" });
      }
      let nextAction = void 0;
      if (req.body.nextAction) {
        nextAction = req.body.nextAction;
      } else if (next_followup_date) {
        nextAction = { type: "custom", customDate: next_followup_date, customTime: next_followup_time || "10:30", followupType: next_followup_type || "Call" };
      }
      const id = req.params.id;
      const op = await db.runOp(
        {
          kind: "followup.complete",
          opId: opIdOf(req),
          intent: intentOf(req),
          followupIds: [id],
          guards: [{ guard: "followup_status_in", id, status_in: OPEN }]
        },
        () => {
          const result = db.completeFollowUp(id, { outcome, notes, nextAction }, DEFAULT_WORKSPACE_ID);
          const finalTemp = outcome === "Not interested" ? "cold" : temperature;
          const finalStatus = outcome === "Not interested" ? "Lost" : app_status;
          const quoteId = result?.completed?.quotation_id;
          if (quoteId && (finalTemp || finalStatus)) {
            db.updateQuotation(quoteId, { temperature: finalTemp, app_status: finalStatus }, DEFAULT_WORKSPACE_ID);
          }
          return result;
        }
      );
      if (op.conflict) {
        const done = db.getAllFollowUpsRaw(DEFAULT_WORKSPACE_ID).find((f) => f.id === id);
        if (!done) return res.status(404).json({ error: "Follow-up not found" });
        return res.json({ success: true, alreadyCompleted: true, completed: done, followup: done, nextFollowup: null });
      }
      const r = op.result;
      if (op.replayed) res.setHeader("X-Op-Replayed", "1");
      res.json({ success: true, replayed: op.replayed, completed: r.completed, followup: r.completed, nextFollowup: r.nextFollowup });
    } catch (err) {
      saveFailed(res, err);
    }
  };
  apiRouter.post("/followups/:id/complete", handleFollowupComplete);
  apiRouter.post("/followups/:id/done", handleFollowupComplete);
  apiRouter.post("/followups/:id/reschedule", async (req, res) => {
    try {
      const { scheduled_date, scheduled_time, reason, newDate, newTime, notes } = req.body;
      const targetDate = scheduled_date || newDate;
      const targetTime = scheduled_time || newTime || "10:30";
      const targetReason = reason || notes;
      if (!targetDate) {
        return res.status(400).json({ error: "scheduled_date or newDate is required" });
      }
      const id = req.params.id;
      const op = await db.runOp(
        { kind: "followup.reschedule", opId: opIdOf(req), intent: intentOf(req), followupIds: [id], guards: [{ guard: "followup_status_in", id, status_in: OPEN }] },
        () => db.rescheduleFollowUp(id, targetDate, targetTime, targetReason, DEFAULT_WORKSPACE_ID)
      );
      if (op.conflict) {
        const cur = db.getAllFollowUpsRaw(DEFAULT_WORKSPACE_ID).find((f) => f.id === id);
        return res.status(409).json({ error: "Follow-up is no longer open (already completed or changed)", followup: cur || null });
      }
      res.json(op.result);
    } catch (err) {
      saveFailed(res, err);
    }
  });
  apiRouter.post("/followups/:id/cancel", async (req, res) => {
    try {
      const id = req.params.id;
      const op = await db.runOp(
        { kind: "followup.cancel", opId: opIdOf(req), intent: intentOf(req), followupIds: [id], guards: [{ guard: "followup_status_in", id, status_in: OPEN }] },
        () => db.cancelFollowUp(id, DEFAULT_WORKSPACE_ID)
      );
      if (op.conflict) {
        const cur = db.getAllFollowUpsRaw(DEFAULT_WORKSPACE_ID).find((f) => f.id === id);
        return res.status(409).json({ error: "Follow-up is no longer open", followup: cur || null });
      }
      res.json(op.result);
    } catch (err) {
      saveFailed(res, err);
    }
  });
  apiRouter.post("/followups/bulk-assign", async (req, res) => {
    try {
      const { followupIds, senderName } = req.body;
      if (!Array.isArray(followupIds) || !senderName) {
        return res.status(400).json({ error: "followupIds array and senderName are required" });
      }
      const op = await db.runOp(
        { kind: "followup.bulk-assign", opId: opIdOf(req), intent: intentOf(req), followupIds },
        () => db.bulkAssignFollowUps(followupIds, senderName, DEFAULT_WORKSPACE_ID)
      );
      res.json(op.result);
    } catch (err) {
      saveFailed(res, err);
    }
  });
  apiRouter.post("/followups/bulk-reschedule", async (req, res) => {
    try {
      const { followupIds, scheduledDate, notes } = req.body;
      if (!Array.isArray(followupIds) || !scheduledDate) {
        return res.status(400).json({ error: "followupIds array and scheduledDate are required" });
      }
      const op = await db.runOp(
        { kind: "followup.bulk-reschedule", opId: opIdOf(req), intent: intentOf(req), followupIds, guards: followupIds.map((id) => ({ guard: "followup_status_in", id, status_in: OPEN })) },
        () => db.bulkRescheduleFollowUps(followupIds, scheduledDate, notes, DEFAULT_WORKSPACE_ID)
      );
      if (op.conflict) return res.status(409).json({ error: "One or more follow-ups changed since you opened them. Reload and retry." });
      res.json(op.result);
    } catch (err) {
      saveFailed(res, err);
    }
  });
  apiRouter.get("/calendar/events", (req, res) => {
    try {
      const events = db.getCalendarEvents(DEFAULT_WORKSPACE_ID);
      res.json(events);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.post("/calendar/sync", (req, res) => {
    try {
      const {
        followup_id,
        provider,
        external_event_id,
        calendar_id,
        status,
        start_at,
        end_at,
        html_link
      } = req.body;
      if (!followup_id || !start_at || !end_at) {
        return res.status(400).json({ error: "followup_id, start_at, and end_at are required" });
      }
      return runRoute(
        req,
        res,
        { kind: "calendar.sync", quotationIds: db.getAllFollowUpsRaw(DEFAULT_WORKSPACE_ID).filter((f) => f.id === followup_id).map((f) => f.quotation_id) },
        () => db.upsertCalendarEvent(
          {
            followup_id,
            provider: provider || "google",
            external_event_id,
            calendar_id: calendar_id || "primary",
            status: status || "active",
            start_at,
            end_at,
            html_link
          },
          DEFAULT_WORKSPACE_ID
        )
      );
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.delete("/calendar/events/:followup_id", (req, res) => {
    return runRoute(req, res, { kind: "calendar.delete" }, () => ({ success: db.deleteCalendarEvent(req.params.followup_id, DEFAULT_WORKSPACE_ID) }));
  });
  apiRouter.get("/clients", (req, res) => {
    try {
      const clients = db.getClients(DEFAULT_WORKSPACE_ID);
      res.json(clients);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.get("/clients/:id", (req, res) => {
    try {
      const client = db.getClientById(req.params.id, DEFAULT_WORKSPACE_ID);
      if (!client) {
        return res.status(404).json({ error: "Client not found" });
      }
      const quotations = db.getQuotations(DEFAULT_WORKSPACE_ID).filter((q) => q.client_id === client.id);
      res.json({ client, quotations });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.patch("/clients/:id/notes", (req, res) => {
    const { notes } = req.body;
    return runRoute(req, res, { kind: "client.notes", notFound: "Client not found" }, () => db.updateClient(req.params.id, { notes }, DEFAULT_WORKSPACE_ID));
  });
  apiRouter.patch("/clients/:id/location", (req, res) => {
    const { location } = req.body;
    return runRoute(req, res, { kind: "client.location", notFound: "Client not found" }, () => db.updateClient(req.params.id, { location: location || null }, DEFAULT_WORKSPACE_ID));
  });
  apiRouter.get("/activities", (req, res) => {
    try {
      const { quotation_id, limit } = req.query;
      const activities = db.getActivities(
        DEFAULT_WORKSPACE_ID,
        quotation_id,
        limit ? parseInt(limit, 10) : 50
      );
      res.json(activities);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.get("/sync/status", async (req, res) => {
    try {
      const status = await db.getSyncStatus(DEFAULT_WORKSPACE_ID);
      res.json(status);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.get("/sync/history", async (req, res) => {
    try {
      const history = await db.getSyncHistory(DEFAULT_WORKSPACE_ID);
      res.json(history);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.post("/sync/run", async (req, res) => {
    try {
      const { sheet_id, sheet_gid } = req.body || {};
      const result = await SyncService.runSync({
        workspaceId: DEFAULT_WORKSPACE_ID,
        sheetId: sheet_id,
        sheetGid: sheet_gid
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.get("/settings", (req, res) => {
    try {
      const settings = db.getSettings(DEFAULT_WORKSPACE_ID);
      res.json({
        settings,
        supabase: db.getSupabaseStatus()
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  const handleUpdateSettings = (req, res) => {
    try {
      const { sheet_id, sheet_gid, auto_sync_interval, followup_days, default_time, supabase_url, supabase_key } = req.body;
      if (supabase_url && supabase_key) {
        db.initSupabase(supabase_url, supabase_key);
      }
      const updated = db.updateSettings(
        DEFAULT_WORKSPACE_ID,
        {
          ...sheet_id !== void 0 ? { sheet_id } : {},
          ...sheet_gid !== void 0 ? { sheet_gid } : {},
          ...auto_sync_interval !== void 0 ? { auto_sync_interval } : {},
          ...followup_days !== void 0 ? { followup_days } : {},
          ...default_time !== void 0 ? { default_time } : {}
        }
      );
      res.json({ settings: updated, supabase: db.getSupabaseStatus() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
  apiRouter.patch("/settings", handleUpdateSettings);
  apiRouter.put("/settings", handleUpdateSettings);
  apiRouter.post("/supabase/connect", (req, res) => {
    try {
      const { url, key } = req.body;
      if (!url || !key) {
        return res.status(400).json({ error: "Supabase URL and Key are required" });
      }
      db.initSupabase(url, key);
      res.json({
        success: true,
        status: db.getSupabaseStatus()
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.post("/supabase/sync-all", async (req, res) => {
    try {
      res.status(410).json({ success: false, error: "Bulk push is disabled. All saves go through atomic operations; use /supabase/pull to refresh." });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.post("/supabase/push", async (req, res) => {
    try {
      res.status(410).json({ success: false, error: "Bulk push is disabled. All saves go through atomic operations; use /supabase/pull to refresh." });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.post("/supabase/hydrate", async (req, res) => {
    try {
      const success = await db.hydrateFromSupabase(DEFAULT_WORKSPACE_ID);
      res.json({
        success,
        quotationsCount: db.getQuotations(DEFAULT_WORKSPACE_ID).length,
        clientsCount: db.getClients(DEFAULT_WORKSPACE_ID).length
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  apiRouter.post("/supabase/pull", async (req, res) => {
    try {
      const success = await db.hydrateFromSupabase(DEFAULT_WORKSPACE_ID);
      res.json({
        success,
        quotationsCount: db.getQuotations(DEFAULT_WORKSPACE_ID).length,
        clientsCount: db.getClients(DEFAULT_WORKSPACE_ID).length
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.use("/api", apiRouter);
  app.use("/", apiRouter);
  app.all("/api/*", (req, res) => {
    res.status(404).json({ error: `API route not found: ${req.method} ${req.originalUrl || req.path}` });
  });
  return app;
}

// server/vercelHandler.ts
var appInstance = null;
function getApp() {
  if (!appInstance) {
    appInstance = createExpressApp();
  }
  return appInstance;
}
function handler(req, res) {
  try {
    const customReq = req;
    let resolvedUrl = customReq.url || "/";
    const isInternalPath = resolvedUrl === "/" || resolvedUrl === "/api" || resolvedUrl.startsWith("/api?") || resolvedUrl.includes("index.js") || resolvedUrl.includes("index");
    if (isInternalPath) {
      const forwardedUri = customReq.headers?.["x-forwarded-uri"] || customReq.headers?.["x-invoke-path"] || customReq.headers?.["x-original-url"];
      if (typeof forwardedUri === "string" && (forwardedUri.startsWith("/api/") || forwardedUri === "/api")) {
        resolvedUrl = forwardedUri;
      } else if (customReq.headers?.["x-matched-path"] && typeof customReq.headers["x-matched-path"] === "string" && customReq.headers["x-matched-path"].startsWith("/api/") && !customReq.headers["x-matched-path"].includes("index")) {
        resolvedUrl = customReq.headers["x-matched-path"];
      } else if (customReq.headers?.["x-now-route-matches"]) {
        const match = String(customReq.headers["x-now-route-matches"]).match(/1=([^&]+)/);
        if (match && match[1]) {
          resolvedUrl = `/api/${decodeURIComponent(match[1])}`;
        }
      } else if (customReq.query?.path) {
        const queryPath = Array.isArray(customReq.query.path) ? customReq.query.path.join("/") : customReq.query.path;
        resolvedUrl = `/api/${queryPath}`;
      }
    }
    customReq.url = resolvedUrl;
    const app = getApp();
    return app(req, res);
  } catch (err) {
    console.error("[Vercel Serverless Function Crash]", err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: err?.message || "Internal Server Error" }));
    }
  }
}
export {
  handler as default
};
