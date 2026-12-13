import { createHash, createSign } from 'node:crypto';
import Papa from 'papaparse';
import { db, DEFAULT_WORKSPACE_ID } from './db';
import {
  normalizePhone,
  isValidPhone,
  normalizePrice,
  normalizeDate,
  normalizeOptionalDate,
  extractNoteFromDateField,
  normalizeText,
  calculateQuotationAgeDays,
  isTrialRecord,
  normalizeClientBaseName,
  isSameQuoteDuplicate,
  phonesMatchOrPrefix,
} from './normalizer';
import { SyncRun, Quotation, Temperature, AppStatus } from './types';
import { inferLocationFromText, inferLocationFromPhone } from '../src/utils/locationUtils';

export const REQUIRED_COLUMNS = [
  'id',
  'Timestamp',
  'Client Name',
  'Quotation Price',
  'Sender Name',
  'Pool Dimensions',
  'Pool Type',
  'Contact Number',
  'Status',
] as const;

export interface SyncOptions {
  sheetId?: string;
  sheetGid?: string;
  csvContent?: string;
  workspaceId?: string;
}

const stableQuoteId = (ws: string, sourceId: string): string => {
  const h = createHash('sha1').update(`crm-quote:${ws}:${sourceId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export class SyncService {
  /** Read only the configured quote file, through the authenticated Sheets API. */
  public static async fetchSheetCsv(sheetId: string, gid = '0'): Promise<string> {
    const approvedSheet = process.env.GOOGLE_SHEET_ID?.trim();
    const approvedGid = process.env.GOOGLE_SHEET_GID?.trim() || '0';
    const account = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim();
    const key = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY?.replace(/\\n/g, '\n').trim();
    if (!approvedSheet || !account || !key) {
      throw new Error('Private Google Sheets reader is not configured.');
    }
    if (sheetId !== approvedSheet || gid !== approvedGid || !/^\d+$/.test(gid)) {
      throw new Error('This sync may read only the configured quote spreadsheet.');
    }
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const tokenHost = 'https://oauth2.googleapis.com/token';
    const assertion = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
      iss: account, scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
      aud: tokenHost, iat: now, exp: now + 300,
    })}`;
    const signature = createSign('RSA-SHA256').update(assertion).sign(key, 'base64url');
    const signal = AbortSignal.timeout(15000);
    const tokenResponse = await fetch(tokenHost, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${assertion}.${signature}`,
      }),
      signal,
    });
    if (!tokenResponse.ok) throw new Error(`Google service account authentication failed (HTTP ${tokenResponse.status}).`);
    const { access_token: token } = await tokenResponse.json();
    if (typeof token !== 'string' || !token) throw new Error('Google did not return an access token.');
    const api = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(approvedSheet)}`;
    const headers = { Authorization: `Bearer ${token}` };
    const meta = await fetch(`${api}?fields=sheets.properties(sheetId,title)`, { headers, signal });
    if (!meta.ok) throw new Error(`Private quote sheet is not readable (HTTP ${meta.status}).`);
    const { sheets } = await meta.json();
    const tab = sheets?.find((entry: any) => String(entry.properties?.sheetId) === gid)?.properties?.title;
    if (typeof tab !== 'string') throw new Error('The configured quote tab was not found.');
    const range = encodeURIComponent(`'${tab.replace(/'/g, "''")}'`);
    const response = await fetch(`${api}/values/${range}?valueRenderOption=FORMATTED_VALUE`, { headers, signal });
    if (!response.ok) throw new Error(`Private quote tab is not readable (HTTP ${response.status}).`);
    const { values } = await response.json();
    if (!Array.isArray(values) || values.length === 0) throw new Error('The quote tab has no rows.');
    return Papa.unparse(values);
  }

  /**
   * Main synchronization routine adhering to PRD Sections 7, 8, 9, 12, 13, 14, 36, 37
   */
  public static async runSync(options?: SyncOptions): Promise<SyncRun> {
    const workspaceId = options?.workspaceId || DEFAULT_WORKSPACE_ID;
    const settings = db.getSettings(workspaceId);

    const sheetId = options?.sheetId || settings.sheet_id;
    const sheetGid = options?.sheetGid || settings.sheet_gid || '0';

    // Start from the shared source of truth, not this instance's possibly stale local copy.
    await db.ensureFresh(workspaceId, 0);
    const syncRun = db.createSyncRun(workspaceId);

    try {
      let csvData = options?.csvContent;
      if (!csvData) {
        if (!sheetId) {
          throw new Error('No Google Sheet ID configured.');
        }
        csvData = await this.fetchSheetCsv(sheetId, sheetGid);
      }

      // Parse CSV
      const parseResult = Papa.parse<Record<string, any>>(csvData, {
        header: true,
        skipEmptyLines: 'greedy',
      });

      if (parseResult.errors && parseResult.errors.length > 0) {
        console.warn('CSV parse warnings:', parseResult.errors);
      }

      const rows = parseResult.data;
      const headers = parseResult.meta.fields || [];

      // Validate Header Row (PRD Section 7)
      const missingColumns: string[] = [];
      for (const reqCol of REQUIRED_COLUMNS) {
        // Case-insensitive matching for robustness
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
            ', '
          )}. Expected exactly: ${REQUIRED_COLUMNS.join(', ')}`
        );
      }

      // Map column headers to actual field names in the row
      const colMap: Record<string, string> = {};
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
      const errorDetails: Array<{
        source_id?: string;
        client_name?: string;
        error: string;
        raw?: any;
      }> = [];
      const skippedRows: Array<{
        row_number?: number;
        source_id?: string;
        client_name?: string;
        contact_number?: string;
        reason: string;
        raw?: any;
      }> = [];

      const now = new Date().toISOString();
      const todayStr = now.split('T')[0];
      const seenSourceIds = new Set<string>();

      // SAFE-SYNC: pre-pass - decide same-quotation duplicate winners BEFORE any database write,
      // using the same identity rule as isSameQuoteDuplicate (base name + date + price + terminal
      // outcome + order id) and the same tiebreak (strictly longer phone digits wins, first row otherwise).
      const dedupeLosers = new Map<string, { winnerName: string; winnerPhone: string }>();
      {
        const termOf = (st?: string | null): string => {
          const u = String(st || '').trim().toUpperCase();
          return u === 'WON' || u === 'LOST' || u === 'CANCELLED' || u === 'CANCEL' ? (u === 'CANCEL' ? 'CANCELLED' : u) : '';
        };
        const groups = new Map<string, Array<{ sourceId: string; clientName: string; phoneRaw: string; phoneDisplay: string }>>();
        for (let j = 0; j < rows.length; j++) {
          const r = rows[j];
          let rId = r[colMap['id']];
          let rName = r[colMap['Client Name']];
          let rContact = r[colMap['Contact Number']];
          let rPrice = r[colMap['Quotation Price']];
          const rDims = r[colMap['Pool Dimensions']];
          if (!rName && rId && typeof rId === 'string' && rId.includes('_')) {
            const parts = rId.split('_');
            rName = parts[0];
            if (!rContact && parts[1]) rContact = parts[1];
          }
          if (!rPrice && rDims && /^\d+$/.test(String(rDims).trim())) rPrice = rDims;
          const sid = normalizeText(rId);
          const nm = normalizeText(rName);
          if (!sid || !nm) continue;
          const ph = normalizePhone(rContact);
          if (isTrialRecord(nm, ph.normalized, ph.raw)) continue;
          if (/^test[\s-]*only\b/i.test(nm)) continue; // self-labelled synthetic rows are not dedupe candidates either
          const date = normalizeDate(r[colMap['Timestamp']]);
          const price = normalizePrice(rPrice);
          if (!date || !(Number(price) > 0)) continue; // isSameQuoteDuplicate never merges without date+price
          const key = [normalizeClientBaseName(nm), date, String(price), termOf(normalizeText(r[colMap['Status']]) || 'SENT'), normalizeText(r['OrderId'] || r['order_id'] || '')].join('|');
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key)!.push({ sourceId: sid, clientName: nm, phoneRaw: ph.raw, phoneDisplay: ph.display || ph.normalized });
        }
        for (const g of groups.values()) {
          if (g.length < 2) continue;
          let win = g[0];
          for (const cand of g.slice(1)) {
            if (cand.phoneRaw.replace(/\D/g, '').length > win.phoneRaw.replace(/\D/g, '').length) win = cand;
          }
          for (const cand of g) {
            if (cand === win) continue;
            dedupeLosers.set(cand.sourceId, { winnerName: win.clientName, winnerPhone: win.phoneDisplay || win.phoneRaw });
          }
        }
      }

      // Configured follow-up intervals
      const followupDaysConfig = (settings.followup_days || '3,7,14,21,30')
        .split(',')
        .map((n) => parseInt(n.trim(), 10))
        .filter((n) => !isNaN(n) && n > 0);
      const defaultTime = settings.default_time || '10:30';

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];

        try {
          let rawId = row[colMap['id']];
          let rawClientName = row[colMap['Client Name']];
          let rawTimestamp = row[colMap['Timestamp']];
          let rawPrice = row[colMap['Quotation Price']];
          let rawSender = row[colMap['Sender Name']];
          let rawDimensions = row[colMap['Pool Dimensions']];
          let rawPoolType = row[colMap['Pool Type']];
          let rawContact = row[colMap['Contact Number']];
          let rawStatus = row[colMap['Status']];

          // Resilient column shift recovery (e.g. if comma in client name or shifted cells)
          if (!rawClientName && rawId && typeof rawId === 'string' && rawId.includes('_')) {
            const parts = rawId.split('_');
            rawClientName = parts[0];
            if (!rawContact && parts[1]) rawContact = parts[1];
          }
          if (!rawPrice && rawDimensions && /^\d+$/.test(String(rawDimensions).trim())) {
            // Price shifted into dimensions column
            rawPrice = rawDimensions;
          }

          // Additional Google Sheet columns (FollowUpDate, Temperature, Notes, NextAction)
          const rawFollowUpDate = row['FollowUpDate'] || row['followup_date'] || row['Follow Up Date'];
          const rawTemperature = row['Temperature'] || row['temperature'];
          const rawNotes = row['Notes'] || row['notes'];
          const rawNextAction = row['NextAction'] || row['next_action'];

          const sourceId = normalizeText(rawId);
          if (!sourceId) {
            skippedRows.push({
              row_number: i + 1,
              reason: 'Empty id column (shifted or empty row)',
              raw: row,
            });
            throw new Error(`Row #${i + 1} has an empty 'id'`);
          }

          const clientName = normalizeText(rawClientName);
          if (!clientName) {
            skippedRows.push({
              row_number: i + 1,
              source_id: sourceId,
              reason: 'Empty Client Name column',
              raw: row,
            });
            throw new Error(`Row #${i + 1} (id: ${sourceId}) has an empty 'Client Name'`);
          }

          seenSourceIds.add(sourceId);

          const quotationDateNote = extractNoteFromDateField(rawTimestamp);
          const quotationDate = normalizeDate(rawTimestamp);
          const followUpDateNote = extractNoteFromDateField(rawFollowUpDate);
          const sheetFollowUpDate = rawFollowUpDate && String(rawFollowUpDate).trim()
            ? normalizeOptionalDate(rawFollowUpDate)
            : null;
          const quotationPrice = normalizePrice(rawPrice);
          const phoneObj = normalizePhone(rawContact);

          // SAFE-SYNC: self-labelled synthetic rows are never imported as business data. Exact, traceable
          // rule: the row's own Client Name declares it, matching how the Nov 27 2026 quote-email
          // automation test row was deliberately labelled and disclosed to the user ("one clearly
          // labelled TEST ONLY entry in the quote log"). Unlike the trial filter below, this never
          // deletes anything; no matching CRM record exists.
          if (/^test[\s-]*only\b/i.test(clientName)) {
            skippedRows.push({
              row_number: i + 1,
              source_id: sourceId,
              client_name: clientName,
              contact_number: phoneObj.display || phoneObj.raw,
              reason: 'Test record (row declares "TEST ONLY" in its name); not imported',
              raw: row,
            });
            continue;
          }

          // Trial filter (origin of this rule unverified: a code comment, not recorded user evidence): don't show "Valued Client" or anyone with 9650081896 in the contact number as they are just trials
          if (isTrialRecord(clientName, phoneObj.normalized, phoneObj.raw)) {
            skippedRows.push({
              row_number: i + 1,
              source_id: sourceId,
              client_name: clientName,
              contact_number: phoneObj.display || phoneObj.raw,
              reason: 'Trial record ("Valued Client" / test contact number)',
              raw: row,
            });
            const existingQuotation = db.findQuotationBySourceId(sourceId, workspaceId);
            if (existingQuotation) {
              await db.runOp({ kind: 'sync.delete-trial', workspaceId, quotationIds: [existingQuotation.id] }, () =>
                db.deleteQuotation(existingQuotation.id, workspaceId)
              );
            }
            continue;
          }

          const poolDimensions = normalizeText(rawDimensions);
          const poolType = normalizeText(rawPoolType);
          const senderName = normalizeText(rawSender);
          const sourceStatus = normalizeText(rawStatus) || 'SENT';

          // Map sheet status to app status (WON -> Won, LOST -> Lost)
          const upperStatus = sourceStatus.toUpperCase();
          let mappedAppStatus: AppStatus = 'New';
          if (upperStatus === 'WON') {
            mappedAppStatus = 'Won';
          } else if (upperStatus === 'LOST') {
            mappedAppStatus = 'Lost';
          } else if (upperStatus === 'CANCELLED' || upperStatus === 'CANCEL') {
            mappedAppStatus = 'Cancelled';
          }

          // Same-quotation dedupe. Origin: agent audit item 6 of Sep 29 2026 (agent-authored, not an explicit user instruction).
          // Merges only identical quotations (name + date + price + outcome + order id); a shared phone alone never merges.
          // SAFE-SYNC: duplicate losers were decided up front (before any database write). The previous
          // version applied rows to the CRM as it read them and retroactively labelled earlier rows as
          // merged, so a duplicate could be created/updated in the CRM while the sync report claimed it
          // had been skipped.
          const dupLoser = dedupeLosers.get(sourceId);
          if (dupLoser) {
            skippedRows.push({
              row_number: i + 1,
              source_id: sourceId,
              client_name: clientName,
              contact_number: phoneObj.display || phoneObj.raw,
              reason: `Duplicate of ${dupLoser.winnerName} (${dupLoser.winnerPhone}) - merged into complete record`,
              raw: row,
            });
            unchangedCount++;
            continue;
          }

          const ageDaysForTemp = calculateQuotationAgeDays(quotationDate);
          let initialTemperature: Temperature =
            mappedAppStatus === 'Lost' || mappedAppStatus === 'Cancelled'
              ? 'cold'
              : ageDaysForTemp > 45
              ? 'cold'
              : ageDaysForTemp <= 7 && quotationPrice >= 1000000
              ? 'hot'
              : 'warm';
          if (rawTemperature) {
            const t = String(rawTemperature).trim().toLowerCase();
            if (t === 'hot' || t === 'cold' || t === 'warm') {
              initialTemperature = t as Temperature;
            }
          }
          const noteParts = [
            rawNotes && String(rawNotes).trim() ? String(rawNotes).trim() : null,
            quotationDateNote ? `[Sheet Date Note]: ${quotationDateNote}` : null,
            followUpDateNote ? `[Sheet Follow-Up Note]: ${followUpDateNote}` : null,
          ].filter(Boolean);
          const initialNotes = noteParts.length > 0 ? noteParts.join('\n') : null;

          const rawLocation = row['Location'] || row['location'] || row['City'] || row['city'] || row['Region'] || row['region'];
          const explicitLocation = normalizeText(rawLocation);
          const inferredLocation =
            explicitLocation ||
            inferLocationFromText(initialNotes) ||
            inferLocationFromText(clientName) ||
            inferLocationFromPhone(phoneObj.raw || phoneObj.normalized);

          // 1. Match or Create Client (PRD Section 19, 20, 21)
          // The client is created/matched INSIDE the same atomic operation as the quote that references it.
          const upsertClientNow = () => db.upsertClient(
            {
              name: clientName,
              phone: phoneObj.display || phoneObj.normalized,
              contact_number_raw: phoneObj.raw,
              location: inferredLocation || null,
            },
            workspaceId
          );

          // 2. Check if quotation exists by (workspace_id + source_id)
          const existingQuotation = db.findQuotationBySourceId(sourceId, workspaceId);

          if (existingQuotation) {
            // Update Google Sheet specifications without overwriting user-managed CRM follow-up stages or private notes
            // Honor sheet's WON or LOST or CANCELLED status on update
            let targetAppStatus = existingQuotation.app_status;
            if (upperStatus === 'WON') {
              targetAppStatus = 'Won';
            } else if (upperStatus === 'LOST') {
              targetAppStatus = 'Lost';
            } else if (upperStatus === 'CANCELLED' || upperStatus === 'CANCEL') {
              targetAppStatus = 'Cancelled';
            }

            // SAFE-SYNC: terminal-outcome conflict guard. A terminal source status (WON/LOST/CANCELLED)
            // is a recorded business outcome. The sheet moving away from it, or to a different terminal
            // value, is a conflict a human resolves; sync must not silently rewrite it (the previous
            // version turned a recorded WON back into SENT while the app kept "Won", leaving a
            // contradictory record). Conflicts are reported in the sync run's skipped_rows, which the
            // Settings sync history shows; the recorded CRM outcome is kept.
            const TERMINAL_SRC = ['WON', 'LOST', 'CANCELLED', 'CANCEL'];
            const normTerm = (s: string) => (s === 'CANCEL' ? 'CANCELLED' : s);
            const existingSrcUpper = (existingQuotation.source_status || '').trim().toUpperCase();
            const existingSrcTerminal = TERMINAL_SRC.includes(existingSrcUpper);
            const existingAppTerminal = ['Won', 'Lost', 'Cancelled'].includes(existingQuotation.app_status as string);
            let statusConflict = false;
            if (existingSrcTerminal && normTerm(upperStatus) !== normTerm(existingSrcUpper)) {
              statusConflict = true;
              skippedRows.push({
                row_number: i + 1,
                source_id: sourceId,
                client_name: clientName,
                contact_number: phoneObj.display || phoneObj.raw,
                reason: `CONFLICT: sheet Status is "${sourceStatus}" but the CRM recorded "${existingQuotation.source_status}" (stage "${existingQuotation.app_status}"). Kept the recorded outcome and changed no status; review and correct it in one place.`,
                raw: row,
              });
              targetAppStatus = existingQuotation.app_status;
            } else if (!existingSrcTerminal && !TERMINAL_SRC.includes(upperStatus) && existingAppTerminal) {
              // Neither the sheet nor the CRM source status confirms the recorded terminal app stage
              // (a contradictory record, e.g. left behind by the old sync). Flag it; change nothing.
              statusConflict = true;
              skippedRows.push({
                row_number: i + 1,
                source_id: sourceId,
                client_name: clientName,
                contact_number: phoneObj.display || phoneObj.raw,
                reason: `CONFLICT: app stage is "${existingQuotation.app_status}" but the sheet Status ("${sourceStatus}") and CRM source status ("${existingQuotation.source_status}") do not confirm it. Kept the recorded stage; review manually.`,
                raw: row,
              });
              targetAppStatus = existingQuotation.app_status;
            }

            // NEVER overwrite an existing valid 10-digit contact_number with an empty/truncated sheet phone
            const incomingPhone = phoneObj.display || phoneObj.normalized;
            const safeContactNumber = isValidPhone(incomingPhone)
              ? incomingPhone
              : isValidPhone(existingQuotation.contact_number)
              ? existingQuotation.contact_number
              : '';
            const safeContactRaw = isValidPhone(incomingPhone)
              ? phoneObj.raw
              : isValidPhone(existingQuotation.contact_number)
              ? existingQuotation.contact_number_raw || phoneObj.raw
              : phoneObj.raw;

            // SAFE-SYNC: write only when the sheet row actually differs from the CRM record. The previous
            // version bumped source_updated_at on every row every sync (146/146 "updated"), which masked
            // real changes in sync history and collided with concurrent edits (phantom conflicts).
            // Timestamps are deliberately NOT passed here: they are stamped below only when a real field
            // changed, and runOp skips the database call entirely when nothing changed, so a no-change
            // row costs no write. The comparison happens inside runOp against freshly read database
            // state (never against the in-memory sanitized view), so derived-view artifacts cannot
            // trigger or suppress writes.
            const sheetFieldUpdates: Record<string, any> = {
              client_name: clientName,
              quotation_price: quotationPrice,
              sender_name: senderName,
              pool_dimensions: poolDimensions,
              pool_type: poolType,
              contact_number: safeContactNumber,
              contact_number_raw: safeContactRaw,
              source_present: true,
            };
            if (!statusConflict) {
              sheetFieldUpdates.source_status = sourceStatus;
              // Only a terminal sheet outcome changes app_status at sync time. Sending the locally
              // derived stage back on every write would pin date-dependent derivations into the
              // database as a sync side effect; they are re-derived in memory on every load anyway.
              if (targetAppStatus !== existingQuotation.app_status) {
                sheetFieldUpdates.app_status = targetAppStatus;
              }
            }

            // All field updates for this row are one atomic write that sends only the changed fields
            // and refuses (instead of overwriting) if the quote changed since it was read.
            const updOp = await db.runOp({ kind: 'sync.update-quote', workspaceId, quotationIds: [existingQuotation.id] }, () => {
            const upd = db.updateQuotationSheetFields(
              existingQuotation.id,
              sheetFieldUpdates,
              workspaceId
            );
            if (upd.changed) {
              // Stamp the source-sync timestamps only when a real field changed.
              db.updateQuotationSheetFields(
                existingQuotation.id,
                { source_last_seen_at: now, source_updated_at: now },
                workspaceId
              );
            }

            // Preserve any note text rescued from sheet date columns without overwriting existing CRM notes
            let appChanged = false;
            if (initialNotes && (!existingQuotation.internal_notes || !existingQuotation.internal_notes.includes(initialNotes))) {
              const mergedNotes = existingQuotation.internal_notes
                ? `${existingQuotation.internal_notes}\n${initialNotes}`
                : initialNotes;
              db.updateQuotationAppFields(existingQuotation.id, { internal_notes: mergedNotes }, workspaceId);
              appChanged = true;
            }

            if (!existingQuotation.location && inferredLocation) {
              db.updateQuotationAppFields(existingQuotation.id, { location: inferredLocation }, workspaceId);
              appChanged = true;
            }

              return { changed: upd.changed || appChanged };
            });
            const changed = !!(updOp.result && (updOp.result as any).changed);
            if (changed) {
              updatedCount++;
            } else {
              unchangedCount++;
            }
            continue;
          }

          // INSERT new quotation (only when a new quotation is found in the Google Sheet)
          // New imported quote + its first follow-up are one exactly-once operation keyed by source id.
          // A retry, a second instance or a parallel sync replays the stored result instead of adding another.
          const newOp = await db.runOp({ kind: 'sync.new-quote', opId: `sync-new:${workspaceId}:${sourceId}`, workspaceId, quotationIds: [stableQuoteId(workspaceId, String(sourceId))] }, () => {
          if (db.getQuotationById(stableQuoteId(workspaceId, String(sourceId)), workspaceId)) return { id: stableQuoteId(workspaceId, String(sourceId)), existed: true };
          const client = upsertClientNow();
          const newQuote = db.insertQuotation(
            {
              ...({ id: stableQuoteId(workspaceId, String(sourceId)) } as any),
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
              priority: 'normal',
              app_status: mappedAppStatus,
              source_present: true,
              source_last_seen_at: now,
              source_updated_at: now,
              archived_at: null,
              internal_notes: initialNotes,
              location: inferredLocation || null,
            },
            workspaceId
          );

          // 3. Generate Follow-Up for the newly imported quotation
          if (sheetFollowUpDate) {
            db.createFollowUp(
              {
                quotation_id: newQuote.id,
                scheduled_date: sheetFollowUpDate,
                scheduled_time: defaultTime,
                type: 'Call',
                notes: rawNextAction ? rawNextAction.trim() : null,
              },
              workspaceId
            );
          } else {
            const ageDays = calculateQuotationAgeDays(quotationDate);
            // Only create initial follow-up for fresh quotations (within 7 days)
            if (ageDays <= 7) {
              const target = new Date(quotationDate);
              target.setDate(target.getDate() + 3);
              const targetDateStr = target.toISOString().split('T')[0];
              db.createFollowUp(
                {
                  quotation_id: newQuote.id,
                  scheduled_date: targetDateStr,
                  scheduled_time: defaultTime,
                  type: 'Call',
                  notes: null,
                },
                workspaceId
              );
            }
          }
            return { id: newQuote.id };
          });
          if (newOp.replayed || newOp.conflict) { unchangedCount++; continue; }

          createdCount++;
        } catch (rowErr: any) {
          failedCount++;
          errorDetails.push({
            source_id: row?.[colMap['id']] || undefined,
            client_name: row?.[colMap['Client Name']] || undefined,
            error: rowErr.message || 'Row processing error',
            raw: row,
          });
        }
      }

      // Post-sync sanitization: deduplicate identical quotes/clients, repair truncated phones, never lose follow-ups/activities
      db.sanitizeAndDeduplicateStore(workspaceId);

      // Determine final sync status
      let finalStatus: SyncRun['status'] = 'completed';
      if (failedCount > 0) {
        finalStatus = createdCount + updatedCount + unchangedCount > 0
          ? 'completed_with_errors'
          : 'failed';
      }

      const completedRun = db.updateSyncRun(
        syncRun.id,
        {
          completed_at: new Date().toISOString(),
          rows_found: rowsFound,
          records_created: createdCount,
          records_updated: updatedCount,
          records_unchanged: unchangedCount,
          records_failed: failedCount,
          status: finalStatus,
          error_details: errorDetails,
          skipped_rows: skippedRows,
          error_message:
            failedCount > 0
              ? `${failedCount} row(s) failed during sync.`
              : null,
        },
        workspaceId
      );

      return await db.persistSyncRun(completedRun);
    } catch (fatalErr: any) {
      console.error('Fatal sync failure:', fatalErr);
      return await db.persistSyncRun(
        db.updateSyncRun(
          syncRun.id,
          {
            completed_at: new Date().toISOString(),
            status: 'failed',
            error_message: fatalErr.message || 'Fatal synchronization failure',
          },
          workspaceId
        )
      );
    }
  }
}
