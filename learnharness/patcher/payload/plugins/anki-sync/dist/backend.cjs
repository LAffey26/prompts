"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_SETTINGS = {
  ankiConnectUrl: "http://127.0.0.1:8765",
  targetDeck: "Default",
  modelName: "auto",
  defaultTag: "learnharness",
  autoSync: true,
};

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function stripHtml(text) {
  return String(text || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .trim();
}

function escapeHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, "<br>");
}

function sanitizeTag(tag) {
  return String(tag || "")
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^\p{L}\p{N}_:-]/gu, "");
}

function extractMessageText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content.trim();
  if (Array.isArray(message.content)) {
    return message.content
      .filter(item => item && item.type === "text" && typeof item.text === "string")
      .map(item => item.text.trim())
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

exports.activate = ctx => {
  const settingsPath = path.join(ctx.dataDirectory, "settings.json");
  const historyPath = path.join(ctx.dataDirectory, "history.json");

  function loadSettings() {
    const saved = readJson(settingsPath, {});
    return {
      ankiConnectUrl: typeof saved.ankiConnectUrl === "string" && saved.ankiConnectUrl.trim()
        ? saved.ankiConnectUrl.trim()
        : DEFAULT_SETTINGS.ankiConnectUrl,
      targetDeck: typeof saved.targetDeck === "string" && saved.targetDeck.trim()
        ? saved.targetDeck.trim()
        : DEFAULT_SETTINGS.targetDeck,
      modelName: typeof saved.modelName === "string" && saved.modelName.trim()
        ? saved.modelName.trim()
        : DEFAULT_SETTINGS.modelName,
      defaultTag: typeof saved.defaultTag === "string"
        ? saved.defaultTag.trim()
        : DEFAULT_SETTINGS.defaultTag,
      autoSync: typeof saved.autoSync === "boolean" ? saved.autoSync : DEFAULT_SETTINGS.autoSync,
    };
  }

  function saveSettings(input) {
    const current = loadSettings();
    const next = {
      ankiConnectUrl: typeof input?.ankiConnectUrl === "string" && input.ankiConnectUrl.trim()
        ? input.ankiConnectUrl.trim()
        : current.ankiConnectUrl,
      targetDeck: typeof input?.targetDeck === "string" && input.targetDeck.trim()
        ? input.targetDeck.trim()
        : current.targetDeck,
      modelName: typeof input?.modelName === "string" && input.modelName.trim()
        ? input.modelName.trim()
        : current.modelName,
      defaultTag: typeof input?.defaultTag === "string"
        ? input.defaultTag.trim()
        : current.defaultTag,
      autoSync: typeof input?.autoSync === "boolean" ? input.autoSync : current.autoSync,
    };
    if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/.*)?$/i.test(next.ankiConnectUrl)) {
      throw new Error("AnkiConnect URL должен указывать на localhost / 127.0.0.1.");
    }
    writeJson(settingsPath, next);
    return next;
  }

  async function ankiInvoke(action, params = {}, signal) {
    const { ankiConnectUrl } = loadSettings();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    const timer = setTimeout(() => controller.abort(), 15000);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new Error("Anki request cancelled");
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (ctx.signal.aborted) {
      clearTimeout(timer);
      throw new Error("Plugin deactivated");
    }
    ctx.signal.addEventListener("abort", onAbort, { once: true });

    try {
      const response = await fetch(ankiConnectUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, version: 6, params }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`AnkiConnect HTTP ${response.status}`);
      }
      const data = await response.json();
      if (data.error) {
        throw new Error(`AnkiConnect: ${data.error}`);
      }
      return data.result;
    } catch (err) {
      if (err?.name === "AbortError") {
        throw new Error("Таймаут или отмена запроса к AnkiConnect.");
      }
      if (/ECONNREFUSED|fetch failed|Failed to fetch/i.test(String(err?.message || ""))) {
        throw new Error(
          `Не удалось подключиться к AnkiConnect (${ankiConnectUrl}). Убедитесь, что открыт Anki Desktop и установлен аддон AnkiConnect (код 2055492159).`
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      ctx.signal.removeEventListener("abort", onAbort);
    }
  }

  async function resolveTargetDeck(signal) {
    const { targetDeck } = loadSettings();
    const existingDecks = await ankiInvoke("deckNames", {}, signal);
    const actualDeck = Array.isArray(existingDecks)
      ? existingDecks.find(d => d.toLowerCase() === targetDeck.toLowerCase())
      : null;
    if (!actualDeck) {
      const available = Array.isArray(existingDecks) ? existingDecks.join(", ") : "";
      throw new Error(
        `Колода "${targetDeck}" не найдена в Anki (новые колоды автоматически не создаются). Доступные колоды: ${available || "нет"}. Укажите нужную колоду в настройках плагина Anki Sync.`
      );
    }
    return actualDeck;
  }

  async function resolveNoteType(preferredModel, signal) {
    const models = await ankiInvoke("modelNames", {}, signal);
    if (!Array.isArray(models) || !models.length) {
      throw new Error("В Anki не найдены типы записей (Note Types).");
    }
    let chosen = null;
    if (preferredModel && preferredModel !== "auto" && models.includes(preferredModel)) {
      chosen = preferredModel;
    } else {
      const candidates = ["Basic", "Простая", "Базовая"];
      chosen = candidates.find(name => models.includes(name)) || models[0];
    }
    const fields = await ankiInvoke("modelFieldNames", { modelName: chosen }, signal);
    if (!Array.isArray(fields) || fields.length < 2) {
      throw new Error(`Тип записи "${chosen}" должен иметь минимум 2 поля (лицевая и обратная сторона).`);
    }
    return { modelName: chosen, frontField: fields[0], backField: fields[1], allModels: models };
  }

  function recordHistory(entry) {
    const list = readJson(historyPath, []);
    const next = [entry, ...(Array.isArray(list) ? list : [])].slice(0, 50);
    writeJson(historyPath, next);
  }

  function buildStudySummary(chatId, topic, days) {
    const cutoff = Date.now() - Math.max(1, Number(days) || 7) * 24 * 60 * 60 * 1000;
    const topicLower = String(topic || "").trim().toLowerCase();

    const graph = ctx.learning.graph();
    const allNodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    const matchingNodes = allNodes.filter(node => {
      const created = Date.parse(node.createdAt || "") || 0;
      const text = `${node.name || ""} ${node.statement || ""} ${(node.aliases || []).join(" ")}`.toLowerCase();
      if (topicLower && !text.includes(topicLower)) return false;
      if (!topicLower && created && created < cutoff && allNodes.length > 60) return false;
      return true;
    });

    const sessions = ctx.learning.listSessions()
      .filter(s => (Date.parse(s.updatedAt || s.createdAt || "") || 0) >= cutoff || s.id === chatId)
      .slice(0, 10)
      .map(s => ({
        id: s.id,
        title: s.title,
        kind: s.kind || "teach",
        updatedAt: s.updatedAt || s.createdAt,
        isCurrent: s.id === chatId,
      }));

    let currentSessionExcerpt = [];
    if (chatId) {
      const record = ctx.learning.getSession(chatId);
      if (record && Array.isArray(record.messages)) {
        currentSessionExcerpt = record.messages
          .filter(m => m && (m.role === "user" || m.role === "assistant"))
          .map(m => ({ role: m.role, text: extractMessageText(m) }))
          .filter(m => m.text.length > 0)
          .slice(-24)
          .map(m => ({ role: m.role, text: m.text.slice(0, 700) }));
      }
    }

    return {
      totalGraphNodes: allNodes.length,
      matchedGraphNodes: matchingNodes.slice(0, 80).map(n => ({
        id: n.id,
        name: n.name,
        statement: n.statement,
        createdAt: n.createdAt,
      })),
      recentSessions: sessions,
      currentSessionExcerpt,
    };
  }

  // Register frontend RPC handlers for Settings page
  ctx.handle("getSettings", () => ({
    settings: loadSettings(),
    history: readJson(historyPath, []).slice(0, 10),
  }));

  ctx.handle("saveSettings", input => ({
    settings: saveSettings(input),
  }));

  ctx.handle("testConnection", async () => {
    const settings = loadSettings();
    const version = await ankiInvoke("version");
    const decks = await ankiInvoke("deckNames");
    const noteType = await resolveNoteType(settings.modelName);
    const deckFound = Array.isArray(decks) && decks.some(d => d.toLowerCase() === settings.targetDeck.toLowerCase());
    return {
      ok: true,
      version,
      decks,
      targetDeck: settings.targetDeck,
      deckFound,
      resolvedModel: noteType.modelName,
      fields: [noteType.frontField, noteType.backField],
      models: noteType.allModels,
    };
  });

  ctx.handle("syncNow", async () => {
    await ankiInvoke("sync");
    return { ok: true, syncedAt: new Date().toISOString() };
  });

  // Additive system instructions for teacher and practice agents
  ctx.registerInstructions({
    agents: ["teacher", "practice"],
    text: [
      "Anki Sync plugin is active. Use Anki tools ONLY when the learner asks to create, review, compare, or sync Anki flashcards.",
      "DECK RULE: All cards go into ONE single existing Anki deck configured in plugin settings (never create new decks). Organize subjects/topics using tags (e.g. `java`, `sql`, plus specific subtopic tags).",
      "When the learner asks to create or update Anki cards based on what they have studied:",
      "1. Inspect what the learner has covered using the current conversation and `anki_get_study_summary` (knowledge graph + recent sessions).",
      "2. Inspect existing cards in the configured deck using `anki_list_cards`.",
      "3. Analyze coverage up to the current topic: compare the chat and knowledge graph against existing Anki cards — identify missing concepts/gaps, avoid duplicates, AND check whether any existing related Anki cards contain factual errors, inaccuracies, or unclear wording.",
      "4. Present a clear, concise proposal to the learner first: (a) if any existing cards have mistakes or inaccuracies, list them with their exact `nid:<noteId>` and suggested fix; (b) list the exact new cards you propose to add (Front / Back / Tags) and ask for confirmation before calling `anki_add_cards` (unless the learner explicitly asked to add them immediately without preview).",
      "5. After confirmation, call `anki_add_cards` to add the cards to the configured Anki deck (and sync to AnkiWeb cloud if enabled). Report the result clearly.",
      "When the learner asks to audit/check the deck for mistakes or verify whether cards are written correctly:",
      "1. Call `anki_audit_deck` starting at `offset: 0` and keep paginating with `nextOffset` while `hasMore` is true so you inspect the ENTIRE deck.",
      "2. Check every card's Front and Back for factual errors, misleading/incomplete definitions, typos, duplicates, or ambiguous questions.",
      "3. For every problematic card, report its exact Anki Note ID (`nid:<noteId>`, e.g. `nid:1735681234567`) so the learner can find and edit it immediately in Anki Browser, explain what is wrong, and give the suggested fix. If all cards are correct, confirm how many cards were checked.",
      "Make each Anki card atomic (one clear concept per card), active-recall friendly, and in the learner's language.",
    ].join("\n"),
  });

  // Native tools for LearnHarness teacher & practice agents
  ctx.registerTools({
    agents: ["teacher", "practice"],
    create: toolCtx => [
      {
        name: "anki_status",
        label: "Anki connection status",
        description: "Check Anki Desktop / AnkiConnect connection, configured target deck, available decks, note types, and settings.",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        execute: async (_toolCallId, _input, signal) => {
          const settings = loadSettings();
          const version = await ankiInvoke("version", {}, signal);
          const decks = await ankiInvoke("deckNames", {}, signal);
          const noteType = await resolveNoteType(settings.modelName, signal);
          const deckFound = Array.isArray(decks) && decks.some(d => d.toLowerCase() === settings.targetDeck.toLowerCase());
          const details = {
            connected: true,
            ankiConnectVersion: version,
            targetDeck: settings.targetDeck,
            deckFound,
            autoSync: settings.autoSync,
            resolvedModel: noteType.modelName,
            fields: [noteType.frontField, noteType.backField],
            decks,
          };
          return {
            content: [{ type: "text", text: JSON.stringify(details, null, 2) }],
            details,
          };
        },
      },
      {
        name: "anki_get_study_summary",
        label: "LearnHarness study summary",
        description: "Read the learner's LearnHarness knowledge graph propositions, recent sessions, and current chat excerpt to see what topics have been studied.",
        parameters: {
          type: "object",
          properties: {
            topic: {
              type: "string",
              description: "Optional topic keyword to filter knowledge graph nodes.",
            },
            days: {
              type: "number",
              description: "How many recent days of sessions/nodes to prioritize (default 7).",
            },
          },
          additionalProperties: false,
        },
        execute: async (_toolCallId, input, signal) => {
          if (signal.aborted || ctx.signal.aborted) throw new Error("Tool cancelled");
          const summary = buildStudySummary(toolCtx.chatId, input?.topic, input?.days);
          return {
            content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
            details: {
              totalGraphNodes: summary.totalGraphNodes,
              matchedGraphNodes: summary.matchedGraphNodes.length,
              recentSessions: summary.recentSessions.length,
            },
          };
        },
      },
      {
        name: "anki_list_cards",
        label: "List existing Anki cards",
        description: "Read existing Anki notes from the configured single Anki deck (optionally filtered by query/tag) so you can check what cards already exist and avoid duplicates.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Optional search keyword or Anki search filter (e.g. 'tag:java', 'tag:sql', 'streams').",
            },
            limit: {
              type: "number",
              description: "Maximum number of notes to return (default 150, max 250).",
            },
          },
          additionalProperties: false,
        },
        execute: async (_toolCallId, input, signal) => {
          const deck = await resolveTargetDeck(signal);
          const parts = [`deck:"${deck.replace(/"/g, '\\"')}"`];
          if (typeof input?.query === "string" && input.query.trim()) {
            parts.push(input.query.trim());
          }
          const searchQuery = parts.join(" ");
          const limit = Math.min(250, Math.max(1, Number(input?.limit) || 150));

          const noteIds = await ankiInvoke("findNotes", { query: searchQuery }, signal);
          const sliced = Array.isArray(noteIds) ? noteIds.slice(-limit) : [];
          let notes = [];
          if (sliced.length) {
            const info = await ankiInvoke("notesInfo", { notes: sliced }, signal);
            notes = (Array.isArray(info) ? info : []).map(n => {
              const fieldEntries = Object.entries(n.fields || {});
              const front = stripHtml(fieldEntries[0]?.[1]?.value || "");
              const back = stripHtml(fieldEntries[1]?.[1]?.value || "");
              return {
                noteId: n.noteId,
                ankiSearch: `nid:${n.noteId}`,
                modelName: n.modelName,
                tags: n.tags || [],
                front,
                back,
              };
            });
          }
          const details = {
            deck,
            query: searchQuery,
            totalFound: Array.isArray(noteIds) ? noteIds.length : 0,
            returned: notes.length,
            notes,
          };
          return {
            content: [{ type: "text", text: JSON.stringify(details, null, 2) }],
            details,
          };
        },
      },
      {
        name: "anki_audit_deck",
        label: "Audit entire Anki deck",
        description: "Paginate through ALL notes in the configured Anki deck with their exact noteId (search as nid:<noteId> in Anki Browser) and cardIds so you can audit every card for factual errors, typos, or unclear wording.",
        parameters: {
          type: "object",
          properties: {
            offset: {
              type: "number",
              description: "Zero-based start index for pagination (default 0).",
            },
            limit: {
              type: "number",
              description: "Number of notes per page (default 200, max 300).",
            },
            query: {
              type: "string",
              description: "Optional filter within the deck (e.g. 'tag:java' or 'tag:sql'). Omit to audit the entire deck.",
            },
          },
          additionalProperties: false,
        },
        execute: async (_toolCallId, input, signal) => {
          const deck = await resolveTargetDeck(signal);
          const parts = [`deck:"${deck.replace(/"/g, '\\"')}"`];
          if (typeof input?.query === "string" && input.query.trim()) {
            parts.push(input.query.trim());
          }
          const searchQuery = parts.join(" ");
          const offset = Math.max(0, Math.floor(Number(input?.offset) || 0));
          const limit = Math.min(300, Math.max(1, Math.floor(Number(input?.limit) || 200)));

          const rawIds = await ankiInvoke("findNotes", { query: searchQuery }, signal);
          const sortedIds = (Array.isArray(rawIds) ? [...rawIds] : []).sort((a, b) => a - b);
          const pageIds = sortedIds.slice(offset, offset + limit);
          let notes = [];
          if (pageIds.length) {
            const info = await ankiInvoke("notesInfo", { notes: pageIds }, signal);
            notes = (Array.isArray(info) ? info : []).map(n => {
              const fieldEntries = Object.entries(n.fields || {});
              const front = stripHtml(fieldEntries[0]?.[1]?.value || "");
              const back = stripHtml(fieldEntries[1]?.[1]?.value || "");
              return {
                noteId: n.noteId,
                ankiSearch: `nid:${n.noteId}`,
                cardIds: Array.isArray(n.cards) ? n.cards : [],
                tags: n.tags || [],
                front,
                back,
              };
            });
          }
          const nextOffset = offset + pageIds.length;
          const hasMore = nextOffset < sortedIds.length;
          const details = {
            deck,
            query: searchQuery,
            totalNotes: sortedIds.length,
            offset,
            returned: notes.length,
            hasMore,
            ...(hasMore ? { nextOffset } : {}),
            notes,
          };
          return {
            content: [{ type: "text", text: JSON.stringify(details, null, 2) }],
            details,
          };
        },
      },
      {
        name: "anki_add_cards",
        label: "Add Anki cards",
        description: "Add new flashcards to the single configured existing Anki deck (never creates new decks). Skips exact duplicates and optionally syncs to AnkiWeb cloud.",
        parameters: {
          type: "object",
          properties: {
            cards: {
              type: "array",
              description: "List of flashcards to add.",
              items: {
                type: "object",
                properties: {
                  front: { type: "string", description: "Question / prompt side of the card." },
                  back: { type: "string", description: "Concise answer / explanation side of the card." },
                  tags: {
                    type: "array",
                    items: { type: "string" },
                    description: "Topic tags (e.g. ['java', 'collections'] or ['sql', 'joins']).",
                  },
                },
                required: ["front", "back"],
                additionalProperties: false,
              },
            },
            sync: {
              type: "boolean",
              description: "Whether to trigger AnkiWeb cloud sync after adding (defaults to plugin setting autoSync).",
            },
          },
          required: ["cards"],
          additionalProperties: false,
        },
        execute: async (_toolCallId, input, signal) => {
          const settings = loadSettings();
          const cards = Array.isArray(input?.cards) ? input.cards : [];
          if (!cards.length) {
            throw new Error("Список карточек пуст.");
          }
          const deck = await resolveTargetDeck(signal);
          const shouldSync = typeof input?.sync === "boolean" ? input.sync : settings.autoSync;
          const noteType = await resolveNoteType(settings.modelName, signal);

          const baseTags = settings.defaultTag ? [sanitizeTag(settings.defaultTag)].filter(Boolean) : [];
          const notesPayload = cards.map(card => {
            const extraTags = Array.isArray(card.tags) ? card.tags.map(sanitizeTag).filter(Boolean) : [];
            const tags = [...new Set([...baseTags, ...extraTags])];
            return {
              deckName: deck,
              modelName: noteType.modelName,
              fields: {
                [noteType.frontField]: escapeHtml(card.front),
                [noteType.backField]: escapeHtml(card.back),
              },
              options: {
                allowDuplicate: false,
                duplicateScope: "deck",
              },
              tags,
            };
          });

          const results = await ankiInvoke("addNotes", { notes: notesPayload }, signal);
          let added = 0;
          let skippedDuplicates = 0;
          const createdIds = [];
          for (const id of Array.isArray(results) ? results : []) {
            if (id) {
              added++;
              createdIds.push(id);
            } else {
              skippedDuplicates++;
            }
          }

          let synced = false;
          let syncError = null;
          if (shouldSync && added > 0) {
            try {
              await ankiInvoke("sync", {}, signal);
              synced = true;
            } catch (err) {
              syncError = err?.message || String(err);
            }
          }

          recordHistory({
            at: new Date().toISOString(),
            chatId: toolCtx.chatId,
            deck,
            added,
            skippedDuplicates,
            synced,
          });

          const details = {
            deck,
            modelName: noteType.modelName,
            requested: cards.length,
            added,
            skippedDuplicates,
            createdIds,
            synced,
            ...(syncError ? { syncError } : {}),
          };
          return {
            content: [{ type: "text", text: JSON.stringify(details, null, 2) }],
            details,
          };
        },
      },
    ],
  });
};
