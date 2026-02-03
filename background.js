// Trello Plus Summary - MV3 background service worker
// Phase 2:
//  - Manual "Sync Now" via message
//  - Backfill up to 30 days (merge) via message
//  - API optimization: stop paging when action dates are older than required window
//  - Retention days configurable (default 14; backfill sets to 30)

const DEBUG = false;
const log = (...args) => DEBUG && console.log('[WK:BG]', ...args);

const ALARM_NAME = 'wk-plus-daily-sync';
const DEFAULT_WINDOW_DAYS = 14;
const MAX_BACKFILL_DAYS = 30;

// --------------------
// IndexedDB helpers
// --------------------
const DB_NAME = 'wk_plus_db';
const DB_VERSION = 1;
const STORE_ENTRIES = 'entries';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_ENTRIES)) {
        const store = db.createObjectStore(STORE_ENTRIES, { keyPath: 'key' });
        store.createIndex('entryDateKey', 'entryDateKey', { unique: false });
        store.createIndex('actionId', 'actionId', { unique: false });
        store.createIndex('boardId', 'boardId', { unique: false });
        store.createIndex('cardId', 'cardId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPutMany(records) {
  if (!records.length) return;
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_ENTRIES, 'readwrite');
    const store = tx.objectStore(STORE_ENTRIES);
    for (const r of records) store.put(r);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}

async function idbDeleteOlderThan(cutoffKey) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_ENTRIES, 'readwrite');
    const store = tx.objectStore(STORE_ENTRIES);
    const idx = store.index('entryDateKey');
    const range = IDBKeyRange.upperBound(cutoffKey, true);
    const req = idx.openCursor(range);
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      cursor.delete();
      cursor.continue();
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}

// --------------------
// Date helpers (local)
// --------------------
function dateKeyLocal(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addDaysLocal(d, days) {
  const x = new Date(d.getTime());
  x.setDate(x.getDate() + days);
  return x;
}

function cutoffDateKey(daysBack) {
  const now = new Date();
  const cutoff = addDaysLocal(now, -daysBack);
  return dateKeyLocal(cutoff);
}

// --------------------
// plus! parsing
// --------------------
function isPlusLine(text) {
  return !!text && /^\s*plus\!/i.test(text);
}

function parsePlusLine(line) {
  if (!isPlusLine(line)) return null;
  const parts = String(line).trim().split(/\s+/);
  let idx = 1;
  let offsetDays = 0;

  if (parts[idx] && /^-?\d+d$/i.test(parts[idx])) {
    offsetDays = parseInt(parts[idx].slice(0, -1), 10);
    if (!Number.isFinite(offsetDays)) offsetDays = 0;
    idx++;
  }

  let spend = 0;
  let estimate = 0;
  const token = parts[idx] || '';

  if (/^[0-9]*\.?[0-9]+\/[0-9]*\.?[0-9]+$/.test(token)) {
    const [x, y] = token.split('/');
    spend = x ? parseFloat(x) : 0;
    estimate = y ? parseFloat(y) : 0;
  } else if (/^[0-9]*\.?[0-9]+\/$/.test(token)) {
    spend = parseFloat(token);
    estimate = 0;
  } else if (/^\/[0-9]*\.?[0-9]+$/.test(token)) {
    spend = 0;
    estimate = parseFloat(token.slice(1));
  } else {
    return null;
  }

  return { offsetDays, spend: Number.isFinite(spend) ? spend : 0, estimate: Number.isFinite(estimate) ? estimate : 0 };
}

function parsePlusEntriesFromText(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    const p = parsePlusLine(line);
    if (p) out.push(p);
  }
  return out;
}

// --------------------
// Trello fetch helpers
// --------------------
async function fetchJson(url) {
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

async function ensureMember() {
  const stored = await chrome.storage.local.get(['wk_memberId', 'wk_memberName']);
  if (stored.wk_memberId) return { id: stored.wk_memberId, name: stored.wk_memberName || 'me' };

  const me = await fetchJson('https://trello.com/1/members/me?fields=id,fullName,username');
  const name = me?.fullName || me?.username || 'me';
  await chrome.storage.local.set({ wk_memberId: me?.id, wk_memberName: name });
  return { id: me?.id, name };
}

async function getRetentionDays() {
  const s = await chrome.storage.local.get(['wk_retentionDays']);
  const n = parseInt(s.wk_retentionDays, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_WINDOW_DAYS;
}

async function setRetentionDays(days) {
  const d = Math.max(DEFAULT_WINDOW_DAYS, Math.min(MAX_BACKFILL_DAYS, days));
  await chrome.storage.local.set({ wk_retentionDays: d });
  return d;
}

async function fetchMemberCommentActionsPaged(memberId, cutoffActionDateMs, progressCb, maxPages = 50) {
  const pageSize = 1000;
  let before = null;
  let all = [];
  for (let page = 0; page < maxPages; page++) {
    const url = new URL(`https://trello.com/1/members/${memberId}/actions`);
    url.searchParams.set('filter', 'commentCard');
    url.searchParams.set('limit', String(pageSize));
    url.searchParams.set('fields', 'id,date,type,data');
    if (before) url.searchParams.set('before', before);

    const chunk = await fetchJson(url.toString());
    if (!Array.isArray(chunk) || !chunk.length) break;
    all = all.concat(chunk);

    const oldest = chunk[chunk.length - 1];
    const oldestMs = oldest?.date ? new Date(oldest.date).getTime() : null;
    before = oldest?.date || null;

    progressCb?.({ phase: 'fetch', page: page + 1, fetched: all.length, message: `Fetched ${all.length} actions… (page ${page + 1})` });

    if (oldestMs != null && oldestMs < cutoffActionDateMs) break;
    if (chunk.length < pageSize) break;
  }
  return all;
}

async function syncWindow({ days, reason, progressCb, expandRetention }) {
  const startedAt = Date.now();
  const { id: memberId, name: memberName } = await ensureMember();
  if (!memberId) throw new Error('Cannot determine member id');

  let retentionDays = await getRetentionDays();
  if (expandRetention) retentionDays = await setRetentionDays(days);

  const now = new Date();
  const cutoffEntryMs = addDaysLocal(now, -retentionDays).getTime();
  const cutoffKey = cutoffDateKey(retentionDays);

  const bufferDays = 2;
  const cutoffActionDateMs = addDaysLocal(now, -(retentionDays + bufferDays)).getTime();

  progressCb?.({ phase: 'fetch', message: `Fetching comment actions… (retention ${retentionDays} days)` });
  const actions = await fetchMemberCommentActionsPaged(memberId, cutoffActionDateMs, progressCb);

  progressCb?.({ phase: 'parse', message: 'Parsing plus! entries…' });

  const records = [];
  for (const action of actions) {
    if (action?.type !== 'commentCard') continue;
    const actionDate = action?.date ? new Date(action.date) : null;
    if (!actionDate || Number.isNaN(actionDate.getTime())) continue;

    const text = action?.data?.text || '';
    const parsedEntries = parsePlusEntriesFromText(text);
    if (!parsedEntries.length) continue;

    const board = action?.data?.board || {};
    const card = action?.data?.card || {};

    parsedEntries.forEach((p, i) => {
      const entryDate = addDaysLocal(actionDate, p.offsetDays || 0);
      if (entryDate.getTime() < cutoffEntryMs) return;
      const entryKey = dateKeyLocal(entryDate);
      records.push({
        key: `${action.id}:${i}`,
        actionId: action.id,
        lineIndex: i,
        actionDate: action.date,
        entryDateKey: entryKey,
        offsetDays: p.offsetDays || 0,
        memberId,
        memberName,
        boardId: board?.id || 'unknown',
        boardName: board?.name || 'Unknown Board',
        cardId: card?.id || 'unknown',
        cardName: card?.name || 'Unknown Card',
        cardShortLink: card?.shortLink || null,
        cardIdShort: card?.idShort ?? null,
        spend: p.spend || 0,
        estimate: p.estimate || 0,
      });
    });
  }

  progressCb?.({ phase: 'store', message: `Storing ${records.length} entries…` });
  await idbPutMany(records);
  await idbDeleteOlderThan(cutoffKey);

  const meta = {
    wk_lastSyncAt: new Date().toISOString(),
    wk_lastSyncReason: reason,
    wk_lastSyncCount: records.length,
    wk_retentionDays: retentionDays,
  };
  await chrome.storage.local.set(meta);

  progressCb?.({ phase: 'done', message: `Done. Parsed ${records.length} entries in ${Date.now() - startedAt}ms.` });

  return { inserted: records.length, ms: Date.now() - startedAt, retentionDays };
}

// --------------------
// Alarm setup
// --------------------
async function ensureAlarm() {
  const a = await chrome.alarms.get(ALARM_NAME);
  if (!a) {
    await chrome.alarms.create(ALARM_NAME, { delayInMinutes: 1, periodInMinutes: 60 * 24 });
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  await ensureAlarm();
  try {
    await syncWindow({ days: DEFAULT_WINDOW_DAYS, reason: 'install', expandRetention: false });
  } catch (e) {
    log('initial sync failed', e);
  }
});

chrome.runtime.onStartup?.addListener(async () => {
  await ensureAlarm();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm?.name !== ALARM_NAME) return;
  try {
    await syncWindow({ days: DEFAULT_WINDOW_DAYS, reason: 'alarm', expandRetention: false });
  } catch (e) {
    log('alarm sync failed', e);
  }
});

chrome.action.onClicked.addListener(async () => {
  await chrome.tabs.create({ url: chrome.runtime.getURL('report.html') });
});

// --------------------
// Messages from report page
// --------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg?.type === 'SYNC_NOW') {
        const result = await syncWindow({
          days: DEFAULT_WINDOW_DAYS,
          reason: 'manual',
          expandRetention: false,
          progressCb: (p) => {
            if (sender?.tab?.id != null) chrome.tabs.sendMessage(sender.tab.id, { type: 'SYNC_PROGRESS', payload: p }).catch(() => {});
          },
        });
        sendResponse({ ok: true, result });
        return;
      }

      if (msg?.type === 'BACKFILL') {
        const daysReq = Math.min(MAX_BACKFILL_DAYS, Math.max(1, parseInt(msg.days || MAX_BACKFILL_DAYS, 10)));
        const result = await syncWindow({
          days: daysReq,
          reason: 'backfill',
          expandRetention: true,
          progressCb: (p) => {
            if (sender?.tab?.id != null) chrome.tabs.sendMessage(sender.tab.id, { type: 'SYNC_PROGRESS', payload: p }).catch(() => {});
          },
        });
        sendResponse({ ok: true, result });
        return;
      }

      sendResponse({ ok: false, error: 'Unknown message' });
    } catch (e) {
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();
  return true;
});
