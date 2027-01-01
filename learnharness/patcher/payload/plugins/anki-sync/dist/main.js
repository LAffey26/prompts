function el(doc, tag, props = {}, ...children) {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "style" && value && typeof value === "object") {
      Object.assign(node.style, value);
    } else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value !== undefined && value !== null) {
      node[key] = value;
    }
  }
  for (const child of children) {
    if (child !== undefined && child !== null) node.append(child);
  }
  return node;
}

export function activate(ctx) {
  // Custom tool renderers for clean cards inside LearnHarness chat
  ctx.registerToolRenderer({
    toolName: "anki_status",
    mount(container, tool) {
      const doc = container.ownerDocument;
      const box = el(doc, "div", { style: { fontSize: "13px", lineHeight: "1.45" } });
      if (tool.state === "output-error") {
        box.append(el(doc, "div", { textContent: `Anki: ${tool.errorText || "нет подключения"}` }));
      } else if (tool.state === "output-available" && tool.output) {
        const d = tool.output;
        box.append(
          el(doc, "strong", { textContent: `AnkiConnect v${d.ankiConnectVersion} подключён` }),
          el(doc, "div", {
            textContent: `Колода: ${d.targetDeck} · Тип записи: ${d.resolvedModel} · Колод в Anki: ${(d.decks || []).length}`,
          })
        );
      } else {
        box.append(el(doc, "div", { textContent: "Проверка подключения к Anki..." }));
      }
      container.append(box);
      return () => container.replaceChildren();
    },
  });

  ctx.registerToolRenderer({
    toolName: "anki_get_study_summary",
    mount(container, tool) {
      const doc = container.ownerDocument;
      const box = el(doc, "div", { style: { fontSize: "13px", lineHeight: "1.45" } });
      if (tool.state === "output-error") {
        box.append(el(doc, "div", { textContent: `Ошибка чтения прогресса: ${tool.errorText || "error"}` }));
      } else if (tool.state === "output-available" && tool.output) {
        const d = tool.output;
        box.append(
          el(doc, "strong", { textContent: "Анализ изученного материала LearnHarness" }),
          el(doc, "div", {
            textContent: `Узлов графа найдено: ${d.matchedGraphNodes} (из ${d.totalGraphNodes}) · Недавних сессий: ${d.recentSessions}`,
          })
        );
      } else {
        box.append(el(doc, "div", { textContent: "Читаю граф знаний и недавние чаты LearnHarness..." }));
      }
      container.append(box);
      return () => container.replaceChildren();
    },
  });

  ctx.registerToolRenderer({
    toolName: "anki_list_cards",
    mount(container, tool) {
      const doc = container.ownerDocument;
      const box = el(doc, "div", { style: { fontSize: "13px", lineHeight: "1.45" } });
      if (tool.state === "output-error") {
        box.append(el(doc, "div", { textContent: `Ошибка чтения Anki: ${tool.errorText || "error"}` }));
      } else if (tool.state === "output-available" && tool.output) {
        const d = tool.output;
        box.append(
          el(doc, "strong", { textContent: `Проверены карточки в колоде «${d.deck}»` }),
          el(doc, "div", { textContent: `Найдено существующих карточек: ${d.totalFound}` })
        );
      } else {
        box.append(el(doc, "div", { textContent: "Проверяю существующие карточки в Anki..." }));
      }
      container.append(box);
      return () => container.replaceChildren();
    },
  });

  ctx.registerToolRenderer({
    toolName: "anki_audit_deck",
    mount(container, tool) {
      const doc = container.ownerDocument;
      const box = el(doc, "div", { style: { fontSize: "13px", lineHeight: "1.45" } });
      if (tool.state === "output-error") {
        box.append(el(doc, "div", { textContent: `Ошибка аудита колоды: ${tool.errorText || "error"}` }));
      } else if (tool.state === "output-available" && tool.output) {
        const d = tool.output;
        const range = d.returned ? `${d.offset + 1}–${d.offset + d.returned} из ${d.totalNotes}` : `0 из ${d.totalNotes}`;
        box.append(
          el(doc, "strong", { textContent: `Проверка колоды «${d.deck}»` }),
          el(doc, "div", { textContent: `Прочитано карточек: ${range}${d.hasMore ? " (читаю дальше…)" : ""}` })
        );
      } else {
        box.append(el(doc, "div", { textContent: "Читаю карточки колоды для проверки..." }));
      }
      container.append(box);
      return () => container.replaceChildren();
    },
  });

  ctx.registerToolRenderer({
    toolName: "anki_add_cards",
    mount(container, tool) {
      const doc = container.ownerDocument;
      const box = el(doc, "div", { style: { fontSize: "13px", lineHeight: "1.45" } });
      if (tool.state === "output-error") {
        box.append(el(doc, "div", { textContent: `Не удалось добавить карточки: ${tool.errorText || "error"}` }));
      } else if (tool.state === "output-available" && tool.output) {
        const d = tool.output;
        const syncText = d.synced
          ? " · синхронизировано с AnkiWeb"
          : d.syncError
            ? ` · ошибка синхронизации: ${d.syncError}`
            : "";
        box.append(
          el(doc, "strong", { textContent: `Anki: добавлено ${d.added} из ${d.requested} в «${d.deck}»` }),
          el(doc, "div", {
            textContent: `Пропущено дубликатов: ${d.skippedDuplicates}${syncText}`,
          })
        );
      } else {
        box.append(el(doc, "div", { textContent: "Добавляю карточки в Anki..." }));
      }
      container.append(box);
      return () => container.replaceChildren();
    },
  });

  // Settings UI inside Settings -> Community plugins -> Anki Sync
  ctx.registerSettings((container, signal) => {
    const doc = container.ownerDocument;
    const root = el(doc, "div", {
      style: { display: "flex", flexDirection: "column", gap: "12px", maxWidth: "560px", fontSize: "13px" },
    });

    const hint = el(doc, "p", {
      style: { margin: "0", opacity: "0.8" },
      textContent:
        "Для работы откройте Anki Desktop с установленным аддоном AnkiConnect (код 2055492159). В любом чате просто попросите учителя создать или обновить карточки Anki по пройденным темам.",
    });

    const fieldStyle = {
      width: "100%",
      padding: "6px 8px",
      borderRadius: "6px",
      border: "1px solid currentColor",
      background: "transparent",
      color: "inherit",
      fontSize: "13px",
      boxSizing: "border-box",
    };

    const urlInput = el(doc, "input", { type: "text", style: fieldStyle, placeholder: "http://127.0.0.1:8765" });
    const deckInput = el(doc, "input", { type: "text", style: fieldStyle, placeholder: "Default" });
    const modelInput = el(doc, "input", { type: "text", style: fieldStyle, placeholder: "auto (Basic / Простая)" });
    const tagInput = el(doc, "input", { type: "text", style: fieldStyle, placeholder: "learnharness" });
    const syncCheckbox = el(doc, "input", { type: "checkbox" });

    const row = (label, input) =>
      el(
        doc,
        "label",
        { style: { display: "flex", flexDirection: "column", gap: "4px" } },
        el(doc, "span", { style: { fontWeight: "500" }, textContent: label }),
        input
      );

    const syncRow = el(
      doc,
      "label",
      { style: { display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" } },
      syncCheckbox,
      el(doc, "span", { textContent: "Автоматически синхронизировать с облаком AnkiWeb после добавления карточек" })
    );

    const statusLine = el(doc, "div", { style: { minHeight: "20px", opacity: "0.9", whiteSpace: "pre-wrap" } });
    const btnStyle = {
      padding: "6px 12px",
      borderRadius: "6px",
      border: "1px solid currentColor",
      background: "transparent",
      color: "inherit",
      cursor: "pointer",
      fontSize: "13px",
    };

    const saveBtn = el(doc, "button", { type: "button", style: btnStyle, textContent: "Сохранить" });
    const testBtn = el(doc, "button", { type: "button", style: btnStyle, textContent: "Проверить Anki" });
    const syncBtn = el(doc, "button", { type: "button", style: btnStyle, textContent: "Синхронизировать AnkiWeb" });

    const actions = el(doc, "div", { style: { display: "flex", gap: "8px", flexWrap: "wrap" } }, saveBtn, testBtn, syncBtn);

    root.append(
      hint,
      row("URL AnkiConnect", urlInput),
      row("Колода Anki (одна, новая не создаётся)", deckInput),
      row("Тип записи (auto / Basic / Простая)", modelInput),
      row("Базовый тег", tagInput),
      syncRow,
      actions,
      statusLine
    );
    container.append(root);

    const setStatus = text => {
      if (!signal.aborted) statusLine.textContent = text;
    };

    async function load() {
      try {
        const res = await ctx.call("getSettings");
        if (signal.aborted) return;
        const s = res.settings || {};
        urlInput.value = s.ankiConnectUrl || "http://127.0.0.1:8765";
        deckInput.value = s.targetDeck || "Default";
        modelInput.value = s.modelName || "auto";
        tagInput.value = s.defaultTag || "learnharness";
        syncCheckbox.checked = s.autoSync !== false;
      } catch (err) {
        setStatus(`Ошибка загрузки настроек: ${err?.message || err}`);
      }
    }

    saveBtn.addEventListener("click", async () => {
      setStatus("Сохраняю...");
      try {
        await ctx.call("saveSettings", {
          ankiConnectUrl: urlInput.value,
          targetDeck: deckInput.value,
          modelName: modelInput.value,
          defaultTag: tagInput.value,
          autoSync: syncCheckbox.checked,
        });
        setStatus("Настройки сохранены.");
      } catch (err) {
        setStatus(`Ошибка: ${err?.message || err}`);
      }
    });

    testBtn.addEventListener("click", async () => {
      setStatus("Проверяю подключение к AnkiConnect...");
      try {
        const res = await ctx.call("testConnection");
        const deckHint = res.deckFound
          ? `Колода "${res.targetDeck}" найдена`
          : `Внимание: колода "${res.targetDeck}" не найдена. Доступные в Anki: ${(res.decks || []).join(", ")}`;
        setStatus(
          `Подключено! AnkiConnect v${res.version} · Тип записи: ${res.resolvedModel} (${(res.fields || []).join(" / ")})\n${deckHint}`
        );
      } catch (err) {
        setStatus(`Нет связи: ${err?.message || err}`);
      }
    });

    syncBtn.addEventListener("click", async () => {
      setStatus("Синхронизация с AnkiWeb...");
      try {
        await ctx.call("syncNow");
        setStatus("Синхронизация с AnkiWeb завершена.");
      } catch (err) {
        setStatus(`Ошибка синхронизации: ${err?.message || err}`);
      }
    });

    load();
    return () => container.replaceChildren();
  });
}
