// ChatGPT Selective Bulk Delete — fixed for 2026 sidebar DOM changes
// Works by injecting checkboxes next to each visible chat in the LEFT sidebar,
// then automating: (… menu) -> Delete -> Confirm Delete (modal).
// Notes:
// - Chat list is virtualized. Only visible/loaded chats can be deleted in one pass.
// - Run in batches (e.g., 25–100), scroll, repeat.

(() => {
  "use strict";

  // ---------- config ----------
  const CFG = {
    injectEveryMs: 1500,
    maxDeleteWaitMs: 6000,
    maxMenuWaitMs: 4000,
    maxDialogWaitMs: 6000,
    betweenDeletesMs: 450,
    hoverDelayMs: 120,
    menuOpenDelayMs: 200,
  };

  // ---------- state ----------
  const STATE = {
    selected: new Set(), // stores normalized path: /c/<id>
    uiMounted: false,
    running: false,
    stop: false,
    lastInjectAt: 0,
  };

  // ---------- helpers ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function now() {
    return Date.now();
  }

  function normalizeToChatPath(href) {
    if (!href) return null;
    try {
      const u = new URL(href, window.location.origin);
      const p = u.pathname || "";
      // Expected: /c/<id> or /c/<id>/...
      const idx = p.indexOf("/c/");
      if (idx === -1) return null;
      // Keep only /c/<id>
      const parts = p.slice(idx).split("/").filter(Boolean); // ["c", "<id>", ...]
      if (parts.length < 2) return null;
      return `/${parts[0]}/${parts[1]}`; // "/c/<id>"
    } catch {
      // Relative-ish fallback
      const idx = href.indexOf("/c/");
      if (idx === -1) return null;
      const p = href.slice(idx).split("?")[0].split("#")[0];
      const parts = p.split("/").filter(Boolean);
      if (parts.length < 2) return null;
      return `/${parts[0]}/${parts[1]}`;
    }
  }

  function normalizeIdToChatPath(id) {
    if (!id) return null;
    const trimmed = String(id).trim();
    if (!/^[a-z0-9-]{8,}$/i.test(trimmed)) return null;
    return `/c/${trimmed}`;
  }

  function getSidebarRoot() {
    const candidates = [
      "aside",
      '[data-testid="sidebar"]',
      '[data-testid="history-panel"]',
      'nav[aria-label*="Chat history" i]',
      'nav[aria-label*="History" i]',
      "nav",
    ];

    for (const selector of candidates) {
      const el = document.querySelector(selector);
      if (!el) continue;
      if (
        el.querySelector('a[href*="/c/"]') ||
        el.querySelector(
          '[data-testid*="history-item" i], [data-testid*="conversation-item" i], [data-testid*="chat-item" i]'
        )
      ) {
        return el;
      }
    }

    const anyAnchor = document.querySelector('a[href*="/c/"]');
    if (anyAnchor) {
      return (
        anyAnchor.closest(
          'aside, nav, [data-testid="sidebar"], [data-testid="history-panel"]'
        ) || anyAnchor.parentElement
      );
    }

    return null;
  }

  function isElementVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return true;
    const child = el.querySelector("*");
    if (!child) return false;
    const childRect = child.getBoundingClientRect();
    return childRect.width > 0 && childRect.height > 0;
  }

  function getSidebarChatItems() {
    const root = getSidebarRoot() || document;

    const items = [];
    const anchors = Array.from(root.querySelectorAll('a[href*="/c/"]'));

    for (const a of anchors) {
      const row = findRowForAnchor(a) || a;
      const path =
        normalizeToChatPath(a.getAttribute("href")) ||
        normalizeIdToChatPath(a.getAttribute("href")) ||
        normalizeIdToChatPath(a.getAttribute("data-conversation-id")) ||
        normalizeIdToChatPath(a.getAttribute("data-id")) ||
        normalizeIdToChatPath(row?.getAttribute?.("data-conversation-id")) ||
        normalizeIdToChatPath(row?.getAttribute?.("data-id"));
      items.push({ anchor: a, row, path });
    }

    if (items.length === 0) {
      const rows = Array.from(
        root.querySelectorAll(
          '[data-testid*="history-item" i], [data-testid*="conversation-item" i], [data-testid*="chat-item" i]'
        )
      );

      for (const row of rows) {
        const anchor = row.querySelector('a[href*="/c/"]');
        const href =
          anchor?.getAttribute("href") ||
          row.getAttribute("data-href") ||
          row.getAttribute("href");
        const path =
          normalizeToChatPath(href) ||
          normalizeIdToChatPath(href) ||
          normalizeIdToChatPath(row.getAttribute("data-conversation-id")) ||
          normalizeIdToChatPath(row.getAttribute("data-id"));
        items.push({ anchor: anchor || row, row, path });
      }
    }

    const seen = new Set();
    const visible = [];
    for (const item of items) {
      if (!item.path || !item.row) continue;
      if (!isElementVisible(item.row)) continue;
      if (seen.has(item.path)) continue;
      seen.add(item.path);
      visible.push(item);
    }

    return visible;
  }

  function findRowForAnchor(a) {
    if (!a) return null;
    if (
      a.matches(
        '[data-sidebar-item="true"], [data-discover="true"], [data-conversation-id], [data-id], [role="treeitem"]'
      )
    ) {
      return a;
    }

    // Try likely row containers first
    return (
      a.closest('[data-testid*="history-item" i]') ||
      a.closest('[data-testid*="conversation-item" i]') ||
      a.closest('[data-testid*="chat-item" i]') ||
      a.closest("li") ||
      a.closest('[role="listitem"]') ||
      a.closest('div[role="button"]') || // sometimes each row is a div button
      a.closest('div[role="treeitem"]') ||
      a
    );
  }

  function findOverflowButton(row) {
    if (!row) return null;

    const btns = Array.from(row.querySelectorAll("button"));
    if (!btns.length) return null;

    const labeled = btns.find((b) => {
      const label = (b.getAttribute("aria-label") || "").toLowerCase();
      return (
        label.includes("more") ||
        label.includes("options") ||
        label.includes("menu")
      );
    });
    return labeled || btns[btns.length - 1] || null;
  }

  async function waitFor(predicate, timeoutMs) {
    const start = now();
    while (now() - start < timeoutMs) {
      const v = predicate();
      if (v) return v;
      await sleep(80);
    }
    return null;
  }

  function findOpenMenuDeleteItem() {
    // Menus are usually portals at document body level
    const menus = Array.from(document.querySelectorAll('[role="menu"]'));
    for (const menu of menus) {
      const items = Array.from(menu.querySelectorAll('[role="menuitem"], button, div, a'));
      // Prefer exact "Delete"
      const exact = items.find((el) => (el.textContent || "").trim() === "Delete");
      if (exact) return exact;

      // Fuzzy contains delete
      const fuzzy = items.find((el) => ((el.textContent || "").toLowerCase()).includes("delete"));
      if (fuzzy) return fuzzy;
    }

    // Fallback: sometimes menuitems are not nested under role=menu
    const global = Array.from(document.querySelectorAll('[role="menuitem"], button, div, a'));
    return global.find((el) => (el.textContent || "").trim() === "Delete") ||
           global.find((el) => ((el.textContent || "").toLowerCase()).includes("delete")) ||
           null;
  }

  function findConfirmDeleteButton() {
    const dialog =
      document.querySelector('[role="dialog"]') ||
      document.querySelector("dialog");

    const scope = dialog || document;
    const btns = Array.from(scope.querySelectorAll("button"));

    // Prefer exact "Delete" inside dialog
    const exact = btns.find((b) => (b.textContent || "").trim() === "Delete");
    if (exact) return exact;

    // Fuzzy delete
    return btns.find((b) => ((b.textContent || "").toLowerCase()).includes("delete")) || null;
  }

  function setStatus(msg) {
    const el = document.getElementById("bulkDeleteStatus");
    if (el) el.textContent = msg;
  }

  function refreshCounts() {
    const found = getSidebarChatItems().length;
    const foundEl = document.getElementById("bulkDeleteFound");
    const selEl = document.getElementById("bulkDeleteSelected");
    if (foundEl) foundEl.textContent = `Found (visible): ${found}`;
    if (selEl) selEl.textContent = `Selected: ${STATE.selected.size}`;
  }

  // ---------- UI ----------
  function mountUI() {
    if (STATE.uiMounted) return;
    STATE.uiMounted = true;

    // Button
    const btn = document.createElement("button");
    btn.id = "bulkDeleteButton";
    btn.textContent = "Delete Selected Chats";
    Object.assign(btn.style, {
      position: "fixed",
      bottom: "20px",
      right: "20px",
      zIndex: "2147483647",
      padding: "10px 14px",
      backgroundColor: "#d33",
      color: "#fff",
      border: "none",
      borderRadius: "10px",
      cursor: "pointer",
      fontWeight: "700",
    });

    // Panel
    const panel = document.createElement("div");
    panel.id = "bulkDeletePanel";
    Object.assign(panel.style, {
      position: "fixed",
      bottom: "70px",
      right: "20px",
      zIndex: "2147483647",
      width: "260px",
      padding: "12px",
      borderRadius: "12px",
      background: "rgba(20,20,20,.92)",
      color: "#fff",
      fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, sans-serif",
      fontSize: "13px",
      boxShadow: "0 10px 30px rgba(0,0,0,0.35)",
    });

    panel.innerHTML = `
      <div style="font-weight:800; margin-bottom:6px;">Bulk Cleanup 🧹</div>
      <div id="bulkDeleteFound" style="opacity:.9; margin-bottom:6px;">Found (visible): 0</div>
      <div id="bulkDeleteSelected" style="margin-bottom:8px;">Selected: 0</div>
      <div style="display:flex; gap:8px; margin-bottom:8px;">
        <button id="bulkSelectVisible" style="flex:1; padding:8px; border-radius:10px; border:0; cursor:pointer;">Select visible</button>
        <button id="bulkClear" style="flex:1; padding:8px; border-radius:10px; border:0; cursor:pointer;">Clear</button>
      </div>
      <button id="bulkStop" style="width:100%; padding:8px; border-radius:10px; border:0; cursor:pointer;">STOP</button>
      <div id="bulkDeleteStatus" style="margin-top:10px; opacity:.85;"></div>
    `;

    document.body.appendChild(panel);
    document.body.appendChild(btn);

    document.getElementById("bulkSelectVisible")?.addEventListener("click", () => {
      const items = getSidebarChatItems();
      for (const item of items) {
        const { row, path } = item;
        if (!row || !path) continue;
        const cb = row?.querySelector?.('input.bulk-delete-checkbox');
        if (cb && !cb.checked) {
          cb.checked = true;
          STATE.selected.add(path);
        }
      }
      refreshCounts();
      setStatus(`Selected ${items.length} visible chats.`);
    });

    document.getElementById("bulkClear")?.addEventListener("click", () => {
      // Uncheck visible checkboxes; clear selection set
      const items = getSidebarChatItems();
      for (const item of items) {
        const { row } = item;
        const cb = row?.querySelector?.('input.bulk-delete-checkbox');
        if (cb) cb.checked = false;
      }
      STATE.selected.clear();
      refreshCounts();
      setStatus("Cleared selection.");
    });

    document.getElementById("bulkStop")?.addEventListener("click", () => {
      STATE.stop = true;
      setStatus("Stopping… (current delete will finish, then stop)");
    });

    btn.addEventListener("click", deleteSelectedChats);

    // Hotkey: Shift+Esc to stop
    document.addEventListener("keydown", (e) => {
      if (e.shiftKey && e.key === "Escape") {
        STATE.stop = true;
        setStatus("Stopping… (Shift+Esc)");
      }
    });

    refreshCounts();
  }

  // ---------- checkbox injection ----------
  function addCheckboxesToChats() {
    if (STATE.running) return;
    if (STATE.stop) return;

    const items = getSidebarChatItems();
    for (const item of items) {
      const { row, path } = item;
      if (!path || !row) continue;

      // Avoid duplicates using a marker on the row
      if (row.dataset.bulkDeleteInjected === "1") {
        // Keep checkbox in sync if selection already contains it
        const existing = row.querySelector('input.bulk-delete-checkbox');
        if (existing) existing.checked = STATE.selected.has(path);
        continue;
      }

      // Create checkbox
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = "bulk-delete-checkbox";
      cb.checked = STATE.selected.has(path);
      cb.style.marginRight = "8px";
      cb.style.transform = "scale(1.05)";
      cb.style.flex = "0 0 auto";

      // Prevent opening chat when interacting with checkbox
      cb.addEventListener("click", (e) => {
        e.stopPropagation();
      });
      cb.addEventListener("mousedown", (e) => {
        e.stopPropagation();
      });

      cb.addEventListener("change", () => {
        if (cb.checked) STATE.selected.add(path);
        else STATE.selected.delete(path);
        refreshCounts();
      });

      // Put checkbox at the start of the row/container, without touching anchor layout
      row.prepend(cb);
      row.dataset.bulkDeleteInjected = "1";
    }

    refreshCounts();
  }

  // ---------- deletion ----------
  function showConfirmationModal(selectedCount, onConfirm, onCancel) {
    const modalBackground = document.createElement("div");
    modalBackground.id = "bulk-delete-modal-background";
    Object.assign(modalBackground.style, {
      position: "fixed",
      top: "0",
      left: "0",
      width: "100%",
      height: "100%",
      backgroundColor: "rgba(0, 0, 0, 0.55)",
      display: "flex",
      justifyContent: "center",
      alignItems: "center",
      zIndex: "2147483647",
    });

    const modalContent = document.createElement("div");
    Object.assign(modalContent.style, {
      backgroundColor: "#222",
      padding: "18px",
      borderRadius: "12px",
      boxShadow: "0 2px 18px rgba(0,0,0,0.35)",
      textAlign: "center",
      maxWidth: "320px",
      color: "#fff",
      fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, sans-serif",
    });

    const modalText = document.createElement("p");
    modalText.textContent = `Delete ${selectedCount} selected chats? (Visible chats only)`;
    Object.assign(modalText.style, {
      fontSize: "15px",
      marginBottom: "14px",
    });
    modalContent.appendChild(modalText);

    const confirmButton = document.createElement("button");
    confirmButton.textContent = "Yes, Delete";
    Object.assign(confirmButton.style, {
      margin: "6px",
      padding: "10px 14px",
      backgroundColor: "#d33",
      color: "#fff",
      border: "none",
      borderRadius: "10px",
      cursor: "pointer",
      fontWeight: "700",
    });

    const cancelButton = document.createElement("button");
    cancelButton.textContent = "Cancel";
    Object.assign(cancelButton.style, {
      margin: "6px",
      padding: "10px 14px",
      backgroundColor: "#444",
      color: "#fff",
      border: "none",
      borderRadius: "10px",
      cursor: "pointer",
      fontWeight: "600",
    });

    modalContent.appendChild(confirmButton);
    modalContent.appendChild(cancelButton);
    modalBackground.appendChild(modalContent);
    document.body.appendChild(modalBackground);

    confirmButton.addEventListener("click", () => {
      modalBackground.remove();
      onConfirm();
    });
    cancelButton.addEventListener("click", () => {
      modalBackground.remove();
      onCancel();
    });
  }

  async function deleteSelectedChats() {
    if (STATE.running) return;

    const count = STATE.selected.size;
    if (count === 0) {
      alert("Please select at least one chat to delete.");
      return;
    }

    showConfirmationModal(count, async () => {
      STATE.running = true;
      STATE.stop = false;

      try {
        const items = Array.from(STATE.selected);

        for (let i = 0; i < items.length; i++) {
          if (STATE.stop) break;

          const path = items[i];
          setStatus(`(${i + 1}/${items.length}) Deleting ${path}…`);

          // Find the currently loaded row for this chat
          const visibleItems = getSidebarChatItems();
          const match = visibleItems.find((item) => item.path === path);

          if (!match) {
            // Not loaded/visible due to virtualization; skip for this pass
            setStatus(`Skipped ${path} (not visible). Scroll and try again.`);
            await sleep(250);
            continue;
          }

          const row = match.row;
          if (!row) continue;

          row.scrollIntoView({ block: "center" });

          // Some UI requires hover to reveal the overflow button
          row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true, view: window }));
          await sleep(CFG.hoverDelayMs);

          const overflow = findOverflowButton(row);
          if (!overflow) {
            console.log("No overflow button found for", path);
            continue;
          }

          // Open menu (some builds react better to pointerdown + click)
          overflow.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse" }));
          overflow.click();
          await sleep(CFG.menuOpenDelayMs);

          const delItem = await waitFor(() => findOpenMenuDeleteItem(), CFG.maxMenuWaitMs);
          if (!delItem) {
            console.log("No delete menu item found for", path);
            continue;
          }
          delItem.click();

          const confirmBtn = await waitFor(() => findConfirmDeleteButton(), CFG.maxDialogWaitMs);
          if (!confirmBtn) {
            console.log("No confirm delete button found for", path);
            continue;
          }
          confirmBtn.click();

          // Allow UI to process deletion
          await sleep(CFG.betweenDeletesMs);

          // Remove from selection and uncheck if visible
          STATE.selected.delete(path);
          const cb = row.querySelector('input.bulk-delete-checkbox');
          if (cb) cb.checked = false;

          refreshCounts();
        }

        setStatus(STATE.stop ? "Stopped." : "Done ✅");
      } finally {
        STATE.running = false;
        // Re-inject checkboxes in case DOM re-rendered
        addCheckboxesToChats();
      }
    }, () => {
      setStatus("Cancelled.");
    });
  }

  // ---------- boot ----------
  function boot() {
    mountUI();

    // Gentle interval-based injector (no MutationObserver lockups)
    setInterval(() => {
      if (STATE.stop) return;
      addCheckboxesToChats();
    }, CFG.injectEveryMs);

    addCheckboxesToChats();
  }

  // Start after load (but also handle SPA navigations)
  window.addEventListener("load", boot);
  // In case load already fired
  if (document.readyState === "complete" || document.readyState === "interactive") {
    boot();
  }
})();
