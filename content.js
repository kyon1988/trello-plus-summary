(() => {
  // ====== Debug toggle ======
  const DEBUG = false;
  const log = (...args) => DEBUG && console.log("[WK]", ...args);

  /********************
   * Parsing rules
   ********************/
  const getCardShortLinkFromURL = () => {
    const m = window.location.pathname.match(/^\/c\/([A-Za-z0-9]+)(?:\/|$)/);
    return m ? m[1] : null;
  };

  const isPlusLine = (text) => !!text && /^\s*plus\!/i.test(text);

  const parsePlusLine = (text) => {
    if (!isPlusLine(text)) return null;

    const parts = text.trim().split(/\s+/);
    let idx = 1;

    // Optional: -3d
    if (parts[idx] && /^-\d+d$/i.test(parts[idx])) idx++;

    let spend = 0;
    let estimate = 0;

    if (parts[idx] && /^[0-9]*\.?[0-9]+\/[0-9]*\.?[0-9]+$/.test(parts[idx])) {
      const [x, y] = parts[idx].split("/");
      spend = x ? parseFloat(x) : 0;
      estimate = y ? parseFloat(y) : 0;
    } else if (parts[idx] && /^[0-9]*\.?[0-9]+\/$/.test(parts[idx])) {
      spend = parseFloat(parts[idx]);
      estimate = 0;
    } else if (parts[idx] && /^\/[0-9]*\.?[0-9]+$/.test(parts[idx])) {
      spend = 0;
      estimate = parseFloat(parts[idx].slice(1));
    } else {
      return null;
    }

    return { spend, estimate };
  };

  const fetchCardComments = async (shortLink) => {
    const url =
      `https://trello.com/1/cards/${shortLink}/actions` +
      `?filter=commentCard&memberCreator=true&fields=data,date,idMemberCreator,type`;
    const res = await fetch(url, { credentials: "include" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const actions = await res.json();
    return Array.isArray(actions) ? actions : [];
  };

  const aggregateByUser = (actions) => {
    const totals = new Map();

    for (const a of actions) {
      const text = a?.data?.text ?? "";
      if (!isPlusLine(text)) continue;
      const parsed = parsePlusLine(text);
      if (!parsed) continue;

      const memberName =
        a?.memberCreator?.fullName ||
        a?.memberCreator?.username ||
        a?.idMemberCreator ||
        "Unknown";

      const cur = totals.get(memberName) || { spend: 0, estimate: 0 };
      cur.spend += parsed.spend || 0;
      cur.estimate += parsed.estimate || 0;
      totals.set(memberName, cur);
    }

    const list = Array.from(totals.entries())
      .map(([user, v]) => ({ user, spend: v.spend, estimate: v.estimate }))
      .sort((a, b) => a.user.localeCompare(b.user));

    const totalSpend = list.reduce((s, r) => s + r.spend, 0);
    const totalEstimate = list.reduce((s, r) => s + r.estimate, 0);

    return { list, totalSpend, totalEstimate };
  };

  /********************
   * UI injection
   ********************/
  const PANEL_ID = "wk-plus-effort-summary";

  const escapeHtml = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\"/g, "&quot;")
      .replace(/'/g, "&#039;");

  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")
      return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const findActiveModalRoot = () => {
    const ae = document.activeElement;
    if (ae) {
      const w = ae.closest?.(".window");
      if (w) return { root: w, type: "modal-active" };
      const d = ae.closest?.('div[role="dialog"]');
      if (d) return { root: d, type: "dialog-active" };
    }

    const candidates = Array.from(document.querySelectorAll('.window, div[role="dialog"]')).filter(
      isVisible
    );

    if (candidates.length) {
      candidates.sort(
        (a, b) =>
          b.getBoundingClientRect().width * b.getBoundingClientRect().height -
          a.getBoundingClientRect().width * a.getBoundingClientRect().height
      );
      const root = candidates[0];
      return {
        root,
        type: root.classList.contains("window") ? "modal-visible" : "dialog-visible",
      };
    }

    return null;
  };

  const findHeaderAnchor = (root) => {
    if (!root) return null;
    return (
      root.querySelector(".window-header") ||
      root.querySelector('[data-testid="card-back-header"]') ||
      root.querySelector(".window-title") ||
      root.querySelector('[data-testid*="card-title"]') ||
      null
    );
  };

  /********************
   * Quick entry command builder
   ********************/
  const parseOffsetDays = (raw) => {
    const s = String(raw ?? "").trim();
    if (!s) return null;
    const m = s.match(/-?\d+/);
    if (!m) return null;
    const n = parseInt(m[0], 10);
    if (!Number.isFinite(n) || n === 0) return null;
    return n;
  };

  const parseNumberOrZero = (raw) => {
    const s = String(raw ?? "").trim();
    if (!s) return 0;
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : 0;
  };

  const formatNumberCompact = (n) => {
    if (!Number.isFinite(n)) return "0";
    if (Object.is(n, -0)) n = 0;
    return String(n);
  };

  const buildPlusCommand = (offsetRaw, spendRaw, estRaw, remarkRaw) => {
    const offset = parseOffsetDays(offsetRaw);
    const spend = parseNumberOrZero(spendRaw);
    const estimate = parseNumberOrZero(estRaw);

    const y = formatNumberCompact(spend);
    const z = formatNumberCompact(estimate);

    const remark = String(remarkRaw ?? "").trim();
    const remarkPart = remark ? ` ${remark}` : "";

    if (offset === null) return `plus! ${y}/${z}${remarkPart}`;

    const daysToken = offset < 0 ? `${offset}d` : `-${offset}d`;
    return `plus! ${daysToken} ${y}/${z}${remarkPart}`;
  };

  /********************
   * Comment editor (ProseMirror) insertion
   ********************/
  const findCommentEditor = (root) => {
    if (!root) return null;
    const commentHost =
      root.querySelector(".js-comment-editor") ||
      root.querySelector('[data-testid*="comment" i]') ||
      null;
    if (!commentHost) return null;

    return (
      commentHost.querySelector('#ak-editor-textarea[role="textbox"]') ||
      commentHost.querySelector('.ProseMirror[role="textbox"]') ||
      commentHost.querySelector('.ProseMirror') ||
      null
    );
  };

  const insertTextIntoEditor = (editorEl, text) => {
    if (!editorEl) return false;
    editorEl.focus();

    try {
      const ok = document.execCommand("insertText", false, text);
      if (ok) return true;
    } catch (_) {}

    try {
      const sel = window.getSelection();
      if (!sel) return false;

      if (!editorEl.contains(sel.anchorNode)) {
        const r = document.createRange();
        r.selectNodeContents(editorEl);
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
      }

      const range = sel.getRangeAt(0);
      range.deleteContents();
      range.insertNode(document.createTextNode(text));
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);

      editorEl.dispatchEvent(
        new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" })
      );
      return true;
    } catch (_) {
      return false;
    }
  };

  const setPanelMessage = (panel, msg, kind = "info") => {
    const el = panel.querySelector(".wk-plus-message");
    if (!el) return;
    el.textContent = msg;
    el.dataset.kind = kind;
    el.classList.add("wk-plus-message--show");
    clearTimeout(setPanelMessage._t);
    setPanelMessage._t = setTimeout(() => {
      el.classList.remove("wk-plus-message--show");
    }, 2500);
  };

  const bindEntryUI = (panel) => {
    if (!panel || panel.dataset.wkBound === "1") return;
    panel.dataset.wkBound = "1";

    const offsetEl = panel.querySelector("#wk-plus-offset");
    const spendEl = panel.querySelector("#wk-plus-spend");
    const estEl = panel.querySelector("#wk-plus-estimate");
    const remarkEl = panel.querySelector("#wk-plus-remark");

    const previewEl = panel.querySelector(".wk-plus-preview");
    const insertBtnEl = panel.querySelector(".wk-plus-insert");
    const clearBtnEl = panel.querySelector(".wk-plus-clear");

    const updatePreview = () => {
      const cmd = buildPlusCommand(offsetEl?.value, spendEl?.value, estEl?.value, remarkEl?.value);
      if (previewEl) previewEl.textContent = cmd;
    };

    const doInsert = async () => {
      const found = findActiveModalRoot();
      const root = found?.root;
      const cmd = buildPlusCommand(offsetEl?.value, spendEl?.value, estEl?.value, remarkEl?.value);

      try {
        await navigator.clipboard.writeText(cmd);
      } catch (_) {}

      const editor = findCommentEditor(root);
      if (!editor) {
        setPanelMessage(panel, "Cannot find comment editor. Click comment area then try again.", "warn");
        return;
      }

      const ok = insertTextIntoEditor(editor, cmd + "\n");
      if (!ok) {
        setPanelMessage(panel, "Failed to insert into comment editor. Try clicking comment box first.", "warn");
        return;
      }

      setPanelMessage(panel, "Inserted into comment ✅ (and copied)", "ok");
    };

    const doClear = () => {
      if (offsetEl) offsetEl.value = "";
      if (spendEl) spendEl.value = "";
      if (estEl) estEl.value = "";
      if (remarkEl) remarkEl.value = "";
      updatePreview();
      setPanelMessage(panel, "Cleared ✅", "ok");
      offsetEl?.focus?.();
    };

    [offsetEl, spendEl, estEl, remarkEl].forEach((el) => {
      if (!el) return;
      el.addEventListener("input", updatePreview);
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          doInsert();
        }
      });
    });

    if (insertBtnEl) insertBtnEl.addEventListener("click", doInsert);
    if (clearBtnEl) clearBtnEl.addEventListener("click", doClear);

    updatePreview();
  };

  const ensurePanel = () => {
    const found = findActiveModalRoot();
    if (!found) return null;
    const root = found.root;

    let panel = root.querySelector(`#${PANEL_ID}`);
    if (panel) {
      bindEntryUI(panel);
      return panel;
    }

    const header = findHeaderAnchor(root);
    if (!header) return null;

    panel = document.createElement("section");
    panel.id = PANEL_ID;
    panel.className = "wk-plus-inline";
    panel.innerHTML = `
      <div class="wk-plus-header">
        <div class="wk-plus-title">Effort Summary</div>
      </div>

      <div class="wk-plus-entry">
        <div class="wk-plus-field">
          <label class="wk-plus-label" for="wk-plus-offset">Offset (days)</label>
          <input id="wk-plus-offset" class="wk-plus-input" type="number" step="1" placeholder="e.g. 3" />
        </div>

        <div class="wk-plus-field">
          <label class="wk-plus-label" for="wk-plus-spend">Spend</label>
          <input id="wk-plus-spend" class="wk-plus-input" type="number" step="0.25" placeholder="e.g. 1.5" />
        </div>

        <div class="wk-plus-field">
          <label class="wk-plus-label" for="wk-plus-estimate">Estimate</label>
          <input id="wk-plus-estimate" class="wk-plus-input" type="number" step="0.25" placeholder="e.g. 2" />
        </div>

        <div class="wk-plus-field wk-plus-field--remark">
          <label class="wk-plus-label" for="wk-plus-remark">Remark (optional)</label>
          <input id="wk-plus-remark" class="wk-plus-input" type="text" placeholder="e.g. design review" />
        </div>

        <div class="wk-plus-actions">
          <button type="button" class="wk-plus-insert">Insert</button>
          <button type="button" class="wk-plus-clear">Clear</button>
        </div>
      </div>

      <div class="wk-plus-preview" aria-live="polite"></div>
      <div class="wk-plus-message" role="status" aria-live="polite"></div>

      <div class="wk-plus-body">
        <div class="wk-plus-status">Loading…</div>
      </div>
    `;

    header.insertAdjacentElement("afterend", panel);
    bindEntryUI(panel);
    return panel;
  };

  const renderTableHTML = ({ list, totalSpend, totalEstimate }) => {
    if (!list.length) {
      return `<div class="wk-plus-empty">No matching <b>plus!</b> comments found on this card.</div>`;
    }

    const rows = list
      .map(
        (r) => `
          <tr>
            <td class="wk-plus-td-user">${escapeHtml(r.user)}</td>
            <td class="wk-plus-td-num">${r.spend.toFixed(2)}</td>
            <td class="wk-plus-td-num">${r.estimate.toFixed(2)}</td>
          </tr>`
      )
      .join("");

    return `
      <table class="wk-plus-table">
        <thead>
          <tr>
            <th class="wk-plus-th">User</th>
            <th class="wk-plus-th wk-plus-th-num">Spend</th>
            <th class="wk-plus-th wk-plus-th-num">Estimate</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
        <tfoot>
          <tr>
            <td class="wk-plus-td-total"><b>Total</b></td>
            <td class="wk-plus-td-num wk-plus-td-total"><b>${totalSpend.toFixed(2)}</b></td>
            <td class="wk-plus-td-num wk-plus-td-total"><b>${totalEstimate.toFixed(2)}</b></td>
          </tr>
        </tfoot>
      </table>`;
  };

  /********************
   * Update control
   ********************/
  let updateTimer = null;
  let lastShortLink = null;
  let lastUpdateAt = 0;
  const MIN_UPDATE_INTERVAL_MS = 3000;

  const scheduleUpdate = (reason = "") => {
    if (updateTimer) clearTimeout(updateTimer);
    updateTimer = setTimeout(() => updatePanel(reason).catch((e) => log("update error", e)), 250);
  };

  const updatePanel = async (reason = "") => {
    const shortLink = getCardShortLinkFromURL();
    if (!shortLink) return;

    const now = Date.now();
    if (shortLink === lastShortLink && now - lastUpdateAt < MIN_UPDATE_INTERVAL_MS) return;

    const panel = ensurePanel();
    if (!panel) return;

    lastShortLink = shortLink;
    lastUpdateAt = now;

    const body = panel.querySelector(".wk-plus-body");
    if (body) body.innerHTML = `<div class="wk-plus-status">Loading…</div>`;

    const actions = await fetchCardComments(shortLink);
    const agg = aggregateByUser(actions);

    if (body) body.innerHTML = renderTableHTML(agg);
  };

  /********************
   * Observe SPA changes
   ********************/
  const startObservers = () => {
    const mo = new MutationObserver((mutations) => {
      for (const m of mutations) {
        const t = m.target;
        if (t && t.closest && t.closest(`#${PANEL_ID}`)) return;
      }
      if (getCardShortLinkFromURL()) scheduleUpdate("mutation");
    });

    mo.observe(document.documentElement, { childList: true, subtree: true });

    const _pushState = history.pushState;
    history.pushState = function () {
      _pushState.apply(this, arguments);
      lastUpdateAt = 0;
      scheduleUpdate("pushState");
    };

    const _replaceState = history.replaceState;
    history.replaceState = function () {
      _replaceState.apply(this, arguments);
      lastUpdateAt = 0;
      scheduleUpdate("replaceState");
    };

    window.addEventListener("popstate", () => {
      lastUpdateAt = 0;
      scheduleUpdate("popstate");
    });

    scheduleUpdate("init");
  };

  startObservers();
})();
