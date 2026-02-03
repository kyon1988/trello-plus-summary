(() => {
  const DB_NAME = 'wk_plus_db';
  const DB_VERSION = 1;
  const STORE_ENTRIES = 'entries';
  const DEFAULT_DAYS = 14;
  const MAX_BACKFILL_DAYS = 30;

  const $ = (id) => document.getElementById(id);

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

  function dateKeyLocal(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function formatDateHeader(key) {
    const [y, m, d] = key.split('-');
    return `${d}/${m}/${y}`;
  }

  function addDaysLocal(d, days) {
    const x = new Date(d.getTime());
    x.setDate(x.getDate() + days);
    return x;
  }

  function formatNum(n) {
    if (!n || !Number.isFinite(n) || n === 0) return '';
    const s = n.toFixed(2);
    return s.replace(/\.00$/, '').replace(/(\.[0-9])0$/, '$1');
  }

  function cellText(spend, estimate) {
    const a = formatNum(spend);
    const b = formatNum(estimate);
    if (!a && !b) return '';
    return `${a || '0'} | ${b || '0'}`;
  }

  function buildDateKeys(days) {
    const now = new Date();
    const keys = [];
    for (let i = days - 1; i >= 0; i--) {
      keys.push(dateKeyLocal(addDaysLocal(now, -i)));
    }
    return keys;
  }

  async function readEntriesInRange(startKey, endKey) {
    const db = await openDb();
    const out = [];
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_ENTRIES, 'readonly');
      const store = tx.objectStore(STORE_ENTRIES);
      const idx = store.index('entryDateKey');
      const range = IDBKeyRange.bound(startKey, endKey, false, false);
      const req = idx.openCursor(range);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        out.push(cursor.value);
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    return out;
  }

  function initTotals(dateKeys) {
    const byDate = new Map();
    for (const k of dateKeys) byDate.set(k, { spend: 0, estimate: 0 });
    return { byDate, spend: 0, estimate: 0 };
  }

  function pivot(entries, dateKeys) {
    const boardMap = new Map();

    const add = (boardId, boardName, cardId, cardName, cardIdShort, dateKey, spend, estimate) => {
      let b = boardMap.get(boardId);
      if (!b) {
        b = { boardId, boardName, cards: new Map(), totals: initTotals(dateKeys) };
        boardMap.set(boardId, b);
      }
      let c = b.cards.get(cardId);
      if (!c) {
        c = { cardId, cardName, cardIdShort, totals: initTotals(dateKeys) };
        b.cards.set(cardId, c);
      }

      const cell = c.totals.byDate.get(dateKey);
      cell.spend += spend;
      cell.estimate += estimate;
      c.totals.spend += spend;
      c.totals.estimate += estimate;

      const bcell = b.totals.byDate.get(dateKey);
      bcell.spend += spend;
      bcell.estimate += estimate;
      b.totals.spend += spend;
      b.totals.estimate += estimate;
    };

    const dateSet = new Set(dateKeys);
    for (const e of entries) {
      if (!dateSet.has(e.entryDateKey)) continue;
      add(
        e.boardId || 'unknown',
        e.boardName || 'Unknown Board',
        e.cardId || 'unknown',
        e.cardName || 'Unknown Card',
        e.cardIdShort ?? null,
        e.entryDateKey,
        Number(e.spend || 0),
        Number(e.estimate || 0)
      );
    }

    const boards = Array.from(boardMap.values()).sort((x, y) => x.boardName.localeCompare(y.boardName));
    for (const b of boards) {
      b.cardsArr = Array.from(b.cards.values()).sort((x, y) => {
        const ax = (x.cardIdShort ?? 999999);
        const ay = (y.cardIdShort ?? 999999);
        if (ax !== ay) return ax - ay;
        return x.cardName.localeCompare(y.cardName);
      });
    }

    const grand = initTotals(dateKeys);
    for (const b of boards) {
      for (const k of dateKeys) {
        const src = b.totals.byDate.get(k);
        const dst = grand.byDate.get(k);
        dst.spend += src.spend;
        dst.estimate += src.estimate;
      }
      grand.spend += b.totals.spend;
      grand.estimate += b.totals.estimate;
    }

    return { boards, grand };
  }

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function render(p, dateKeys, memberName) {
    const wrap = $('tableWrap');
    const theadCols = dateKeys.map((k) => `<th class="num">${formatDateHeader(k)}</th>`).join('');

    let html = `
      <table>
        <thead>
          <tr>
            <th>${escapeHtml(memberName || 'User')}</th>
            ${theadCols}
            <th class="num">Grand Total</th>
          </tr>
        </thead>
        <tbody>
    `;

    const tdForTotals = (totals) => {
      const cells = dateKeys.map((k) => {
        const v = totals.byDate.get(k);
        const t = cellText(v.spend, v.estimate);
        return `<td class="num">${t ? escapeHtml(t) : '<span class="cell-empty">&nbsp;</span>'}</td>`;
      }).join('');
      const gt = cellText(totals.spend, totals.estimate);
      return `${cells}<td class="num">${escapeHtml(gt || '')}</td>`;
    };

    for (const b of p.boards) {
      html += `<tr class="board-row"><td>${escapeHtml(b.boardName)}</td>${tdForTotals(b.totals)}</tr>`;
      for (const c of b.cardsArr) {
        const label = c.cardIdShort != null ? `(${c.cardIdShort}) ${c.cardName}` : c.cardName;
        html += `<tr class="card-row"><td>${escapeHtml(label)}</td>${tdForTotals(c.totals)}</tr>`;
      }
    }

    html += `<tr class="total-row"><td>Grand Total</td>${tdForTotals(p.grand)}</tr>`;
    html += '</tbody></table>';

    wrap.innerHTML = html;
    wrap.hidden = false;
  }

  function setBusy(isBusy) {
    $('btnSync').disabled = isBusy;
    $('btnBackfill').disabled = isBusy;
  }

  function setStatus(text) {
    const el = $('status');
    el.textContent = text;
    el.hidden = false;
  }

  function clearStatus() {
    $('status').hidden = true;
  }

  async function refresh() {
    const meta = await chrome.storage.local.get(['wk_memberName', 'wk_lastSyncAt', 'wk_lastSyncReason', 'wk_lastSyncCount', 'wk_retentionDays']);
    const memberName = meta.wk_memberName || 'me';
    const retentionDays = Number.isFinite(parseInt(meta.wk_retentionDays, 10)) ? parseInt(meta.wk_retentionDays, 10) : DEFAULT_DAYS;

    const daysToShow = Math.min(MAX_BACKFILL_DAYS, Math.max(DEFAULT_DAYS, retentionDays));
    const dateKeys = buildDateKeys(daysToShow);
    const startKey = dateKeys[0];
    const endKey = dateKeys[dateKeys.length - 1];

    $('subtitle').textContent = `Last ${daysToShow} days • Cells: Spend | Estimate`;

    const parts = [];
    if (meta.wk_lastSyncAt) parts.push(`Last sync: ${new Date(meta.wk_lastSyncAt).toLocaleString()}`);
    if (meta.wk_lastSyncReason) parts.push(`(${meta.wk_lastSyncReason})`);
    if (typeof meta.wk_lastSyncCount === 'number') parts.push(`parsed: ${meta.wk_lastSyncCount}`);
    if (retentionDays) parts.push(`retention: ${retentionDays}d`);
    $('meta').textContent = parts.join(' ');

    let entries = [];
    try {
      entries = await readEntriesInRange(startKey, endKey);
    } catch (e) {
      setStatus('Failed to read local database. Try reloading the extension.');
      console.error(e);
      return;
    }

    if (!entries.length) {
      setStatus('No plus! entries found. Try Sync Now or open Trello so the session is valid.');
      $('tableWrap').hidden = true;
      return;
    }

    clearStatus();
    const p = pivot(entries, dateKeys);
    render(p, dateKeys, memberName);
  }

  async function doSyncNow() {
    setBusy(true);
    setStatus('Syncing (14 days)…');
    const res = await chrome.runtime.sendMessage({ type: 'SYNC_NOW' });
    if (!res?.ok) {
      setStatus(`Sync failed: ${res?.error || 'unknown error'}`);
      setBusy(false);
      return;
    }
    await refresh();
    setBusy(false);
  }

  async function doBackfill() {
    setBusy(true);
    setStatus('Backfilling (30 days)…');
    const res = await chrome.runtime.sendMessage({ type: 'BACKFILL', days: 30 });
    if (!res?.ok) {
      setStatus(`Backfill failed: ${res?.error || 'unknown error'}`);
      setBusy(false);
      return;
    }
    await refresh();
    setBusy(false);
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== 'SYNC_PROGRESS') return;
    const p = msg.payload || {};
    if (p.message) setStatus(p.message);
  });

  $('btnSync')?.addEventListener('click', () => doSyncNow().catch((e) => setStatus(`Sync failed: ${e?.message || e}`)));
  $('btnBackfill')?.addEventListener('click', () => doBackfill().catch((e) => setStatus(`Backfill failed: ${e?.message || e}`)));

  refresh();
})();
