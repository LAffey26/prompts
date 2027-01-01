function el(doc, tag, props = {}, ...children) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "style" && v && typeof v === "object") Object.assign(node.style, v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== undefined && v !== null) node[k] = v;
  }
  for (const c of children) {
    if (c !== undefined && c !== null) node.append(c);
  }
  return node;
}

function formatTime(iso) {
  if (!iso) return "ещё не было";
  try {
    return new Date(iso).toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

const CLOUD_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>';

function mountSyncPanel(ctx, container, signal) {
  const doc = container.ownerDocument;
  const root = el(doc, "div", {
    style: {
      display: "flex",
      flexDirection: "column",
      gap: "10px",
      fontSize: "13px",
      lineHeight: "1.45",
      maxWidth: "420px",
    },
  });

  const infoBox = el(doc, "div", {
    style: {
      padding: "8px 10px",
      borderRadius: "8px",
      border: "1px solid rgba(128,128,128,0.28)",
      display: "flex",
      flexDirection: "column",
      gap: "3px",
      fontSize: "12px",
    },
  });

  const statusText = el(doc, "div", { style: { fontWeight: "500" }, textContent: "Загрузка статуса iCloud..." });
  const countsText = el(doc, "div", { style: { opacity: "0.8" }, textContent: "" });
  const lastSyncText = el(doc, "div", { style: { opacity: "0.7" }, textContent: "" });
  infoBox.append(statusText, countsText, lastSyncText);

  const btnStyle = {
    flex: "1",
    padding: "7px 10px",
    borderRadius: "7px",
    border: "1px solid rgba(128,128,128,0.45)",
    background: "transparent",
    color: "inherit",
    cursor: "pointer",
    fontSize: "12.5px",
    fontWeight: "500",
    whiteSpace: "nowrap",
  };

  const pushBtn = el(doc, "button", { type: "button", style: btnStyle, textContent: "↑ В облако" });
  const pullBtn = el(doc, "button", { type: "button", style: btnStyle, textContent: "↓ Из облака" });
  const btnRow = el(doc, "div", { style: { display: "flex", gap: "8px" } }, pushBtn, pullBtn);

  const feedback = el(doc, "div", {
    style: { minHeight: "18px", fontSize: "12px", opacity: "0.9", whiteSpace: "pre-wrap" },
  });

  root.append(infoBox, btnRow, feedback);
  container.append(root);

  const setBusy = busy => {
    pushBtn.disabled = busy;
    pullBtn.disabled = busy;
    pushBtn.style.opacity = busy ? "0.55" : "1";
    pullBtn.style.opacity = busy ? "0.55" : "1";
  };

  const renderStatus = s => {
    if (signal.aborted || !s) return;
    if (!s.found) {
      statusText.textContent = "iCloud Drive: не найден";
      countsText.textContent = `Локально: чатов ${s.localChats} · файлов графа ${s.localGraph}`;
      lastSyncText.textContent = "Проверьте, что включён iCloud Drive.";
      return;
    }
    statusText.textContent = "iCloud Drive: подключён";
    countsText.textContent = `Локально: ${s.localChats} чат(ов), ${s.localGraph} граф · В облаке: ${s.cloudChats} чат(ов), ${s.cloudGraph} граф`;
    const who = s.meta?.platform ? ` (${s.meta.platform})` : "";
    lastSyncText.textContent = `Последняя выгрузка: ${formatTime(s.meta?.lastPushAt)}${who}`;
  };

  async function refresh() {
    try {
      const s = await ctx.call("status");
      renderStatus(s);
    } catch (err) {
      if (!signal.aborted) feedback.textContent = `Ошибка: ${err?.message || err}`;
    }
  }

  pushBtn.addEventListener("click", async () => {
    setBusy(true);
    feedback.textContent = "Выгружаю чаты и граф в iCloud...";
    try {
      const res = await ctx.call("push");
      if (signal.aborted) return;
      renderStatus(res.status);
      feedback.textContent = res.pushed > 0
        ? `Готово: выгружено файлов — ${res.pushed}.`
        : "Всё уже актуально в iCloud.";
    } catch (err) {
      if (!signal.aborted) feedback.textContent = `Ошибка выгрузки: ${err?.message || err}`;
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  });

  pullBtn.addEventListener("click", async () => {
    setBusy(true);
    feedback.textContent = "Подтягиваю сохранения из iCloud...";
    try {
      const res = await ctx.call("pull");
      if (signal.aborted) return;
      renderStatus(res.status);
      feedback.textContent = res.pulled > 0
        ? `Подтянуто файлов: ${res.pulled} (локальный бэкап сохранён). Перезапустите LearnHarness или обновите страницу, чтобы увидеть свежие чаты.`
        : "Локальная копия уже совпадает с облаком.";
    } catch (err) {
      if (!signal.aborted) feedback.textContent = `Ошибка загрузки: ${err?.message || err}`;
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  });

  refresh();
  return () => container.replaceChildren();
}

export function activate(ctx) {
  ctx.registerAction({
    id: "icloud-sync-dialog",
    name: "iCloud Sync",
    icon: CLOUD_SVG,
    run() {
      const dialogController = new AbortController();
      const onHostAbort = () => dialogController.abort();
      ctx.signal.addEventListener("abort", onHostAbort, { once: true });
      ctx.ui.openDialog(
        {
          title: "iCloud Sync",
          content: container => {
            const dispose = mountSyncPanel(ctx, container, dialogController.signal);
            return () => {
              dialogController.abort();
              ctx.signal.removeEventListener("abort", onHostAbort);
              dispose?.();
            };
          },
        },
        { signal: ctx.signal }
      );
    },
  });

  // Compact icon-only button in lesson top-bar + entry in sidebar
  ctx.placeAction({ id: "icloud-sidebar", actionId: "icloud-sync-dialog", location: "sidebar" });
  ctx.placeAction({
    id: "icloud-topbar",
    actionId: "icloud-sync-dialog",
    location: "top-bar",
    sessions: ["teaching", "practice"],
    iconOnly: true,
  });

  ctx.registerSettings((container, signal) => mountSyncPanel(ctx, container, signal));
}
