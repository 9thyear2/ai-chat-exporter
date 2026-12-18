// ==UserScript==
// @name         ChatGPT / Claude / Copilot / Gemini / Grok / Open WebUI / Brave AI Chat Exporter by RevivalStack
// @namespace    https://github.com/revivalstack/chatgpt-exporter
// @version      3.3.72
// @description  Export your ChatGPT, Claude, Copilot, Gemini, Grok, Kimi, Brave Ask, or Open WebUI chat into Markdown or JSON. Debug saves a 7z of the page, console, storage, and capped response bodies. No scrolling.
// @author       Mic Mejia (Refactored by Google Gemini)
// @homepage     https://github.com/micmejia
// @license      MIT License
// @match        https://chat.openai.com/*
// @match        https://chatgpt.com/*
// @match        https://claude.ai/*
// @match        https://www.copilot.com/*
// @match        https://gemini.google.com/*
// @match        https://grok.com/*
// @match        https://www.kimi.ai/*
// @match        https://kimi.ai/*
// @match        https://search.brave.com/*
// @connect      www.kimi.ai
// @connect      kimi.ai
// @match        http://localhost/*
// @match        https://localhost/*
// @match        http://127.0.0.1/*
// @match        https://127.0.0.1/*
// @match        http://[::1]/*
// @match        https://[::1]/*
// @match        http://0.0.0.0/*
// @match        http://host.docker.internal/*
// @match        https://host.docker.internal/*
// @match        http://*.local/*
// @match        https://*.local/*
// @match        http://*.localhost/*
// @match        https://*.localhost/*
// @match        http://*.home/*
// @match        https://*.home/*
// @match        http://*.lan/*
// @match        https://*.lan/*
// @match        http://*.internal/*
// @match        https://*.internal/*
// @include      /^https?:\/\/(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2[0-9]|3[0-1])\.\d{1,3}\.\d{1,3})(:\d+)?\/.*$/
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      grok.com
// @connect      *
// @run-at       document-start
// @noframes
// ==/UserScript==

// Open WebUI is self-hosted. The matches above cover localhost, loopback,
// homelab names, and private LAN addresses. For any other host, add a match
// line for that site in the header.
// Update URLs are omitted so Tampermonkey does not replace this full-thread
// build with the Greasy Fork 3.1.0 release.

(function () {
  "use strict";

  const DEBUG_BODY_CAP = 262144;
  const DEBUG_HARD_CAP = 8 * 1024 * 1024;
  const DEBUG_STALL_MS = 8000;
  const DEBUG_RAM_CAP = 4 * 1024 * 1024;
  const DEBUG_FILE_CAP = 16 * 1024 * 1024;
  const DEBUG_CONSOLE_CAP = 1024 * 1024;
  const DEBUG_LINE_CAP = 4096;
  const DEBUG_RECORD_CAP = 3000;

  function exporterRedactToken(token) {
    const text = String(token);
    return "[redacted length=" + text.length + " suffix=" + text.slice(-4) + "]";
  }

  function exporterKeyIsSecret(key) {
    return /token|secret|password|cookie|authorization|session|credential/i.test(String(key))
      || /(^|_)auth($|_)/i.test(String(key));
  }

  function exporterRedactSecretsInText(text) {
    return String(text)
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, (match) => {
        const token = match.replace(/^Bearer\s+/i, "");
        return "Bearer " + exporterRedactToken(token);
      })
      .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, (match) => {
        return exporterRedactToken(match);
      });
  }

  function exporterRedactJsonValue(value, key, depth) {
    const level = depth || 0;
    if (level > 20) return "[max-depth]";
    if (typeof value === "string") {
      if (key && exporterKeyIsSecret(key)) return exporterRedactToken(value);
      return exporterRedactSecretsInText(value);
    }
    if (Array.isArray(value)) {
      return value.map((item) => exporterRedactJsonValue(item, key, level + 1));
    }
    if (value && typeof value === "object") {
      const redacted = {};
      const names = Object.keys(value);
      for (let index = 0; index < names.length; index++) {
        const childKey = names[index];
        redacted[childKey] = exporterRedactJsonValue(value[childKey], childKey, level + 1);
      }
      return redacted;
    }
    return value;
  }

  function exporterRedactBodyText(text, contentType) {
    const type = String(contentType || "");
    if (type.indexOf("json") !== -1) {
      try {
        return JSON.stringify(exporterRedactJsonValue(JSON.parse(text), ""));
      } catch (error) {
        return exporterRedactSecretsInText(text);
      }
    }
    return exporterRedactSecretsInText(text);
  }

  function exporterRedactUrl(url) {
    const raw = String(url || "");
    try {
      const parsed = new URL(raw, "https://placeholder.local");
      parsed.searchParams.forEach((value, key) => {
        if (exporterKeyIsSecret(key)) parsed.searchParams.set(key, exporterRedactToken(value));
      });
      const redacted = exporterRedactSecretsInText(parsed.toString());
      if (raw.indexOf("://") === -1 && redacted.indexOf("https://placeholder.local") === 0) {
        return redacted.slice("https://placeholder.local".length) || "/";
      }
      return redacted;
    } catch (error) {
      return exporterRedactSecretsInText(raw);
    }
  }

  function exporterRedactStoredValue(key, value) {
    if (value == null) return value;
    const text = String(value);
    if (exporterKeyIsSecret(key)) return exporterRedactToken(text);
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") {
        return JSON.stringify(exporterRedactJsonValue(parsed, key));
      }
    } catch (error) {
      // Not JSON. Fall through to the text pass.
    }
    return exporterRedactSecretsInText(text);
  }

  function exporterClassifyBody(response) {
    if (!response || !response.body || response.bodyUsed) {
      return { action: "leave", reason: "no-body" };
    }
    if (response.status === 204 || response.status === 205 || response.status === 304) {
      return { action: "leave", reason: "empty-status" };
    }
    const type = (response.headers.get("content-type") || "").toLowerCase();
    if (type.indexOf("text/event-stream") !== -1) {
      return { action: "leave", reason: "stream" };
    }
    const lengthHeader = response.headers.get("content-length");
    if (lengthHeader == null || lengthHeader === "") {
      return { action: "leave", reason: "unknown-length" };
    }
    const length = Number(lengthHeader);
    if (!Number.isFinite(length)) {
      return { action: "leave", reason: "unknown-length" };
    }
    if (length > DEBUG_BODY_CAP) {
      return { action: "leave", reason: "over-cap" };
    }
    const textual = type.indexOf("json") !== -1
      || type.indexOf("text/") !== -1
      || type.indexOf("+json") !== -1;
    if (!textual) {
      return { action: "leave", reason: "not-text" };
    }
    return { action: "read", length: length };
  }

  function exporterConcatBytes(chunks) {
    let total = 0;
    for (let index = 0; index < chunks.length; index++) total += chunks[index].byteLength;
    const out = new Uint8Array(total);
    let offset = 0;
    for (let index = 0; index < chunks.length; index++) {
      out.set(chunks[index], offset);
      offset += chunks[index].byteLength;
    }
    return out;
  }

  async function exporterReadOwnedBody(response) {
    const reader = response.body.getReader();
    const chunks = [];
    const saved = [];
    let total = 0;
    let savedBytes = 0;
    let complete = false;
    let reason = "";
    let stallTimer = null;
    const nextRead = () => new Promise((resolve, reject) => {
      stallTimer = setTimeout(() => resolve({ stalled: true }), DEBUG_STALL_MS);
      reader.read().then(
        (result) => {
          clearTimeout(stallTimer);
          resolve(result);
        },
        (error) => {
          clearTimeout(stallTimer);
          reject(error);
        }
      );
    });
    try {
      while (true) {
        const step = await nextRead();
        if (step.stalled) {
          reason = "stalled";
          try { await reader.cancel(); } catch (cancelError) { /* owned reader */ }
          break;
        }
        if (step.done) {
          complete = true;
          break;
        }
        const value = step.value;
        total += value.byteLength;
        if (total > DEBUG_HARD_CAP) {
          reason = "hard-cap";
          chunks.push(value);
          try { await reader.cancel(); } catch (cancelError) { /* owned reader */ }
          break;
        }
        chunks.push(value);
        if (savedBytes < DEBUG_BODY_CAP) {
          const room = DEBUG_BODY_CAP - savedBytes;
          if (value.byteLength <= room) {
            saved.push(value);
            savedBytes += value.byteLength;
          } else {
            saved.push(value.slice(0, room));
            savedBytes += room;
          }
        }
      }
    } catch (error) {
      reason = "read-error: " + error;
    } finally {
      try { reader.releaseLock(); } catch (releaseError) { /* already released */ }
    }
    return {
      pageBytes: exporterConcatBytes(chunks),
      savedBytes: exporterConcatBytes(saved),
      complete: complete,
      reason: reason,
    };
  }

  function exporterResponseInit(response) {
    const headers = new Headers();
    try {
      response.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower === "content-length" || lower === "content-encoding" || lower === "transfer-encoding") return;
        try { headers.append(key, value); } catch (headerError) { /* forbidden header */ }
      });
    } catch (error) {
      // Header walk failed. Status alone is still enough.
    }
    return { status: response.status, statusText: response.statusText, headers: headers };
  }

  function exporterReplacementResponse(response, pageBytes) {
    const init = exporterResponseInit(response);
    try {
      return new Response(pageBytes, init);
    } catch (error) {
      return new Response(pageBytes, { status: response.status, statusText: response.statusText });
    }
  }

  function exporterRememberBody(state, entry, text, contentType) {
    if (!text) {
      entry.body = "empty";
      return;
    }
    if (state.ramBytes + text.length > DEBUG_RAM_CAP) {
      entry.body = "dropped";
      entry.reason = "ram-cap";
      return;
    }
    const record = {
      id: "body-" + state.nextBodyId,
      text: text,
      contentType: contentType || "",
      where: "ram",
      bytes: text.length,
      reason: entry.reason || "",
    };
    state.nextBodyId += 1;
    state.bodies.push(record);
    state.ramBytes += text.length;
    entry.body = "ram";
    entry.bodyId = record.id;
    entry.bodyBytes = text.length;
    if (!state.worker || state.fileBytes > DEBUG_FILE_CAP) return;
    const name = record.id + ".txt";
    exporterWorkerCall(state, {
      type: "write",
      session: state.session,
      name: name,
      text: text,
    }).then((result) => {
      if (!result || !result.ok) {
        record.reason = (result && result.reason) || "file-failed";
        return;
      }
      if (record.where === "ram") {
        state.ramBytes -= record.bytes;
        state.fileBytes += record.bytes;
        record.where = "file";
        record.text = "";
      }
      entry.body = "file";
    });
  }

  function exporterWorkerCall(state, message) {
    return new Promise((resolve) => {
      if (!state.worker) {
        resolve({ ok: false, reason: "worker-unavailable" });
        return;
      }
      const id = state.nextCallId;
      state.nextCallId += 1;
      message.id = id;
      state.pending.set(id, resolve);
      try {
        state.worker.postMessage(message);
      } catch (error) {
        state.pending.delete(id);
        resolve({ ok: false, reason: String(error) });
      }
    });
  }

  async function exporterMaybeCapture(state, response, entry) {
    const decision = exporterClassifyBody(response);
    if (decision.action !== "read") {
      entry.body = "left";
      entry.reason = decision.reason;
      return response;
    }
    const read = await exporterReadOwnedBody(response);
    const contentType = response.headers.get("content-type") || "";
    let savedText = "";
    try {
      savedText = new TextDecoder("utf-8", { fatal: false }).decode(read.savedBytes);
    } catch (error) {
      savedText = "";
      read.reason = read.reason || ("decode-error: " + error);
    }
    if (!read.complete) entry.reason = read.reason || "partial";
    entry.body = read.complete ? "captured" : "partial";
    exporterRememberBody(state, entry, savedText, contentType);
    if (!read.complete && entry.body !== "dropped") entry.body = "partial";
    return exporterReplacementResponse(response, read.pageBytes);
  }

  function exporterConsolePreview(value) {
    try {
      if (typeof value === "string") {
        return value.length > DEBUG_LINE_CAP ? value.slice(0, DEBUG_LINE_CAP) : value;
      }
      if (typeof value === "number" || typeof value === "boolean" || value == null) {
        return String(value);
      }
      const preview = { type: typeof value };
      if (value && typeof value.message === "string") {
        preview.message = value.message.length > DEBUG_LINE_CAP
          ? value.message.slice(0, DEBUG_LINE_CAP)
          : value.message;
      }
      if (value && typeof value.stack === "string") {
        preview.stack = value.stack.length > DEBUG_LINE_CAP
          ? value.stack.slice(0, DEBUG_LINE_CAP)
          : value.stack;
      }
      return preview;
    } catch (error) {
      return { type: "unreadable" };
    }
  }

  function exporterPushConsole(state, level, args) {
    if (state.consoleBytes >= DEBUG_CONSOLE_CAP) {
      state.truncatedConsole = true;
      return;
    }
    const previews = [];
    const list = args || [];
    for (let index = 0; index < list.length && index < 8; index++) {
      previews.push(exporterConsolePreview(list[index]));
    }
    let stack = "";
    try {
      stack = String(new Error().stack || "").slice(0, DEBUG_LINE_CAP);
    } catch (error) {
      stack = "";
    }
    const entry = { level: level, time: Date.now(), args: previews, stack: stack };
    let size = 0;
    try {
      size = JSON.stringify(entry).length;
    } catch (error) {
      size = DEBUG_LINE_CAP;
    }
    if (state.consoleBytes + size > DEBUG_CONSOLE_CAP) {
      state.truncatedConsole = true;
      return;
    }
    state.consoleEntries.push(entry);
    state.consoleBytes += size;
  }

  function exporterRememberRequest(state, entry) {
    state.seenRecords += 1;
    entry.call = state.seenRecords;
    if (state.records.length < DEBUG_RECORD_CAP) {
      state.records.push(entry);
      return;
    }
    if (state.tail.length < DEBUG_RECORD_CAP) {
      state.tail.push(entry);
      return;
    }
    state.tail.shift();
    state.tail.push(entry);
    state.truncatedRecords += 1;
  }

  function exporterDebugWorkerSource() {
    const sessionBytes = { total: 0 };
    const fileCap = 16 * 1024 * 1024;
    self.onmessage = (event) => {
      const message = event.data || {};
      const finish = (result) => self.postMessage(result);
      if (message.type === "write") {
        writeBody(message).then(finish, (error) => finish({ id: message.id, ok: false, reason: String(error) }));
      } else if (message.type === "read") {
        readBody(message).then(finish, (error) => finish({ id: message.id, ok: false, reason: String(error) }));
      } else if (message.type === "delete") {
        deleteSession(message).then(finish, (error) => finish({ id: message.id, ok: false, reason: String(error) }));
      }
    };

    async function writeBody(message) {
      if (sessionBytes.total > fileCap) return { id: message.id, ok: false, reason: "file-cap" };
      if (navigator.storage && navigator.storage.estimate) {
        const estimate = await navigator.storage.estimate();
        if (estimate && estimate.quota && estimate.usage > estimate.quota * 0.9) {
          return { id: message.id, ok: false, reason: "quota" };
        }
      }
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle(message.session, { create: true });
      const handle = await directory.getFileHandle(message.name, { create: true });
      const writable = await handle.createWritable();
      await writable.write(message.text);
      await writable.close();
      sessionBytes.total += String(message.text || "").length;
      return { id: message.id, ok: true, where: "file" };
    }

    async function readBody(message) {
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle(message.session);
      const handle = await directory.getFileHandle(message.name);
      const file = await handle.getFile();
      return { id: message.id, ok: true, text: await file.text() };
    }

    async function deleteSession(message) {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(message.session, { recursive: true });
      return { id: message.id, ok: true };
    }
  }

  function exporterCopyNetworkLog(entries, raw) {
    if (raw) return entries;
    return entries.map((entry) => {
      if (!entry || entry.kind === "gap" || !entry.url) return entry;
      return Object.assign({}, entry, { url: exporterRedactUrl(entry.url) });
    });
  }

  function exporterCopyBodies(bodies, raw) {
    if (raw) return bodies;
    return bodies.map((record) => {
      if (!record || typeof record.text !== "string" || !record.text) return record;
      return Object.assign({}, record, {
        text: exporterRedactBodyText(record.text, record.contentType || "application/json"),
      });
    });
  }

  function exporterCopyConsole(entries, raw) {
    if (raw) return entries;
    return entries.map((entry) => {
      if (!entry) return entry;
      const next = Object.assign({}, entry);
      if (typeof next.stack === "string") next.stack = exporterRedactSecretsInText(next.stack);
      next.args = (entry.args || []).map((arg) => {
        if (typeof arg === "string") return exporterRedactSecretsInText(arg);
        if (!arg || typeof arg !== "object") return arg;
        const copy = Object.assign({}, arg);
        if (typeof copy.message === "string") copy.message = exporterRedactSecretsInText(copy.message);
        if (typeof copy.stack === "string") copy.stack = exporterRedactSecretsInText(copy.stack);
        return copy;
      });
      return next;
    });
  }

  function exporterInstallPageDebug() {
    if (window.__exporterNet) return;
    const state = {
      records: [],
      bodies: [],
      ramBytes: 0,
      fileBytes: 0,
      consoleEntries: [],
      consoleBytes: 0,
      truncatedRecords: 0,
      truncatedConsole: false,
      tail: [],
      seenRecords: 0,
      worker: null,
      session: "exporter-debug-" + Date.now() + "-" + Math.random().toString(36).slice(2),
      nextBodyId: 1,
      nextCallId: 1,
      pending: new Map(),
      insideConsole: false,
    };
    window.__exporterNet = state.records;
    window.__exporterNetTail = state.tail;
    window.__exporterConsole = state.consoleEntries;
    window.__exporterDebugState = state;

    try {
      const source = "(" + exporterDebugWorkerSource.toString() + ")();";
      const blob = new Blob([source], { type: "text/javascript" });
      state.worker = new Worker(URL.createObjectURL(blob));
      state.worker.onmessage = (event) => {
        const result = event.data || {};
        const resolve = state.pending.get(result.id);
        if (!resolve) return;
        state.pending.delete(result.id);
        resolve(result);
      };
      state.worker.onerror = () => {
        state.worker = null;
      };
    } catch (error) {
      state.worker = null;
    }

    window.addEventListener("pagehide", () => {
      if (!state.worker) return;
      try {
        state.worker.postMessage({ type: "delete", session: state.session, id: -1 });
      } catch (error) {
        // The tab is going away. A leaked directory is bounded by the file cap.
      }
    });

    const levels = ["log", "info", "warn", "error", "debug"];
    for (let index = 0; index < levels.length; index++) {
      const level = levels[index];
      const original = console[level];
      if (typeof original !== "function") continue;
      console[level] = function () {
        if (!state.insideConsole) {
          state.insideConsole = true;
          try {
            exporterPushConsole(state, level, arguments);
          } catch (error) {
            // A console hook must never break the page log.
          }
          state.insideConsole = false;
        }
        return original.apply(console, arguments);
      };
    }
    window.addEventListener("error", (event) => {
      exporterPushConsole(state, "onerror", [event.message, event.error || ""]);
    });
    window.addEventListener("unhandledrejection", (event) => {
      exporterPushConsole(state, "unhandledrejection", [event.reason]);
    });

    window.__exporterCollectBodies = async function () {
      const collected = [];
      for (let index = 0; index < state.bodies.length; index++) {
        const record = state.bodies[index];
        if (record.where === "file") {
          const result = await exporterWorkerCall(state, {
            type: "read",
            session: state.session,
            name: record.id + ".txt",
          });
          collected.push({
            id: record.id,
            where: result && result.ok ? "file" : "missing",
            reason: result && result.ok ? record.reason : ((result && result.reason) || "missing"),
            bytes: record.bytes,
            text: result && result.ok ? result.text : "",
            contentType: record.contentType || "",
          });
        } else {
          collected.push({
            id: record.id,
            where: record.where,
            reason: record.reason || "",
            bytes: record.bytes,
            text: record.text || "",
            contentType: record.contentType || "",
          });
        }
      }
      return {
        bodies: collected,
        truncatedRecords: state.truncatedRecords,
        truncatedConsole: state.truncatedConsole,
        worker: state.worker ? "up" : "unavailable",
      };
    };

    const originalFetch = window.fetch;
    if (typeof originalFetch !== "function") return;
    window.fetch = function (input, init) {
      const started = Date.now();
      const rawUrl = typeof input === "string" ? input : (input && input.url) || "";
      const method = (init && init.method) || (input && input.method) || "GET";
      if (String(rawUrl).indexOf("blob:") === 0) {
        return originalFetch.apply(this, arguments);
      }
      const entry = {
        kind: "fetch",
        url: String(rawUrl),
        method: String(method),
        started: started,
      };
      exporterRememberRequest(state, entry);
      let pending;
      try {
        pending = originalFetch.apply(this, arguments);
      } catch (error) {
        entry.body = "tap-failed";
        entry.reason = String(error);
        entry.ms = Date.now() - started;
        throw error;
      }
      return pending.then((response) => {
        entry.status = response.status;
        entry.ok = response.ok;
        entry.ms = Date.now() - started;
        entry.contentType = response.headers.get("content-type") || "";
        return exporterMaybeCapture(state, response, entry).catch((error) => {
          entry.body = "tap-failed";
          entry.reason = String(error);
          if (!response.bodyUsed) return response;
          return new Response("", { status: response.status, statusText: response.statusText });
        });
      }, (error) => {
        entry.error = String(error);
        entry.ms = Date.now() - started;
        throw error;
      });
    };
  }

  const installPageNetworkLog = () => {
    if (window.__exporterNetInstalled) return;
    window.__exporterNetInstalled = true;
    const hook = document.createElement("script");
    const builders = [
      exporterRedactToken,
      exporterKeyIsSecret,
      exporterRedactSecretsInText,
      exporterRedactJsonValue,
      exporterRedactBodyText,
      exporterRedactUrl,
      exporterRedactStoredValue,
      exporterClassifyBody,
      exporterConcatBytes,
      exporterReadOwnedBody,
      exporterResponseInit,
      exporterReplacementResponse,
      exporterRememberBody,
      exporterWorkerCall,
      exporterMaybeCapture,
      exporterConsolePreview,
      exporterPushConsole,
      exporterRememberRequest,
      exporterDebugWorkerSource,
      exporterInstallPageDebug,
    ];
    const source = builders.map((builder) => builder.toString()).join("\n");
    hook.textContent = "var DEBUG_BODY_CAP=" + DEBUG_BODY_CAP
      + ",DEBUG_HARD_CAP=" + DEBUG_HARD_CAP
      + ",DEBUG_STALL_MS=" + DEBUG_STALL_MS
      + ",DEBUG_RAM_CAP=" + DEBUG_RAM_CAP
      + ",DEBUG_FILE_CAP=" + DEBUG_FILE_CAP
      + ",DEBUG_CONSOLE_CAP=" + DEBUG_CONSOLE_CAP
      + ",DEBUG_LINE_CAP=" + DEBUG_LINE_CAP
      + ",DEBUG_RECORD_CAP=" + DEBUG_RECORD_CAP
      + ";\n"
      + source
      + "\nexporterInstallPageDebug();";
    const parent = document.documentElement || document.head || document.body;
    if (!parent) return;
    parent.appendChild(hook);
    hook.remove();
  };
  installPageNetworkLog();
  document.addEventListener("DOMContentLoaded", installPageNetworkLog, { once: true });

  // --- Global Constants ---
  const EXPORTER_VERSION = "3.3.72";
  const EXPORT_CONTAINER_ID = "export-controls-container";
  const OUTLINE_CONTAINER_ID = "export-outline-container"; // ID for the outline div
  const DOM_READY_TIMEOUT = 1000;
  const EXPORT_BUTTON_TITLE_PREFIX = `AI Chat Exporter v${EXPORTER_VERSION}`;
  const ALERT_CONTAINER_ID = "exporter-alert-container";
  const HIDE_ALERT_FLAG = "exporter_hide_scroll_alert"; // Local Storage flag
  const ALERT_AUTO_CLOSE_DURATION = 30000; // 30 seconds
  const OUTLINE_COLLAPSED_STATE_KEY = "outline_is_collapsed"; // Local Storage key for collapsed state
  const AUTOSCROLL_INITIAL_DELAY = 2000; // Initial delay before starting auto-scroll (X seconds)
  const OUTLINE_TITLE_ID = "ai-chat-exporter-outline-title";
  const OUTPUT_FILE_FORMAT_DEFAULT = "{platform}_{title}_{timestampLocal}";
  const GM_OUTPUT_FILE_FORMAT = "aiChatExporter_fileFormat";
  const UPLOAD_INDEX_KEY = "exporter-upload-index";
  const uploadStore = new Map();
  let uploadStoreBytes = 0;

  function uploadKey(name, size, lastModified) {
    let hash = 2166136261;
    const text = String(name) + "\n" + String(size) + "\n" + String(lastModified);
    for (let index = 0; index < text.length; index++) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16) + "-" + String(size);
  }

  function readUploadIndex() {
    try {
      const parsed = JSON.parse(localStorage.getItem(UPLOAD_INDEX_KEY) || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      return [];
    }
  }

  function writeUploadIndex(index) {
    try {
      localStorage.setItem(UPLOAD_INDEX_KEY, JSON.stringify(index));
    } catch (error) {
      // The bytes can still live for this page if storage is full.
    }
  }

  function rememberUploadIndex(record) {
    const index = readUploadIndex().filter((item) => item && item.key !== record.key);
    index.push({
      key: record.key,
      name: record.name,
      size: record.size,
      lastModified: record.lastModified,
      mediaType: record.mediaType,
      tooLarge: record.reason === "too-large",
    });
    writeUploadIndex(index.slice(-200));
  }

  async function writeUploadFile(record) {
    if (!record.bytes || !navigator.storage || !navigator.storage.getDirectory) return;
    try {
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle("exporter-uploads", { create: true });
      const handle = await directory.getFileHandle(record.key, { create: true });
      const writable = await handle.createWritable();
      await writable.write(record.bytes);
      await writable.close();
      rememberUploadIndex(record);
    } catch (error) {
      record.reason = record.reason || "file-store-failed";
    }
  }

  let uploadSkipCurrent = false;
  let uploadReadLabel = "";
  let uploadReadListener = null;

  function formatByteCount(size) {
    const bytes = size || 0;
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    if (bytes >= 1024) return Math.round(bytes / 1024) + " KB";
    return bytes + " B";
  }

  function excludeCurrentUpload() {
    uploadSkipCurrent = true;
  }

  function noteUploadRead(event) {
    const prefix = uploadReadLabel ? uploadReadLabel + " · " : "";
    const total = event.total || event.loaded || 0;
    UIManager.setExportStatus(
      prefix + event.name + " · " + formatByteCount(event.loaded) + " / " + formatByteCount(total),
      total ? event.loaded / total : 0
    );
    const button = document.getElementById("export-status-exclude");
    if (button) button.hidden = false;
  }

  function finishUploadReadUi() {
    const button = document.getElementById("export-status-exclude");
    if (button) button.hidden = true;
  }

  async function readFileChunks(file, onProgress) {
    uploadSkipCurrent = false;
    const total = file.size || 0;
    const report = (loaded) => {
      if (onProgress) onProgress(loaded, total || loaded);
    };
    report(0);
    if (uploadSkipCurrent) return null;
    const fromBuffer = async () => {
      if (typeof file.arrayBuffer === "function") return file.arrayBuffer();
      if (typeof FileReader === "undefined") return null;
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error || new Error("read-failed"));
        reader.readAsArrayBuffer(file);
      });
    };
    let buffer = null;
    try {
      buffer = await fromBuffer();
    } catch (error) {
      buffer = null;
    }
    if (!buffer && typeof file.stream === "function") {
      const reader = file.stream().getReader();
      const chunks = [];
      let loaded = 0;
      while (true) {
        if (uploadSkipCurrent) {
          try { await reader.cancel(); } catch (error) { /* The caller treats this as excluded. */ }
          return null;
        }
        const next = await reader.read();
        if (next.done) break;
        chunks.push(next.value);
        loaded += next.value.byteLength;
        report(loaded);
      }
      const bytes = new Uint8Array(loaded);
      let offset = 0;
      for (let index = 0; index < chunks.length; index++) {
        bytes.set(chunks[index], offset);
        offset += chunks[index].byteLength;
      }
      return bytes;
    }
    if (uploadSkipCurrent) return null;
    if (!buffer) throw new Error("read-failed");
    const bytes = new Uint8Array(buffer);
    report(bytes.byteLength);
    return bytes;
  }

  function rememberUploadFile(file) {
    if (!file || typeof file.name !== "string" || !file.name) return null;
    const key = uploadKey(file.name, file.size, file.lastModified || 0);
    if (uploadStore.has(key)) {
      const existing = uploadStore.get(key);
      if (!existing.bytes && !existing.file) {
        existing.file = file;
        existing.reason = "";
        existing.ready = null;
      }
      return existing;
    }
    const record = {
      key: key,
      name: file.name,
      size: file.size || 0,
      lastModified: file.lastModified || 0,
      mediaType: file.type || "",
      bytes: null,
      reason: "",
      ready: null,
      file: file,
    };
    uploadStore.set(key, record);
    return record;
  }

  function rememberUploadList(fileList) {
    if (!fileList || !fileList.length) return;
    for (let index = 0; index < fileList.length; index++) {
      rememberUploadFile(fileList[index]);
    }
  }

  document.addEventListener("change", (event) => {
    const target = event.target;
    if (!target || !target.files) return;
    if (target.hasAttribute("webkitdirectory") || target.hasAttribute("directory")) return;
    rememberUploadList(target.files);
  }, true);
  document.addEventListener("drop", (event) => {
    const transfer = event.dataTransfer;
    if (!transfer || !transfer.files) return;
    rememberUploadList(transfer.files);
  }, true);
  document.addEventListener("paste", (event) => {
    const clipboard = event.clipboardData;
    if (!clipboard || !clipboard.files) return;
    rememberUploadList(clipboard.files);
  }, true);

  async function readStoredUpload(entry) {
    const key = entry.key;
    if (uploadStore.has(key) && uploadStore.get(key).bytes) return uploadStore.get(key);
    if (entry.tooLarge) {
      return {
        key: key,
        name: entry.name,
        size: entry.size || 0,
        lastModified: entry.lastModified || 0,
        mediaType: entry.mediaType || "",
        bytes: null,
        reason: "too-large",
      };
    }
    if (!navigator.storage || !navigator.storage.getDirectory) return null;
    try {
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle("exporter-uploads");
      const handle = await directory.getFileHandle(key);
      const file = await handle.getFile();
      const bytes = new Uint8Array(await file.arrayBuffer());
      const record = {
        key: key,
        name: entry.name || file.name,
        size: entry.size || bytes.byteLength,
        lastModified: entry.lastModified || 0,
        mediaType: entry.mediaType || file.type || "",
        bytes: bytes,
        reason: "",
      };
      uploadStore.set(key, record);
      return record;
    } catch (error) {
      return null;
    }
  }

  function waitUploadReady(record) {
    if (!record || !record.ready || record.bytes || record.reason === "too-large" || record.reason === "read-failed" || record.reason === "read-timeout") {
      return Promise.resolve(record);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(record);
      };
      const timer = setTimeout(() => {
        if (!record.bytes && !record.reason) record.reason = "read-timeout";
        finish();
      }, 20000);
      record.ready.then(finish, finish);
    });
  }

  async function readHeldRecord(record) {
    if (!record || record.bytes || record.reason === "excluded" || record.reason === "read-failed") return record;
    if (record.reading) return record.reading;
    const file = record.file;
    if (!file) {
      if (record.ready) return waitUploadReady(record);
      return record;
    }
    record.reading = (async () => {
      let timer = null;
      try {
        const bytes = await Promise.race([
          readFileChunks(file, (loaded, total) => {
            const event = { name: record.name, loaded: loaded, total: total };
            noteUploadRead(event);
            if (uploadReadListener) uploadReadListener(event);
          }),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(null), 120000);
          }),
        ]);
        if (timer) clearTimeout(timer);
        record.file = null;
        if (uploadSkipCurrent) {
          record.reason = "excluded";
          record.bytes = null;
          return record;
        }
        if (!bytes) {
          record.reason = "read-timeout";
          record.bytes = null;
          return record;
        }
        record.bytes = bytes;
        uploadStoreBytes += bytes.byteLength;
        await writeUploadFile(record);
        return record;
      } catch (error) {
        if (timer) clearTimeout(timer);
        record.reason = "read-failed";
        record.bytes = null;
        record.file = null;
        return record;
      } finally {
        finishUploadReadUi();
      }
    })();
    return record.reading;
  }

  async function heldUploadRecords(onProgress) {
    const pending = [];
    uploadStore.forEach((record) => {
      if (record.bytes || record.reason === "excluded" || record.reason === "read-failed" || record.reason === "too-large") return;
      if (record.file || record.ready) pending.push(record);
    });
    for (let index = 0; index < pending.length; index++) {
      uploadReadLabel = "File " + (index + 1) + "/" + pending.length;
      if (onProgress) onProgress(index + 1, pending.length, pending[index].name || "file");
      await readHeldRecord(pending[index]);
    }
    uploadReadLabel = "";
    finishUploadReadUi();
    const records = [];
    const seen = new Set();
    uploadStore.forEach((record) => {
      seen.add(record.key);
      records.push(record);
    });
    const indexEntries = readUploadIndex();
    for (let index = 0; index < indexEntries.length; index++) {
      const entry = indexEntries[index];
      if (!entry || seen.has(entry.key)) continue;
      if (onProgress) onProgress(index + 1, indexEntries.length, entry.name || "saved file");
      const stored = await readStoredUpload(entry);
      if (stored) records.push(stored);
    }
    return records;
  }

  function fileBaseName(name) {
    const text = String(name || "").replace(/\\/g, "/");
    const slash = text.lastIndexOf("/");
    return (slash >= 0 ? text.slice(slash + 1) : text).trim();
  }

  function wantKey(wanted) {
    return fileBaseName(wanted && wanted.name) + "\n" + (Number(wanted && wanted.size) || 0);
  }

  const uploadExcludedWantKeys = new Set();
  const uploadExcludedNames = new Set();
  const uploadChosenKeys = new Map();

  function copiesNamed(records, name) {
    const base = fileBaseName(name);
    const copies = [];
    for (let index = 0; index < records.length; index++) {
      const record = records[index];
      if (record && fileBaseName(record.name) === base) copies.push(record);
    }
    return copies;
  }

  function copyUsable(record) {
    if (!record) return false;
    if (record.reason === "too-large" || record.reason === "read-failed" || record.reason === "read-timeout" || record.reason === "excluded") {
      return false;
    }
    return !!(record.bytes || record.file || record.key);
  }

  function uploadNameExcluded(wanted) {
    const base = fileBaseName(wanted && wanted.name);
    return uploadExcludedNames.has(base) || uploadExcludedWantKeys.has(wantKey(wanted));
  }

  function preferredCopy(wanted, records) {
    if (!wanted || uploadNameExcluded(wanted)) return null;
    const copies = copiesNamed(records, wanted.name).filter(copyUsable);
    const chosen = uploadChosenKeys.get(fileBaseName(wanted.name));
    if (chosen) {
      for (let index = 0; index < copies.length; index++) {
        if (copies[index].key === chosen) return copies[index];
      }
    }
    copies.sort((left, right) => (right.lastModified || 0) - (left.lastModified || 0));
    return copies[0] || null;
  }

  function copyChoiceLabel(record) {
    const size = record.size || (record.bytes && record.bytes.byteLength) || 0;
    const when = record.lastModified
      ? new Date(record.lastModified).toISOString().slice(0, 16).replace("T", " ")
      : "saved";
    return formatByteCount(size) + " · " + when;
  }

  function uploadCatalog() {
    const byKey = new Map();
    uploadStore.forEach((record) => {
      if (record && record.key) byKey.set(record.key, record);
    });
    const indexEntries = readUploadIndex();
    for (let index = 0; index < indexEntries.length; index++) {
      const entry = indexEntries[index];
      if (!entry || !entry.key || byKey.has(entry.key)) continue;
      byKey.set(entry.key, {
        key: entry.key,
        name: entry.name,
        size: entry.size || 0,
        lastModified: entry.lastModified || 0,
        mediaType: entry.mediaType || "",
        bytes: null,
        reason: entry.tooLarge ? "too-large" : "",
      });
    }
    return Array.from(byKey.values());
  }

  function uploadHoldStatus(held, wanted) {
    if (uploadNameExcluded(wanted)) return "excluded";
    const copies = copiesNamed(held, wanted && wanted.name);
    if (copies.some(copyUsable)) return "found";
    for (let index = 0; index < copies.length; index++) {
      const reason = copies[index].reason;
      if (reason === "too-large" || reason === "read-failed" || reason === "read-timeout") return reason;
    }
    return "missing";
  }

  function chatUploadWants(chatData) {
    const wants = [];
    const seen = new Set();
    const messages = (chatData && chatData.messages) || [];
    for (let index = 0; index < messages.length; index++) {
      const uploads = messages[index] && messages[index].uploads;
      if (!Array.isArray(uploads)) continue;
      for (let itemIndex = 0; itemIndex < uploads.length; itemIndex++) {
        const item = uploads[itemIndex];
        if (!item || !item.name) continue;
        const key = fileBaseName(item.name) + "\n" + (Number(item.size) || 0);
        if (seen.has(key)) continue;
        seen.add(key);
        wants.push({
          name: item.name,
          size: Number(item.size) || 0,
          mediaType: item.mediaType || "",
        });
      }
    }
    return wants;
  }

  function promptForMissingUploads(wants) {
    return new Promise((resolve) => {
      const scanned = [];
      const scanLog = [];
      let paintGeneration = 0;
      const savedExcluded = new Set(uploadExcludedNames);
      const savedChosen = new Map(uploadChosenKeys);
      const overlay = document.createElement("div");
      overlay.id = "export-missing-files";
      overlay.style.cssText = [
        "position:fixed",
        "inset:0",
        "z-index:2147483647",
        "background:rgba(0,0,0,0.45)",
        "display:flex",
        "align-items:center",
        "justify-content:center",
        "font:14px sans-serif",
      ].join(";");

      const panel = document.createElement("div");
      panel.style.cssText = [
        "width:min(520px, calc(100vw - 32px))",
        "max-height:min(70vh, 560px)",
        "overflow:auto",
        "background:#fff",
        "color:#222",
        "border-radius:10px",
        "padding:16px",
        "box-shadow:0 8px 28px rgba(0,0,0,0.28)",
      ].join(";");

      const title = document.createElement("div");
      title.textContent = "Files";
      title.style.cssText = "font-weight:700;font-size:16px;margin-bottom:8px;";

      const explanation = document.createElement("p");
      explanation.textContent = "These are the files named in the chat. A newer file with the same name replaces an older one, even when the size is different. Pick another copy, upload a replacement, or uncheck a file to leave it out. A scan reads that folder only, not folders inside it.";
      explanation.style.cssText = "margin:0 0 12px;line-height:1.4;";

      const list = document.createElement("div");
      list.style.cssText = "display:flex;flex-direction:column;gap:6px;margin-bottom:12px;";

      const note = document.createElement("div");
      note.style.cssText = "min-height:1.2em;color:#8a5a00;margin-bottom:8px;";

      const scannedLine = document.createElement("div");
      scannedLine.style.cssText = "color:#555;font-size:12px;margin-bottom:12px;";

      const actions = document.createElement("div");
      actions.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;";

      const uploadInput = document.createElement("input");
      uploadInput.type = "file";
      uploadInput.multiple = true;
      uploadInput.style.display = "none";

      const folderInput = document.createElement("input");
      folderInput.type = "file";
      folderInput.multiple = true;
      folderInput.setAttribute("webkitdirectory", "");
      folderInput.setAttribute("directory", "");
      folderInput.style.display = "none";

      const buttonStyle = "height:32px;padding:0 12px;border-radius:6px;border:none;font-weight:600;cursor:pointer;";
      const uploadButton = document.createElement("button");
      uploadButton.type = "button";
      uploadButton.textContent = "Upload";
      uploadButton.style.cssText = buttonStyle + "background:#5b3f87;color:#fff;";
      const scanButton = document.createElement("button");
      scanButton.type = "button";
      scanButton.textContent = "Scan folder";
      scanButton.style.cssText = buttonStyle + "background:#5b3f87;color:#fff;";
      const continueButton = document.createElement("button");
      continueButton.type = "button";
      continueButton.textContent = "Continue";
      continueButton.style.cssText = buttonStyle + "background:#1e7e34;color:#fff;";
      const cancelButton = document.createElement("button");
      cancelButton.type = "button";
      cancelButton.textContent = "Cancel";
      cancelButton.style.cssText = buttonStyle + "background:#eee;color:#222;";
      const debugButton = document.createElement("button");
      debugButton.type = "button";
      debugButton.textContent = "Debug";
      debugButton.title = "Download what the last scan compared, including names it skipped.";
      debugButton.style.cssText = buttonStyle + "background:#eee;color:#222;";
      const excludeButton = document.createElement("button");
      excludeButton.type = "button";
      excludeButton.textContent = "Exclude";
      excludeButton.title = "Leave the file being read out of the export and keep going.";
      excludeButton.disabled = true;
      excludeButton.style.cssText = buttonStyle + "background:#eee;color:#222;";
      excludeButton.onclick = () => excludeCurrentUpload();

      const scanTrack = document.createElement("div");
      scanTrack.style.cssText = "height:6px;background:#eee;border-radius:99px;overflow:hidden;margin-bottom:8px;";
      const scanFill = document.createElement("div");
      scanFill.style.cssText = "height:100%;width:0;background:#5b3f87;";
      scanTrack.appendChild(scanFill);
      const scanStatus = document.createElement("div");
      scanStatus.style.cssText = "font-size:12px;color:#333;min-height:1.2em;margin-bottom:8px;";
      const setScanProgress = (text, ratio) => {
        scanStatus.textContent = text;
        const clamped = Math.max(0, Math.min(1, ratio || 0));
        scanFill.style.width = Math.round(clamped * 100) + "%";
      };
      uploadReadListener = (event) => {
        const total = event.total || event.loaded || 0;
        setScanProgress(
          event.name + " · " + formatByteCount(event.loaded) + " / " + formatByteCount(total),
          total ? event.loaded / total : 0
        );
        excludeButton.disabled = false;
      };
      const statusText = {
        found: "found",
        missing: "missing",
        "wrong-size": "a different size is saved",
        "too-large": "left out",
        excluded: "excluded",
        reading: "still reading",
        "read-failed": "could not read",
        "read-timeout": "read timed out",
      };

      const paint = async () => {
        const generation = ++paintGeneration;
        const held = uploadCatalog();
        excludeButton.disabled = true;
        finishUploadReadUi();
        if (generation !== paintGeneration) return;
        list.textContent = "";
        for (let index = 0; index < wants.length; index++) {
          const wanted = wants[index];
          const status = uploadHoldStatus(held, wanted);
          const included = !uploadNameExcluded(wanted);
          const copies = copiesNamed(held, wanted.name).filter(copyUsable)
            .sort((left, right) => (right.lastModified || 0) - (left.lastModified || 0));
          const picked = preferredCopy(wanted, held);
          const row = document.createElement("div");
          const sizeText = picked
            ? copyChoiceLabel(picked)
            : (wanted.size ? formatByteCount(wanted.size) + " recorded" : "not saved");
          row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:6px;background:"
            + (!included ? "#f4f4f4" : status === "found" ? "#e8f5e9" : "#fff6e0") + ";";
          const include = document.createElement("input");
          include.type = "checkbox";
          include.checked = included;
          include.title = "Uncheck to leave this file out of the export.";
          include.style.cssText = "flex:0 0 auto;cursor:pointer;";
          const name = document.createElement("span");
          name.textContent = fileBaseName(wanted.name) + " — " + sizeText;
          name.style.cssText = "min-width:0;overflow-wrap:anywhere;flex:1;";
          const mark = document.createElement("span");
          mark.textContent = included ? statusText[status] : "excluded";
          mark.style.cssText = "white-space:nowrap;font-weight:700;";
          include.onchange = () => {
            const base = fileBaseName(wanted.name);
            if (include.checked) uploadExcludedNames.delete(base);
            else uploadExcludedNames.add(base);
            paint();
          };
          row.appendChild(include);
          row.appendChild(name);
          if (copies.length > 1) {
            const select = document.createElement("select");
            select.title = "Which copy goes into the export.";
            select.style.cssText = "max-width:46%;font:12px sans-serif;";
            for (let copyIndex = 0; copyIndex < copies.length; copyIndex++) {
              const record = copies[copyIndex];
              const option = document.createElement("option");
              option.value = record.key;
              option.textContent = copyChoiceLabel(record);
              if (picked && record.key === picked.key) option.selected = true;
              select.appendChild(option);
            }
            select.onchange = () => {
              uploadChosenKeys.set(fileBaseName(wanted.name), select.value);
              paint();
            };
            row.appendChild(select);
          }
          row.appendChild(mark);
          list.appendChild(row);
        }
        scannedLine.textContent = scanned.length
          ? "Scanned: " + scanned.join(", ")
          : "Scanned: none";
      };

      const namesAreClose = (left, right) => {
        const a = String(left || "").toLowerCase();
        const b = String(right || "").toLowerCase();
        if (!a || !b || a === b) return false;
        const width = 12;
        return (a.length >= width && b.indexOf(a.slice(0, width)) === 0)
          || (b.length >= width && a.indexOf(b.slice(0, width)) === 0);
      };

      const consider = async (fileList, folderName) => {
        const notes = [];
        const top = [];
        const nestedHits = [];
        const close = [];
        const topSample = [];
        const nestedSample = [];
        let nested = 0;
        const total = fileList.length;
        const wantedBases = wants.map((wanted) => fileBaseName(wanted.name));
        for (let index = 0; index < total; index++) {
          const file = fileList[index];
          const relative = file.webkitRelativePath || file.name || "";
          const parts = String(relative).split("/").filter(Boolean);
          const base = fileBaseName(relative);
          const isNested = !!(folderName && parts.length > 2);
          if (isNested) {
            nested += 1;
            if (nestedSample.length < 40) nestedSample.push(relative);
            if (wantedBases.indexOf(base) !== -1 && nestedHits.length < 50) {
              nestedHits.push({ name: base, path: relative, size: file.size || 0 });
            } else if (close.length < 40 && wantedBases.some((wanted) => namesAreClose(wanted, base))) {
              close.push({ name: base, path: relative, size: file.size || 0, where: "subfolder" });
            }
          } else {
            top.push(file);
            if (topSample.length < 40) topSample.push(base);
            if (close.length < 40 && wantedBases.indexOf(base) === -1 && wantedBases.some((wanted) => namesAreClose(wanted, base))) {
              close.push({ name: base, path: relative, size: file.size || 0, where: "folder" });
            }
          }
          if (index % 200 === 0 || index === total - 1) {
            const label = folderName ? "Scanning " + folderName : "Checking files";
            setScanProgress(label + "… " + (index + 1) + " / " + total, (index + 1) / Math.max(total, 1));
            await new Promise((resolve) => setTimeout(resolve, 0));
          }
        }
        const kept = [];
        const sizeMismatch = [];
        for (let index = 0; index < top.length; index++) {
          const file = top[index];
          const base = fileBaseName(file.webkitRelativePath || file.name);
          const named = wants.filter((wanted) => fileBaseName(wanted.name) === base);
          if (!named.length) continue;
          const recorded = named[0].size || 0;
          if (recorded && recorded !== file.size) {
            sizeMismatch.push({ name: base, size: file.size || 0, wantedSize: recorded });
            notes.push(base + " is " + formatByteCount(file.size) + ". It replaces the " + formatByteCount(recorded) + " copy the chat recorded.");
          }
          const record = rememberUploadFile(file);
          if (record) uploadChosenKeys.set(base, record.key);
          kept.push({ name: base, path: file.webkitRelativePath || file.name, size: file.size || 0 });
        }
        if (folderName && scanned.indexOf(folderName) === -1) scanned.push(folderName);
        scanLog.push({
          folder: folderName || "",
          listed: total,
          topLevel: top.length,
          nested: nested,
          kept: kept,
          sizeMismatch: sizeMismatch,
          exactNameInSubfolder: nestedHits,
          closeNames: close,
          topLevelSample: topSample,
          nestedSample: nestedSample,
        });
        const done = folderName
          ? folderName + ": " + top.length + " files in the folder"
            + (nested ? ", " + nested + " in subfolders left out" : "")
          : "Checked " + top.length + " files";
        setScanProgress(done, 1);
        scannedLine.textContent = scanned.length
          ? "Scanned: " + scanned.join(", ")
          : "Scanned: none";
        finishUploadReadUi();
        excludeButton.disabled = true;
        note.textContent = notes.join(" ");
        await paint();
      };

      uploadButton.onclick = () => uploadInput.click();
      scanButton.onclick = () => folderInput.click();
      uploadInput.onchange = () => {
        const files = Array.from(uploadInput.files || []);
        if (!files.length) return;
        uploadButton.disabled = true;
        scanButton.disabled = true;
        consider(files, "").finally(() => {
          uploadInput.value = "";
          uploadButton.disabled = false;
          scanButton.disabled = false;
        });
      };
      folderInput.onchange = () => {
        const files = Array.from(folderInput.files || []);
        if (!files.length) return;
        const relative = files[0].webkitRelativePath || "";
        const folderName = relative.split("/")[0] || "folder";
        uploadButton.disabled = true;
        scanButton.disabled = true;
        consider(files, folderName).finally(() => {
          folderInput.value = "";
          uploadButton.disabled = false;
          scanButton.disabled = false;
        });
      };

      const close = (proceed) => {
        if (!proceed) {
          uploadExcludedNames.clear();
          savedExcluded.forEach((name) => uploadExcludedNames.add(name));
          uploadChosenKeys.clear();
          savedChosen.forEach((key, name) => uploadChosenKeys.set(name, key));
        }
        uploadReadListener = null;
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        resolve(proceed);
      };
      const onKey = (event) => {
        if (event.key === "Escape") close(false);
      };
      continueButton.onclick = () => close(true);
      cancelButton.onclick = () => close(false);
      debugButton.onclick = () => {
        const previous = debugButton.textContent;
        debugButton.disabled = true;
        debugButton.textContent = "Saving…";
        scanStatus.textContent = "Saving the debug file…";
        try {
          const held = uploadCatalog();
          const payload = {
            at: new Date().toISOString(),
            wants: wants.map((wanted) => {
              const picked = preferredCopy(wanted, held);
              return {
                name: wanted.name,
                base: fileBaseName(wanted.name),
                size: wanted.size || 0,
                mediaType: wanted.mediaType || "",
                status: uploadHoldStatus(held, wanted),
                chosen: picked ? { key: picked.key, size: picked.size || 0, lastModified: picked.lastModified || 0 } : null,
              };
            }),
            held: held.filter((record) => wants.some((wanted) => fileBaseName(wanted.name) === fileBaseName(record.name))).map((record) => ({
              name: record.name,
              size: record.size || 0,
              bytes: record.bytes ? record.bytes.byteLength : 0,
              reason: record.reason || "",
              key: record.key,
            })),
            scans: scanLog,
          };
          const stamp = new Date().toISOString().replace(/[:.]/g, "-");
          const name = "missing-files-" + stamp + ".json";
          ChatExporter.triggerDebugDownload(
            JSON.stringify(payload, null, 2),
            name,
            "application/json"
          );
          debugButton.textContent = "Saved";
          scanStatus.textContent = "Saved " + name;
        } catch (error) {
          debugButton.textContent = "Failed";
          scanStatus.textContent = "Debug failed: " + error;
        }
        setTimeout(() => {
          debugButton.disabled = false;
          debugButton.textContent = previous;
        }, 2000);
      };

      actions.appendChild(uploadButton);
      actions.appendChild(scanButton);
      actions.appendChild(excludeButton);
      actions.appendChild(debugButton);
      actions.appendChild(continueButton);
      actions.appendChild(cancelButton);
      panel.appendChild(title);
      panel.appendChild(explanation);
      panel.appendChild(list);
      panel.appendChild(scanStatus);
      panel.appendChild(scanTrack);
      panel.appendChild(note);
      panel.appendChild(scannedLine);
      panel.appendChild(actions);
      panel.appendChild(uploadInput);
      panel.appendChild(folderInput);
      overlay.appendChild(panel);
      (document.documentElement || document.body).appendChild(overlay);
      document.addEventListener("keydown", onKey);
      paint();
    });
  }

  function uploadKind(name, mediaType, bytes) {
    const type = String(mediaType || "").toLowerCase();
    if (type.indexOf("image/") === 0 && type !== "image/svg+xml") return "image";
    const extension = String(name || "").toLowerCase().split(".").pop();
    const textExtension = {
      txt: true, md: true, markdown: true, json: true, jsonl: true, csv: true,
      tsv: true, js: true, jsx: true, ts: true, tsx: true, py: true, rs: true,
      go: true, java: true, c: true, h: true, cpp: true, hpp: true, html: true,
      css: true, xml: true, yml: true, yaml: true, toml: true, sh: true, sql: true,
      log: true, svg: true, ini: true, cfg: true, rb: true, php: true, lua: true,
    };
    const textualType = type.indexOf("text/") === 0
      || type.indexOf("json") !== -1
      || type.indexOf("xml") !== -1
      || type.indexOf("javascript") !== -1;
    if (!textualType && !textExtension[extension]) return type.indexOf("image/") === 0 ? "image" : "binary";
    if (bytes) {
      const sample = Math.min(bytes.byteLength, 8192);
      for (let index = 0; index < sample; index++) {
        if (bytes[index] === 0) return "binary";
      }
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch (error) {
        return "binary";
      }
    }
    return "text";
  }
  const GM_CONTROLS_HORIZONTAL_POSITION = "aiChatExporter_horizontalPosition";
  const GM_CONTROLS_VERTICAL_POSITION = "aiChatExporter_verticalPosition";
  const GM_CONTROLS_CHAT_TITLE_PREFIX = "aiChatExporter_chatTitlePrefix";
  const DEFAULT_CHAT_TITLE_PREFIX = "✓ ";

  GM_registerMenuCommand("Set Gemini Chat Title Prefix", () => {
    const currentPrefix = GM_getValue(
      GM_CONTROLS_CHAT_TITLE_PREFIX,
      DEFAULT_CHAT_TITLE_PREFIX
    );
    const newPrefix = prompt(
      "Enter the prefix you want to use: \n" +
        "You only need to set this if you use the 'Set Gemini Chat Title Prefix' Tampermonkey script.",
      currentPrefix
    );
    if (newPrefix !== null && newPrefix !== currentPrefix) {
      GM_setValue(GM_CONTROLS_CHAT_TITLE_PREFIX, newPrefix);
      alert(
        `Prefix updated to "${newPrefix}". Please refresh page to apply to future exports.`
      );
    }
  });

  // --- 1. Horizontal Position Command ---
  GM_registerMenuCommand("Set Horizontal Position", () => {
    const screenWidth =
      document.documentElement.clientWidth || window.innerWidth || 0;
    const currentPos = GM_getValue(GM_CONTROLS_HORIZONTAL_POSITION, 20);

    const promptMsg =
      `Set horizontal position (right) in px.\n\n` +
      `Current: ${currentPos}px\n` +
      `Screen Width: ${screenWidth}px\n\n` +
      `Note: Invalid input will reset position to 20px. \n` +
      `You must refresh the page after for changes to take effect.`;

    const input = prompt(promptMsg, currentPos);
    if (input !== null) {
      const parsed = parseInt(input, 10);
      const isValid = !isNaN(parsed) && parsed >= 0;
      const finalVal = isValid ? parsed : 20;

      if (isValid && screenWidth > 0 && parsed > screenWidth - 60) {
        alert(
          `Warning: ${parsed}px is very large for your current screen width (${screenWidth}px). The controls will likely be hidden off-screen.`
        );
      }

      GM_setValue(GM_CONTROLS_HORIZONTAL_POSITION, finalVal);
      if (isValid) {
        alert(
          `Horizontal position set to ${finalVal}px. Please refresh to apply.`
        );
      }
    }
  });

  // --- 2. Vertical Position Command ---
  GM_registerMenuCommand("Set Vertical Position", () => {
    const screenHeight =
      document.documentElement.clientHeight || window.innerHeight || 0;
    const currentPos = GM_getValue(GM_CONTROLS_VERTICAL_POSITION, 20);

    const promptMsg =
      `Set vertical position (bottom) in px.\n\n` +
      `Current: ${currentPos}px\n` +
      `Screen Height: ${screenHeight}px\n\n` +
      `Note: Invalid input will reset position to 20px. \n` +
      `You must refresh the page after for changes to take effect.`;

    const input = prompt(promptMsg, currentPos);
    if (input !== null) {
      const parsed = parseInt(input, 10);
      const isValid = !isNaN(parsed) && parsed >= 0;
      const finalVal = isValid ? parsed : 20;

      if (isValid && screenHeight > 0 && parsed > screenHeight - 100) {
        alert(
          `Warning: ${parsed}px is very high. The controls might be pushed off the top of the browser window.`
        );
      }

      GM_setValue(GM_CONTROLS_VERTICAL_POSITION, finalVal);
      if (isValid) {
        alert(
          `Vertical position set to ${finalVal}px. Please refresh to apply.`
        );
      }
    }
  });

  GM_registerMenuCommand("Save debug archive", () => {
    ChatExporter.downloadDebugArchive(false);
  });
  GM_registerMenuCommand("Save raw debug archive", () => {
    ChatExporter.downloadDebugArchive(true);
  });

  // --- 3. Dynamic Style Calculation ---
  const hPos = GM_getValue(GM_CONTROLS_HORIZONTAL_POSITION, 20);
  const vPos = GM_getValue(GM_CONTROLS_VERTICAL_POSITION, 20);

  const savedHorizontalPos = `${hPos}px`;
  const savedVerticalPos = `${vPos}px`;
  const outlineVerticalPos = `${vPos + 50}px`; // Always +50px above main buttons

  const FONT_STACK = `system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji"`;

  const COMMON_CONTROL_PROPS = {
    position: "fixed",
    bottom: savedVerticalPos,
    right: savedHorizontalPos,
    zIndex: "9999",
    boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
    fontSize: "14px",
    cursor: "pointer",
    borderRadius: "8px",
    display: "flex",
    alignItems: "center",
    fontFamily: FONT_STACK,
  };

  const OUTLINE_CONTAINER_PROPS = {
    position: "fixed",
    bottom: outlineVerticalPos,
    right: savedHorizontalPos,
    zIndex: "9998",
    boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
    fontSize: "12px",
    borderRadius: "8px",
    backgroundColor: "#fff",
    color: "#333",
    maxHeight: "350px",
    width: "300px",
    padding: "10px",
    border: "1px solid #ddd",
    fontFamily: FONT_STACK,
    display: "flex",
    flexDirection: "column",
    transition:
      "max-height 0.3s ease-in-out, padding 0.3s ease-in-out, opacity 0.3s ease-in-out",
    opacity: "1",
    transformOrigin: "bottom right",
  };

  const OUTLINE_CONTAINER_COLLAPSED_PROPS = {
    maxHeight: "30px", // Height when collapsed
    padding: "5px 10px",
    overflow: "hidden",
    opacity: "0.9",
  };

  const OUTLINE_HEADER_PROPS = {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: "5px",
    paddingBottom: "5px",
    borderBottom: "1px solid #eee",
    fontWeight: "bold",
    cursor: "pointer", // Indicates it's clickable to collapse/expand
  };

  const OUTLINE_TITLE_PROPS = {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: "5px",
    paddingBottom: "5px",
    borderBottom: "1px solid #eee",
    wordWrap: "break-word" /* Ensures long titles wrap */,
  };

  // Styles for the "Select all" section
  const SELECT_ALL_CONTAINER_PROPS = {
    display: "flex",
    alignItems: "center",
    padding: "5px 0",
    marginBottom: "5px",
    borderBottom: "1px solid #eee",
  };

  // Styles for the search bar
  const SEARCH_INPUT_PROPS = {
    width: "calc(100% - 20px)", // Full width minus padding
    padding: "6px 10px",
    margin: "5px 0 10px 0",
    border: "1px solid #ddd",
    borderRadius: "4px",
    fontSize: "12px",
    fontFamily: FONT_STACK,
  };

  const NO_MATCH_MESSAGE_PROPS = {
    textAlign: "center",
    fontStyle: "italic",
    fontWeight: "bold",
    color: "#666",
    padding: "10px 0",
  };

  const OUTLINE_ITEM_PROPS = {
    display: "flex",
    alignItems: "center",
    marginBottom: "3px",
    lineHeight: "1.3",
  };

  const OUTLINE_CHECKBOX_PROPS = {
    marginRight: "5px",
    cursor: "pointer",
  };

  const OUTLINE_TOGGLE_BUTTON_PROPS = {
    background: "none",
    border: "none",
    fontSize: "16px",
    cursor: "pointer",
    padding: "0 5px",
    color: "#5b3f87",
  };

  const BUTTON_BASE_PROPS = {
    height: "32px", // 4px shorter than our previous 36px target
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "0 15px", // Increased from 14px to 15px for extra width
    backgroundColor: "#5b3f87",
    color: "white",
    border: "none",
    cursor: "pointer",
    borderRadius: "6px", // Slightly tighter radius for shorter buttons
    fontSize: "12px", // Slightly smaller font to fit the 32px height
    fontWeight: "600",
    boxSizing: "border-box",
    lineHeight: "1",
    flexShrink: "0", // Prevents Gemini from squeezing buttons
  };

  const BUTTON_SPACING_PROPS = {
    marginLeft: "8px",
  };

  // --- Alert Styles ---
  // Note: max-width for ALERT_PROPS will be dynamically set
  const ALERT_PROPS = {
    position: "fixed",
    top: "20px",
    left: "50%",
    transform: "translateX(-50%)",
    zIndex: "10000",
    backgroundColor: "rgba(91, 63, 135, 0.9)", // Shade of #5b3f87 with transparency
    color: "white",
    padding: "15px 20px",
    borderRadius: "8px",
    boxShadow: "0 2px 10px rgba(0,0,0,0.2)",
    display: "flex",
    flexDirection: "column", // Changed to column for title, message and checkbox
    justifyContent: "space-between",
    alignItems: "flex-start", // Align items to the start for better layout
    fontSize: "14px",
    opacity: "1",
    transition: "opacity 0.5s ease-in-out",
    fontFamily: FONT_STACK,
  };

  const ALERT_MESSAGE_ROW_PROPS = {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    width: "100%",
    marginBottom: "10px", // Space between message and checkbox
  };

  const ALERT_CLOSE_BUTTON_PROPS = {
    background: "none",
    border: "none",
    color: "white",
    fontSize: "20px",
    cursor: "pointer",
    marginLeft: "15px", // Add margin to push it right
    lineHeight: "1", // Align 'x' vertically
  };

  const ALERT_CHECKBOX_CONTAINER_PROPS = {
    display: "flex",
    alignItems: "center",
    width: "100%",
  };

  const ALERT_CHECKBOX_PROPS = {
    marginRight: "5px",
  };

  // --- Hostname-Specific Selectors & Identifiers ---
  const CHATGPT = "chatgpt";
  const CHATGPT_HOSTNAMES = ["chat.openai.com", "chatgpt.com"];
  const CHATGPT_TITLE_REPLACE_TEXT = " - ChatGPT";
  const CHATGPT_ARTICLE_SELECTOR = "section[data-testid^='conversation-turn-']";
  const CHATGPT_HEADER_SELECTOR = "h4"; // Targets the hidden "You said:" / "ChatGPT said:"
  const CHATGPT_TEXT_DIV_SELECTOR = ".markdown, .whitespace-pre-wrap";
  const CHATGPT_USER_MESSAGE_INDICATOR = "you said";
  const CHATGPT_POPUP_DIV_CLASS = "popover";
  const CHATGPT_BUTTON_SPECIFIC_CLASS = "text-sm";

  const GEMINI = "gemini";
  const GEMINI_HOSTNAMES = ["gemini.google.com"];
  const GEMINI_TITLE_REPLACE_TEXT = "Gemini - ";
  const GEMINI_MESSAGE_ITEM_SELECTOR = "user-query, model-response";
  const GEMINI_SIDEBAR_ACTIVE_CHAT_SELECTOR =
    'a[data-test-id="conversation"].selected .conversation-title';
  const GEMINI_TOPBAR_ACTIVE_CHAT_SELECTOR =
    "conversation-actions .conversation-title";

  const CLAUDE = "claude";
  const CLAUDE_HOSTNAMES = ["claude.ai"];
  const CLAUDE_MESSAGE_SELECTOR =
    "[data-testid='user-message'], [data-testid='assistant-message']";
  const CLAUDE_USER_MESSAGE_SELECTOR = '[data-testid="user-message"]';
  const CLAUDE_THINKING_BLOCK_CLASS = "transition-all";
  const CLAUDE_ARTIFACT_BLOCK_CELL = ".artifact-block-cell";

  const COPILOT = "copilot";
  const COPILOT_HOSTNAMES = ["www.copilot.com"];
  const COPILOT_MESSAGE_SELECTOR = ".group\\/user-message, .group\\/ai-message";
  const COPILOT_USER_MESSAGE_SELECTOR = ".group\\/user-message";
  const COPILOT_BOT_MESSAGE_SELECTOR = ".group\\/ai-message";

  const GROK = "grok";
  const GROK_HOSTNAMES = ["grok.com"];

  const KIMI = "kimi";
  const KIMI_HOSTNAMES = ["kimi.ai"];
  const BRAVE = "brave";
  const BRAVE_HOSTNAMES = ["search.brave.com"];
  const GROK_MESSAGE_SELECTOR = "div[id^='response-']";
  const GROK_CONTENT_SELECTOR = ".response-content-markdown, [data-response-markdown='true']";
  const GROK_USER_INDICATOR = ".items-end";

  const OPEN_WEBUI = "openwebui";

  function hostLooksLikeLocalOpenWebUI(hostname) {
    const host = String(hostname || "")
      .toLowerCase()
      .replace(/^\[|\]$/g, "");

    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "host.docker.internal" ||
      host.endsWith(".local") ||
      host.endsWith(".localhost") ||
      host.endsWith(".home") ||
      host.endsWith(".lan") ||
      host.endsWith(".internal")
    ) {
      return true;
    }

    const pieces = host.split(".");
    if (pieces.length !== 4) {
      return false;
    }

    const numbers = pieces.map((piece) => Number(piece));
    if (
      numbers.some(
        (number) => !Number.isInteger(number) || number < 0 || number > 255
      )
    ) {
      return false;
    }

    const first = numbers[0];
    const second = numbers[1];
    if (first === 10) {
      return true;
    }
    if (first === 192 && second === 168) {
      return true;
    }
    if (first === 172 && second >= 16 && second <= 31) {
      return true;
    }
    return false;
  }

  const HOSTNAME = window.location.hostname;

  function detectCurrentPlatform() {
    if (CHATGPT_HOSTNAMES.some((host) => HOSTNAME.includes(host))) {
      return CHATGPT;
    }
    if (CLAUDE_HOSTNAMES.some((host) => HOSTNAME.includes(host))) {
      return CLAUDE;
    }
    if (COPILOT_HOSTNAMES.some((host) => HOSTNAME.includes(host))) {
      return COPILOT;
    }
    if (GEMINI_HOSTNAMES.some((host) => HOSTNAME.includes(host))) {
      return GEMINI;
    }
    if (GROK_HOSTNAMES.some((host) => HOSTNAME.includes(host))) {
      return GROK;
    }
    if (KIMI_HOSTNAMES.some((host) => HOSTNAME === host || HOSTNAME.endsWith("." + host))) {
      return KIMI;
    }
    if (
      BRAVE_HOSTNAMES.some((host) => HOSTNAME === host || HOSTNAME.endsWith("." + host)) &&
      (location.pathname === "/ask" || location.pathname.startsWith("/ask/"))
    ) {
      return BRAVE;
    }
    if (hostLooksLikeLocalOpenWebUI(HOSTNAME)) {
      return OPEN_WEBUI;
    }
    return "unknown";
  }

  let CURRENT_PLATFORM = detectCurrentPlatform();

  // --- Markdown Formatting Constants ---
  const DEFAULT_CHAT_TITLE = "chat";
  const MARKDOWN_TOC_PLACEHOLDER_LINK = "#table-of-contents";
  const MARKDOWN_BACK_TO_TOP_LINK = `___\n###### [top](${MARKDOWN_TOC_PLACEHOLDER_LINK})\n`;

  // Parents of <p> tags where newlines should be suppressed or handled differently
  // LI is handled separately in the paragraph rule for single newlines.
  const PARAGRAPH_FILTER_PARENT_NODES = ["TH", "TR"];

  // Styles for the scrollable message list div
  const MESSAGE_LIST_PROPS = {
    overflowY: "auto", // Enable vertical scrolling for this specific div
    flexGrow: "1", // Allow it to grow and take available space
    paddingRight: "5px", // Add some padding for scrollbar visibility
  };

  // --- Inlined Turndown.js (v7.1.2) - BEGIN ---
  // Customized TurndownService to handle specific chat DOM structures
  class TurndownService {
    constructor(options = {}) {
      this.rules = [];
      this.options = {
        headingStyle: "atx",
        hr: "___",
        bulletListMarker: "-",
        codeBlockStyle: "fenced",
        ...options,
      };
    }

    addRule(key, rule) {
      this.rules.push({ key, ...rule });
    }

    turndown(rootNode) {
      let output = "";

      const process = (node) => {
        if (node.nodeType === Node.TEXT_NODE) return node.nodeValue;
        if (node.nodeType !== Node.ELEMENT_NODE) return "";

        const rule = this.rules.find(
          (r) =>
            (typeof r.filter === "string" &&
              r.filter === node.nodeName.toLowerCase()) ||
            (Array.isArray(r.filter) &&
              r.filter.includes(node.nodeName.toLowerCase())) ||
            (typeof r.filter === "function" && r.filter(node))
        );

        const content = Array.from(node.childNodes)
          .map((n) => process(n))
          .join("");

        if (rule) return rule.replacement(content, node, this.options);
        return content;
      };

      let parsedRootNode = rootNode;
      if (typeof rootNode === "string") {
        const parser = new DOMParser();
        const doc = parser.parseFromString(rootNode, "text/html");
        parsedRootNode = doc.body || doc.documentElement;
      }

      output = Array.from(parsedRootNode.childNodes)
        .map((n) => process(n))
        .join("");
      // Clean up excessive newlines (more than two)
      return output.trim().replace(/\n{3,}/g, "\n\n");
    }
  }
  // --- Inlined Turndown.js - END ---

  // --- Utility Functions ---
  const Utils = {
    /**
     * Converts a string into a URL-friendly slug.
     * @param {string} str The input text.
     * @returns {string} The slugified string.
     */
    slugify(str, toLowerCase = true, maxLength = 120) {
      if (typeof str !== "string") {
        return "invalid-filename"; // Handle non-string input gracefully
      }
      if (toLowerCase) {
        str = str.toLocaleLowerCase();
      }
      return str
        .replace(/[^a-zA-Z0-9\-_.+]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "")
        .replace(/^$/, "invalid-filename")
        .slice(0, maxLength);
    },

    /**
     * Formats a Date object into a local time string with UTC offset.
     * @param {Date} d The Date object.
     * @returns {string} The formatted local time string.
     */
    formatLocalTime(d) {
      const pad = (n) => String(n).padStart(2, "0");
      const tzOffsetMin = -d.getTimezoneOffset();
      const sign = tzOffsetMin >= 0 ? "+" : "-";
      const absOffset = Math.abs(tzOffsetMin);
      const offsetHours = pad(Math.floor(absOffset / 60));
      const offsetMinutes = pad(absOffset % 60);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(
        d.getDate()
      )}T${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(
        d.getSeconds()
      )}${sign}${offsetHours}${offsetMinutes}`;
    },

    /**
     * Truncates a string to a given maximum length, adding "…" if truncated.
     * @param {string} str The input string.
     * @param {number} [len=70] The maximum length.
     * @returns {string} The truncated string.
     */
    truncate(str, len = 70) {
      return str.length <= len ? str : str.slice(0, len).trim() + "…";
    },

    /**
     * Escapes Markdown special characters in a string.
     * @param {string} text The input string.
     * @returns {string} The string with Markdown characters escaped.
     */
    escapeMd(text) {
      return text.replace(/[|\\`*_{}\[\]()#+\-!>]/g, "\\$&");
    },

    /**
     * Downloads text content as a file.
     * @param {string} filename The name of the file to download.
     * @param {string} text The content to save.
     * @param {string} [mimeType='text/plain;charset=utf-8'] The MIME type.
     */
    downloadFile(filename, text, mimeType = "text/plain;charset=utf-8") {
      const blob = new Blob([text], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    },

    /**
     * Applies a set of CSS properties to an element.
     * @param {HTMLElement} element The HTML element to style.
     * @param {object} styles An object where keys are CSS property names (camelCase) and values are their values.
     */
    applyStyles(element, styles) {
      for (const prop in styles) {
        element.style[prop] = styles[prop];
      }
    },

    /**
     * Formats a filename string based on provided format and chat data.
     *
     * @param {string} format - The format string with placeholders (e.g., "{platform}_{tag1}_{title}_{timestamp}.md").
     * @param {string} title - The cleaned title of the chat.
     * @param {string[]} tags - An array of tags for the chat.
     * @param {string} ext - The file extenstion without leading dot.
     * @returns {string} The formatted filename.
     */
    formatFileName(format, title, tags, ext) {
      // Ensure tags is an array
      const tagsArray = Array.isArray(tags) ? tags : [];

      const replacements = {
        "{exporter}": EXPORTER_VERSION,
        "{platform}": CURRENT_PLATFORM,
        "{title}": title.slice(0, 70).toLocaleLowerCase(),
        "{timestamp}": new Date().toISOString(),
        "{timestampLocal}": Utils.formatLocalTime(new Date()),
        "{tags}": tagsArray.join("-").toLocaleLowerCase(), // Comma separated string of all tags
      };

      // Add individual tags (tag1 to tag9)
      for (let i = 0; i < 9; i++) {
        const tagName = `{tag${i + 1}}`;
        replacements[tagName] = tagsArray[i]
          ? tagsArray[i].toLocaleLowerCase()
          : ""; // Use tag if it exists, otherwise empty string
      }

      let formattedFilename = format;
      for (const placeholder in replacements) {
        if (replacements.hasOwnProperty(placeholder)) {
          // Replace all occurrences of the placeholder with its value
          formattedFilename = formattedFilename
            .split(placeholder)
            .join(replacements[placeholder]);
        }
      }

      return Utils.slugify(
        `${formattedFilename.replace(/(_+|-+)$/, "")}.${ext}`,
        false
      );
    },

    /**
     * Parses a raw chat title to extract tags and the cleaned main title.
     * Tags starting with '#' followed by one or more digits are ignored.
     *
     * @param {string} rawTitle - The raw chat title string, e.g., "#aice #plan #tech #50731 Browser Storage Options Comparison".
     * @returns {{title: string, tags: string[]}} An object containing the cleaned title and an array of extracted tags.
     */
    parseChatTitleAndTags(rawTitle) {
      const tags = [];
      let cleanedTitle = rawTitle.trim();

      // Regular expression to find tags at the beginning of the string:
      // # (hash)
      // \S+ (one or more non-whitespace characters)
      // ^ (start of string)
      // (\s*#\S+)* (zero or more occurrences of space and then a tag)
      const tagRegex = /(^|\s+)#(\S+)/g;
      let match;

      // Iterate over all matches to extract tags
      while ((match = tagRegex.exec(cleanedTitle)) !== null) {
        const fullTag = match[0].trim(); // e.g., "#aice", " #plan"
        const tagName = match[2]; // e.g., "aice", "plan"

        // Check if the tag is numeric (e.g., #50731)
        if (!/^\d+$/.test(tagName)) {
          tags.push(tagName);
        }
      }

      // Remove all tags from the title string, including the numeric ones,
      // to get the final cleaned title.
      // This regex matches a hash, followed by one or more non-whitespace characters,
      // optionally followed by a space, only if it appears at the beginning or after a space.
      cleanedTitle = cleanedTitle.replace(/(^|\s+)#\S+/g, " ").trim();

      // Remove any extra spaces that might result from tag removal
      cleanedTitle = cleanedTitle.replace(/\s+/g, " ").trim();

      return {
        title: cleanedTitle,
        tags: tags,
      };
    },

    /**
     * Returns the current URL without query parameters or hash fragments.
     * Robust for ChatGPT, Claude, Copilot, and Gemini.
     */
    getCleanUrl() {
      try {
        return window.location.origin + window.location.pathname;
      } catch (e) {
        return window.location.href; // Fallback to full URL on unexpected error
      }
    },
  };

  // --- Core Export Logic ---
  function exporterBuildZip(files) {
    const table = new Uint32Array(256);
    for (let index = 0; index < 256; index++) {
      let value = index;
      for (let bit = 0; bit < 8; bit++) {
        if (value & 1) value = (value >>> 1) ^ 0xedb88320;
        else value = value >>> 1;
      }
      table[index] = value >>> 0;
    }
    const crc32 = (bytes) => {
      let crc = 0xffffffff;
      for (let index = 0; index < bytes.length; index++) {
        crc = (crc >>> 8) ^ table[(crc ^ bytes[index]) & 0xff];
      }
      return (crc ^ 0xffffffff) >>> 0;
    };
    const encoder = new TextEncoder();
    const dosStamp = (modified) => {
      const when = typeof modified === "number" && modified > 0 ? new Date(modified) : new Date();
      let year = when.getFullYear();
      if (year < 1980) year = 1980;
      if (year > 2107) year = 2107;
      return {
        time: (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1),
        date: ((year - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate(),
      };
    };
    const named = new Set(files.map((file) => file.name));
    const withFolders = [];
    files.forEach((file) => {
      const parts = String(file.name || "").split("/");
      let dir = "";
      for (let index = 0; index < parts.length - 1; index++) {
        dir += parts[index] + "/";
        if (named.has(dir)) continue;
        named.add(dir);
        withFolders.push({ name: dir, text: "" });
      }
    });
    const entries = withFolders.concat(files);
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const file of entries) {
      const nameBytes = encoder.encode(file.name);
      const dataBytes = file.bytes instanceof Uint8Array
        ? file.bytes
        : encoder.encode(file.text || "");
      const crc = crc32(dataBytes);
      const stamp = dosStamp(file.modified);
      const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
      const localView = new DataView(local.buffer);
      localView.setUint32(0, 0x04034b50, true);
      localView.setUint16(4, 20, true);
      localView.setUint16(6, 0x0800, true);
      localView.setUint16(8, 0, true);
      localView.setUint16(10, stamp.time, true);
      localView.setUint16(12, stamp.date, true);
      localView.setUint32(14, crc, true);
      localView.setUint32(18, dataBytes.length, true);
      localView.setUint32(22, dataBytes.length, true);
      localView.setUint16(26, nameBytes.length, true);
      localView.setUint16(28, 0, true);
      local.set(nameBytes, 30);
      local.set(dataBytes, 30 + nameBytes.length);
      locals.push(local);
      const central = new Uint8Array(46 + nameBytes.length);
      const centralView = new DataView(central.buffer);
      centralView.setUint32(0, 0x02014b50, true);
      centralView.setUint16(4, 20, true);
      centralView.setUint16(6, 20, true);
      centralView.setUint16(8, 0x0800, true);
      centralView.setUint16(10, 0, true);
      centralView.setUint16(12, stamp.time, true);
      centralView.setUint16(14, stamp.date, true);
      centralView.setUint32(16, crc, true);
      centralView.setUint32(20, dataBytes.length, true);
      centralView.setUint32(24, dataBytes.length, true);
      centralView.setUint16(28, nameBytes.length, true);
      centralView.setUint16(30, 0, true);
      centralView.setUint16(32, 0, true);
      centralView.setUint16(34, 0, true);
      centralView.setUint16(36, 0, true);
      centralView.setUint32(38, 0, true);
      centralView.setUint32(42, offset, true);
      central.set(nameBytes, 46);
      centrals.push(central);
      offset += local.length;
    }
    const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
    const end = new Uint8Array(22);
    const endView = new DataView(end.buffer);
    endView.setUint32(0, 0x06054b50, true);
    endView.setUint16(4, 0, true);
    endView.setUint16(6, 0, true);
    endView.setUint16(8, entries.length, true);
    endView.setUint16(10, entries.length, true);
    endView.setUint32(12, centralSize, true);
    endView.setUint32(16, offset, true);
    endView.setUint16(20, 0, true);
    const parts = locals.concat(centrals, [end]);
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const zipBytes = new Uint8Array(total);
    let cursor = 0;
    for (const part of parts) {
      zipBytes.set(part, cursor);
      cursor += part.length;
    }
    return zipBytes;
  }

const bigIntegerConstructor = window.BigInt;

function sevenCrc32(bytes) {
  if (!sevenCrc32.table) {
    const table = new Uint32Array(256);
    for (let index = 0; index < 256; index++) {
      let value = index;
      for (let bit = 0; bit < 8; bit++) {
        if (value & 1) {
          value = (value >>> 1) ^ 0xedb88320;
        } else {
          value = value >>> 1;
        }
      }
      table[index] = value >>> 0;
    }
    sevenCrc32.table = table;
  }
  const table = sevenCrc32.table;
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index++) {
    crc = (crc >>> 8) ^ table[(crc ^ bytes[index]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sevenPushByte(buffer, value) {
  buffer.push(value & 0xff);
}

function sevenPushBytes(buffer, bytes) {
  for (let index = 0; index < bytes.length; index++) buffer.push(bytes[index]);
}

function sevenPushUint32(buffer, value) {
  buffer.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

function sevenPushRealUint64(buffer, value) {
  let rest = bigIntegerConstructor(value);
  for (let index = 0; index < 8; index++) {
    buffer.push(Number(rest & 0xffn));
    rest >>= 8n;
  }
}

function sevenPushUint64(buffer, value) {
  const number = bigIntegerConstructor(value);
  if (number < 0x80n) {
    sevenPushByte(buffer, Number(number));
    return;
  }
  if (number > 0xffffffffffffffn) {
    sevenPushByte(buffer, 0xff);
    sevenPushRealUint64(buffer, number);
    return;
  }
  const byteLength = Math.ceil(number.toString(2).length / 8);
  const raw = [];
  let rest = number;
  for (let index = 0; index < byteLength; index++) {
    raw.push(Number(rest & 0xffn));
    rest >>= 8n;
  }
  const highByte = raw[byteLength - 1];
  if (highByte < 2 << (8 - byteLength - 1)) {
    let marker = highByte;
    for (let index = 0; index < byteLength - 1; index++) marker |= 0x80 >> index;
    sevenPushByte(buffer, marker);
    sevenPushBytes(buffer, raw.slice(0, byteLength - 1));
    return;
  }
  let mask = 0x80;
  for (let index = 0; index < byteLength; index++) mask |= 0x80 >> index;
  sevenPushByte(buffer, mask);
  sevenPushBytes(buffer, raw);
}

function sevenPushBooleanBits(buffer, flags, allDefinedByte) {
  if (allDefinedByte && flags.every(Boolean)) {
    sevenPushByte(buffer, 1);
    return;
  }
  if (allDefinedByte) sevenPushByte(buffer, 0);
  const packed = new Uint8Array(Math.ceil(flags.length / 8) || 0);
  for (let index = 0; index < flags.length; index++) {
    if (flags[index]) packed[index >> 3] |= 1 << (7 - (index & 7));
  }
  sevenPushBytes(buffer, packed);
}

function sevenPushUtf16Name(buffer, name) {
  const units = [];
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index);
    units.push(code & 0xff, (code >> 8) & 0xff);
  }
  sevenPushBytes(buffer, units);
  sevenPushByte(buffer, 0);
  sevenPushByte(buffer, 0);
}

function sevenFileTime(unixMilliseconds) {
  return bigIntegerConstructor(unixMilliseconds) * 10000n + 116444736000000000n;
}

async function sevenDeflateRaw(bytes) {
  const stream = new window.CompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const chunks = [];
  let readFailed = null;
  const reading = (async () => {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
    }
  })();
  reading.catch((error) => {
    readFailed = error;
  });
  const pieceSize = 64 * 1024;
  for (let offset = 0; offset < bytes.length; offset += pieceSize) {
    await writer.write(bytes.subarray(offset, Math.min(bytes.length, offset + pieceSize)));
    if (readFailed) throw readFailed;
  }
  await writer.close();
  await reading;
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const packed = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    packed.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return packed;
}

async function exporterBuild7z(files) {
  const encoder = new TextEncoder();
  const named = new Set((files || []).map((file) => file.name));
  const withFolders = [];
  (files || []).forEach((file) => {
    const parts = String(file.name || "").split("/");
    let directory = "";
    for (let index = 0; index < parts.length - 1; index++) {
      directory += parts[index] + "/";
      if (named.has(directory)) continue;
      named.add(directory);
      withFolders.push({ name: directory, text: "" });
    }
  });
  const entries = withFolders.concat(files || []).map((file) => {
    const dataBytes = file.bytes instanceof Uint8Array ? file.bytes : encoder.encode(file.text || "");
    const isDirectory = String(file.name || "").endsWith("/");
    return {
      name: isDirectory ? String(file.name).replace(/\/+$/, "") : String(file.name || "file"),
      dataBytes: dataBytes,
      isDirectory: isDirectory,
      modified: typeof file.modified === "number" && file.modified > 0 ? file.modified : Date.now(),
    };
  });
  const packedFiles = entries.filter((entry) => !entry.isDirectory && entry.dataBytes.byteLength > 0);
  let uncompressed = new Uint8Array(0);
  if (packedFiles.length) {
    let total = 0;
    for (const entry of packedFiles) total += entry.dataBytes.byteLength;
    uncompressed = new Uint8Array(total);
    let cursor = 0;
    for (const entry of packedFiles) {
      uncompressed.set(entry.dataBytes, cursor);
      cursor += entry.dataBytes.byteLength;
    }
  }
  const packed = packedFiles.length ? await sevenDeflateRaw(uncompressed) : new Uint8Array(0);
  const header = [];
  sevenPushByte(header, 0x01);
  if (packedFiles.length) {
    sevenPushByte(header, 0x04);
    sevenPushByte(header, 0x06);
    sevenPushUint64(header, 0);
    sevenPushUint64(header, 1);
    sevenPushByte(header, 0x09);
    sevenPushUint64(header, packed.byteLength);
    sevenPushByte(header, 0x00);
    sevenPushByte(header, 0x07);
    sevenPushByte(header, 0x0b);
    sevenPushUint64(header, 1);
    sevenPushByte(header, 0x00);
    sevenPushUint64(header, 1);
    sevenPushByte(header, 0x03);
    sevenPushBytes(header, [0x04, 0x01, 0x08]);
    sevenPushByte(header, 0x0c);
    sevenPushUint64(header, uncompressed.byteLength);
    sevenPushByte(header, 0x00);
    sevenPushByte(header, 0x08);
    if (packedFiles.length > 1) {
      sevenPushByte(header, 0x0d);
      sevenPushUint64(header, packedFiles.length);
      sevenPushByte(header, 0x09);
      for (let index = 0; index < packedFiles.length - 1; index++) {
        sevenPushUint64(header, packedFiles[index].dataBytes.byteLength);
      }
    }
    sevenPushByte(header, 0x0a);
    sevenPushBooleanBits(header, packedFiles.map(() => true), true);
    for (const entry of packedFiles) sevenPushUint32(header, sevenCrc32(entry.dataBytes));
    sevenPushByte(header, 0x00);
    sevenPushByte(header, 0x00);
  }
  sevenPushByte(header, 0x05);
  sevenPushUint64(header, entries.length);
  const emptyStream = entries.map((entry) => entry.isDirectory || entry.dataBytes.byteLength === 0);
  if (emptyStream.some(Boolean)) {
    sevenPushByte(header, 0x0e);
    sevenPushUint64(header, Math.ceil(entries.length / 8));
    sevenPushBooleanBits(header, emptyStream, false);
    // Directories are empty streams that are not empty files. The empty-file
    // vector only covers the empty streams, in the same order.
    const emptyFileFlags = [];
    for (const entry of entries) {
      if (!(entry.isDirectory || entry.dataBytes.byteLength === 0)) continue;
      emptyFileFlags.push(!entry.isDirectory && entry.dataBytes.byteLength === 0);
    }
    if (emptyFileFlags.some(Boolean)) {
      sevenPushByte(header, 0x0f);
      sevenPushUint64(header, Math.ceil(emptyFileFlags.length / 8));
      sevenPushBooleanBits(header, emptyFileFlags, false);
    }
  }
  let nameSize = 1;
  for (const entry of entries) nameSize += entry.name.length * 2 + 2;
  sevenPushByte(header, 0x11);
  sevenPushUint64(header, nameSize);
  sevenPushByte(header, 0x00);
  for (const entry of entries) sevenPushUtf16Name(header, entry.name);
  sevenPushByte(header, 0x14);
  sevenPushUint64(header, entries.length * 8 + 2);
  sevenPushBooleanBits(header, entries.map(() => true), true);
  sevenPushByte(header, 0x00);
  for (const entry of entries) sevenPushRealUint64(header, sevenFileTime(entry.modified));
  sevenPushByte(header, 0x15);
  sevenPushUint64(header, entries.length * 4 + 2);
  sevenPushBooleanBits(header, entries.map(() => true), true);
  sevenPushByte(header, 0x00);
  for (const entry of entries) sevenPushUint32(header, entry.isDirectory ? 0x10 : 0x20);
  sevenPushByte(header, 0x00);
  sevenPushByte(header, 0x00);
  const headerBytes = Uint8Array.from(header);
  const startBody = [];
  sevenPushRealUint64(startBody, packed.byteLength);
  sevenPushRealUint64(startBody, headerBytes.byteLength);
  sevenPushUint32(startBody, sevenCrc32(headerBytes));
  const signature = [];
  sevenPushBytes(signature, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);
  sevenPushByte(signature, 0x00);
  sevenPushByte(signature, 0x04);
  sevenPushUint32(signature, sevenCrc32(Uint8Array.from(startBody)));
  sevenPushBytes(signature, startBody);
  const archive = new Uint8Array(signature.length + packed.byteLength + headerBytes.byteLength);
  archive.set(Uint8Array.from(signature), 0);
  archive.set(packed, signature.length);
  archive.set(headerBytes, signature.length + packed.byteLength);
  return archive;
}

function sevenReadUint64(bytes, offset) {
  const first = bytes[offset];
  if (first < 0x80) return { value: first, offset: offset + 1 };
  if (first === 0xff) {
    const wide = sevenReadRealUint64(bytes, offset + 1);
    return { value: Number(wide.value), offset: wide.offset };
  }
  let extra = 0;
  let mask = 0x80;
  while (extra < 8 && (first & mask) !== 0) {
    extra += 1;
    mask >>= 1;
  }
  const count = first === 0xfe ? 7 : extra;
  let value = 0n;
  for (let index = 0; index < count; index++) {
    value += bigIntegerConstructor(bytes[offset + 1 + index]) << bigIntegerConstructor(8 * index);
  }
  if (first < 0xfe) {
    const high = bigIntegerConstructor(first & (mask - 1));
    value += high << bigIntegerConstructor(8 * count);
  }
  return { value: Number(value), offset: offset + 1 + count };
}

function sevenReadRealUint64(bytes, offset) {
  let value = 0n;
  for (let index = 0; index < 8; index++) value += bigIntegerConstructor(bytes[offset + index]) << bigIntegerConstructor(8 * index);
  return { value: value, offset: offset + 8 };
}

function sevenReadBoolean(bytes, offset, count, checkAll) {
  let cursor = offset;
  if (checkAll) {
    if (bytes[cursor] !== 0) return { flags: Array(count).fill(true), offset: cursor + 1 };
    cursor += 1;
  }
  const flags = [];
  let bits = 0;
  let mask = 0;
  for (let index = 0; index < count; index++) {
    if (mask === 0) {
      bits = bytes[cursor];
      cursor += 1;
      mask = 0x80;
    }
    flags.push((bits & mask) !== 0);
    mask >>= 1;
  }
  return { flags: flags, offset: cursor };
}

function sevenReadUtf16(bytes, offset) {
  let cursor = offset;
  let text = "";
  while (cursor + 1 < bytes.length) {
    const unit = bytes[cursor] | (bytes[cursor + 1] << 8);
    cursor += 2;
    if (unit === 0) break;
    text += String.fromCharCode(unit);
  }
  return { text: text, offset: cursor };
}

async function sevenInflateRaw(bytes) {
  const stream = new window.DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const chunks = [];
  const reading = (async () => {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
    }
  })();
  await writer.write(bytes);
  await writer.close();
  await reading;
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const plain = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    plain.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return plain;
}

async function exporterRead7z(bytes) {
  if (!bytes || bytes[0] !== 0x37 || bytes[1] !== 0x7a) throw new Error("not a 7z archive");
  const headerOffsetField = sevenReadRealUint64(bytes, 12);
  const headerSizeField = sevenReadRealUint64(bytes, headerOffsetField.offset);
  const headerOffset = 32 + Number(headerOffsetField.value);
  const headerSize = Number(headerSizeField.value);
  const header = bytes.subarray(headerOffset, headerOffset + headerSize);
  let at = 0;
  if (header[at] !== 0x01) throw new Error("unsupported 7z header");
  at += 1;
  let packSize = 0;
  let unpackSize = 0;
  let substreamSizes = [];
  if (header[at] === 0x04) {
    at += 1;
    if (header[at] !== 0x06) throw new Error("packed stream is missing");
    at += 1;
    at = sevenReadUint64(header, at).offset;
    at = sevenReadUint64(header, at).offset;
    if (header[at] !== 0x09) throw new Error("pack size is missing");
    at += 1;
    const packedField = sevenReadUint64(header, at);
    at = packedField.offset;
    packSize = packedField.value;
    if (header[at] !== 0x00) throw new Error("pack info did not end");
    at += 1;
    if (header[at] !== 0x07 || header[at + 1] !== 0x0b) throw new Error("folder info is missing");
    at += 2;
    at = sevenReadUint64(header, at).offset;
    at += 1;
    at = sevenReadUint64(header, at).offset;
    const flag = header[at];
    at += 1;
    const method = Array.from(header.subarray(at, at + (flag & 0x0f)));
    at += flag & 0x0f;
    if (method.join(",") !== "4,1,8") throw new Error("only deflate 7z archives from this exporter can be read back");
    if (header[at] !== 0x0c) throw new Error("unpack size is missing");
    at += 1;
    const unpackedField = sevenReadUint64(header, at);
    at = unpackedField.offset;
    unpackSize = unpackedField.value;
    if (header[at] !== 0x00) throw new Error("unpack info did not end");
    at += 1;
    if (header[at] !== 0x08) throw new Error("substream info is missing");
    at += 1;
    let streamCount = 1;
    if (header[at] === 0x0d) {
      at += 1;
      const countField = sevenReadUint64(header, at);
      at = countField.offset;
      streamCount = countField.value;
    }
    if (header[at] === 0x09) {
      at += 1;
      let known = 0;
      for (let index = 0; index < streamCount - 1; index++) {
        const sizeField = sevenReadUint64(header, at);
        at = sizeField.offset;
        substreamSizes.push(sizeField.value);
        known += sizeField.value;
      }
      substreamSizes.push(unpackSize - known);
    } else {
      substreamSizes.push(unpackSize);
    }
    if (header[at] === 0x0a) {
      at += 1;
      const defined = sevenReadBoolean(header, at, streamCount, true);
      at = defined.offset + streamCount * 4;
    }
    if (header[at] !== 0x00 || header[at + 1] !== 0x00) throw new Error("streams info did not end");
    at += 2;
  }
  if (header[at] !== 0x05) throw new Error("file list is missing");
  at += 1;
  const fileCountField = sevenReadUint64(header, at);
  at = fileCountField.offset;
  const fileCount = fileCountField.value;
  let emptyStream = Array(fileCount).fill(false);
  if (header[at] === 0x0e) {
    at += 1;
    at = sevenReadUint64(header, at).offset;
    const flags = sevenReadBoolean(header, at, fileCount, false);
    at = flags.offset;
    emptyStream = flags.flags;
    if (header[at] === 0x0f) {
      at += 1;
      at = sevenReadUint64(header, at).offset;
      const emptyCount = emptyStream.filter(Boolean).length;
      at = sevenReadBoolean(header, at, emptyCount, false).offset;
    }
  }
  if (header[at] !== 0x11) throw new Error("names are missing");
  at += 1;
  at = sevenReadUint64(header, at).offset;
  at += 1;
  const names = [];
  for (let index = 0; index < fileCount; index++) {
    const name = sevenReadUtf16(header, at);
    at = name.offset;
    names.push(name.text);
  }
  const plain = packSize ? await sevenInflateRaw(bytes.subarray(32, 32 + packSize)) : new Uint8Array(0);
  if (plain.byteLength !== unpackSize) throw new Error("inflated size does not match the archive");
  const entries = [];
  let dataCursor = 0;
  let streamIndex = 0;
  for (let index = 0; index < names.length; index++) {
    if (emptyStream[index]) {
      entries.push({ name: names[index], bytes: new Uint8Array(0) });
      continue;
    }
    const size = substreamSizes[streamIndex];
    streamIndex += 1;
    entries.push({ name: names[index], bytes: plain.subarray(dataCursor, dataCursor + size) });
    dataCursor += size;
  }
  return entries;
}


  const ChatExporter = {
    _currentChatData: null, // Store the last extracted chat data
    _selectedMessageIds: new Set(), // Store IDs of selected messages for export

    /**
     * Extracts chat data from ChatGPT's DOM structure.
     * @param {Document} doc - The Document object.
     * @returns {object|null} The standardized chat data, or null.
     */
    extractChatGPTChatData(doc) {
      const root = doc || document;
      let nodes = [...root.querySelectorAll("[data-chatgpt-search-unit-key]")];
      if (!nodes.length) nodes = [...root.querySelectorAll(CHATGPT_ARTICLE_SELECTOR)];
      if (!nodes.length) {
        return this._chatgptFullChatKey === this.chatgptLocationKey() ? this._chatgptFullChat : null;
      }

      const title = (root.title || DEFAULT_CHAT_TITLE).replace(CHATGPT_TITLE_REPLACE_TEXT, "").trim() || DEFAULT_CHAT_TITLE;
      const messages = [];
      let chatIndex = 1;
      nodes.forEach((node) => {
        const unit = node.getAttribute("data-chatgpt-search-unit-key") || "";
        const roleNode = node.querySelector("[data-conversation-role]");
        const role = (roleNode && roleNode.getAttribute("data-conversation-role")) || (unit.endsWith(":user") ? "user" : (unit.endsWith(":assistant") ? "assistant" : ""));
        const turnType = node.getAttribute("data-turn") || "";
        const header = (node.querySelector(CHATGPT_HEADER_SELECTOR) || {}).textContent || "";
        const isUser = role === "user" || turnType === "user" || header.toLowerCase().indexOf(CHATGPT_USER_MESSAGE_INDICATOR) >= 0;
        const author = isUser ? "user" : "ai";
        const contentTarget = isUser
          ? node.querySelector("[data-user-message-bubble], .whitespace-pre-wrap")
          : node.querySelector("[data-markdown-text-style='assistant-message'], .markdown, .whitespace-pre-wrap");
        const contentHtml = contentTarget || node;
        const contentText = (contentHtml.innerText || "").trim();
        if (!contentText) return;
        const responseId = this.chatgptNodeId(node);
        messages.push({
          id: author + "-" + chatIndex + "-" + (responseId || messages.length),
          responseId: responseId,
          author: author,
          contentHtml: contentHtml,
          contentText: contentText,
          thinking: "",
          modelMode: "",
          uploads: [],
          timestamp: new Date(),
          originalIndex: chatIndex,
        });
        if (!isUser) chatIndex += 1;
      });
      if (!messages.length) {
        return this._chatgptFullChatKey === this.chatgptLocationKey() ? this._chatgptFullChat : null;
      }
      const parsed = Utils.parseChatTitleAndTags(title);
      return this.chatgptRememberDom({
        _raw_title: title,
        _source: "dom",
        title: parsed.title || DEFAULT_CHAT_TITLE,
        tags: parsed.tags,
        author: CURRENT_PLATFORM,
        messages: messages,
        messageCount: messages.filter((message) => message.author === "user").length,
        exportedAt: new Date(),
        exporterVersion: EXPORTER_VERSION,
        threadUrl: Utils.getCleanUrl(),
      });
    },

    chatgptNodeId(node) {
      const raw = (node && (node.getAttribute("data-chatgpt-search-message-ids") || node.getAttribute("data-message-id"))) || "";
      const match = String(raw).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      return match ? match[0] : "";
    },

    chatgptCatalog() {
      const entries = [];
      let store;
      try {
        store = localStorage;
      } catch (error) {
        return entries;
      }
      for (let index = 0; index < store.length; index++) {
        const key = store.key(index) || "";
        if (!/\/models$/.test(key)) continue;
        let parsed = null;
        try {
          parsed = JSON.parse(store.getItem(key) || "null");
        } catch (error) {
          parsed = null;
        }
        const categories = parsed && parsed.value && parsed.value.categories;
        if (!Array.isArray(categories)) continue;
        categories.forEach((category) => {
          const id = category && category.defaultModel;
          if (!id || entries.some((entry) => entry.id === id)) return;
          entries.push({
            id: String(id),
            name: String(category.label || id),
            version: String(category.shortLabel || category.modelVersion || ""),
            lane: String(category.modelLane || ""),
            description: String(category.description || category.tagline || ""),
            legacy: Boolean(category.subcategory),
          });
        });
      }
      return entries;
    },

    chatgptWords(text) {
      return String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
    },

    chatgptLabelScore(buttonText, entry) {
      const button = this.chatgptWords(buttonText);
      if (!button.length) return 0;
      const hay = this.chatgptWords([entry.name, entry.lane].join(" "));
      const matched = button.every((word) => hay.some((part) => part === word || (word.length >= 4 && part.startsWith(word))));
      return matched ? button.length : 0;
    },

    chatgptComposerModel() {
      const catalog = this.chatgptCatalog();
      if (!catalog.length) return null;
      const root = document.querySelector("[data-composer-trailing-controls]");
      if (!root) return null;
      const shown = [...root.querySelectorAll("button")].map((button) => ({
        pressed: button.getAttribute("aria-pressed") === "true",
        toggle: button.hasAttribute("aria-pressed"),
        text: (button.innerText || "").replace(/\s+/g, " ").trim(),
      })).filter((button) => button.text);
      const exact = shown.find((button) => !button.toggle && catalog.some((entry) => {
        const text = button.text.toLowerCase();
        return text === entry.name.toLowerCase() || (entry.version && text === entry.version.toLowerCase());
      }));
      if (exact) {
        const text = exact.text.toLowerCase();
        return catalog.find((entry) => text === entry.name.toLowerCase() || (entry.version && text === entry.version.toLowerCase())) || null;
      }
      const pressed = shown.filter((button) => button.pressed);
      let best = null;
      let bestScore = 0;
      pressed.forEach((button) => {
        catalog.forEach((entry) => {
          const score = this.chatgptLabelScore(button.text, entry);
          if (score > bestScore) {
            best = entry;
            bestScore = score;
          }
        });
      });
      if (best) return best;
      const avoided = new Set();
      shown.filter((button) => button.toggle).forEach((button) => {
        catalog.forEach((entry) => {
          if (this.chatgptLabelScore(button.text, entry) > 0) avoided.add(entry.id);
        });
      });
      const rest = catalog.filter((entry) => !avoided.has(entry.id) && !entry.legacy);
      return rest[0] || catalog.find((entry) => !avoided.has(entry.id)) || null;
    },

    chatgptNoteModel(messages) {
      const catalog = this.chatgptCatalog();
      const choice = this.chatgptComposerModel();
      this._chatgptSeenModel = this._chatgptSeenModel || new Map();
      (messages || []).forEach((msg) => {
        if (!msg || msg.author !== "ai") return;
        const known = catalog.find((entry) => entry.id === msg.modelMode);
        if (known) {
          msg.modelName = known.name;
          msg.modelVersion = known.version;
          return;
        }
        const key = msg.responseId || msg.id;
        if (key && choice && !this._chatgptSeenModel.has(key)) this._chatgptSeenModel.set(key, choice);
        const saved = key ? this._chatgptSeenModel.get(key) : null;
        if (saved && !msg.modelMode) {
          msg.modelMode = saved.id;
          msg.modelName = saved.name;
          msg.modelVersion = saved.version;
        }
      });
    },

    chatgptLocationKey() {
      return location.pathname;
    },

    chatgptChatId() {
      const match = location.pathname.match(/\/(?:c|share)\/([0-9a-f-]{36})/i);
      return match ? match[1] : "";
    },

    async chatgptRequestJson(path) {
      const response = await fetch(path, {
        credentials: "include",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) return null;
      const type = response.headers.get("content-type") || "";
      if (type.indexOf("json") === -1) return null;
      return response.json();
    },

    chatgptBranch(data) {
      const mapping = (data && data.mapping) || (data && data.conversation && data.conversation.mapping);
      if (!mapping) return [];
      let id = data.current_node || data.currentNode || (data.conversation && data.conversation.current_node) || "";
      if (!id) {
        const ends = Object.keys(mapping).filter((key) => {
          const node = mapping[key];
          return node && (!node.children || !node.children.length);
        });
        id = ends[0] || "";
      }
      const chain = [];
      const guard = new Set();
      while (id && mapping[id] && !guard.has(id)) {
        guard.add(id);
        chain.push(mapping[id]);
        id = mapping[id].parent || "";
      }
      return chain.reverse();
    },

    chatgptParts(message) {
      const content = (message && message.content) || {};
      const kind = String(content.content_type || "").toLowerCase();
      const texts = [];
      const thoughts = [];
      const pushText = (value) => {
        const text = String(value || "").trim();
        if (text) texts.push(text);
      };
      const pushThought = (value) => {
        const text = String(value || "").trim();
        if (text && thoughts.indexOf(text) < 0) thoughts.push(text);
      };
      const parts = Array.isArray(content.parts) ? content.parts : [];
      parts.forEach((part) => {
        if (typeof part === "string") {
          if (kind === "thoughts" || kind === "reasoning_recap") pushThought(part);
          else pushText(part);
          return;
        }
        if (!part || typeof part !== "object") return;
        const partKind = String(part.content_type || part.type || "").toLowerCase();
        if (partKind === "thoughts" || partKind === "reasoning" || partKind === "reasoning_recap") {
          pushThought(part.text || part.summary || part.content);
          return;
        }
        if (typeof part.text === "string") pushText(part.text);
      });
      return { text: texts.join("\n\n"), thinking: thoughts.join("\n\n") };
    },

    chatgptChatFromApi(data) {
      const records = this.chatgptBranch(data);
      if (!records.length) return null;
      const messages = [];
      let chatIndex = 1;
      records.forEach((node) => {
        const message = node && node.message;
        if (!message) return;
        const role = String((message.author && message.author.role) || "").toLowerCase();
        const author = role === "user" ? "user" : (role === "assistant" ? "ai" : "");
        if (!author) return;
        const parts = this.chatgptParts(message);
        if (!parts.text && !parts.thinking) return;
        const responseId = String(message.id || node.id || "");
        const metadata = message.metadata || {};
        const uploads = [];
        [].concat(metadata.attachments || []).forEach((file) => {
          if (!file || !file.name) return;
          uploads.push({
            name: String(file.name),
            size: Number(file.size || 0) || 0,
            mediaType: String(file.mime_type || file.mimeType || ""),
          });
        });
        messages.push({
          id: author + "-" + chatIndex + "-" + (responseId || messages.length),
          responseId: responseId,
          author: author,
          contentHtml: null,
          contentMarkdown: parts.text,
          contentText: parts.text,
          thinking: author === "ai" ? parts.thinking : "",
          modelMode: author === "ai" ? String(metadata.model_slug || metadata.resolved_model_slug || "") : "",
          uploads: uploads,
          timestamp: message.create_time ? new Date(message.create_time * 1000) : new Date(),
          originalIndex: chatIndex,
        });
        if (author === "ai") chatIndex += 1;
      });
      if (!messages.length) return null;
      const rawTitle = String(data.title || document.title || DEFAULT_CHAT_TITLE).replace(CHATGPT_TITLE_REPLACE_TEXT, "").trim();
      const parsed = Utils.parseChatTitleAndTags(rawTitle);
      return {
        _raw_title: rawTitle,
        _source: "api",
        title: parsed.title || DEFAULT_CHAT_TITLE,
        tags: parsed.tags,
        author: CURRENT_PLATFORM,
        messages: messages,
        messageCount: messages.filter((message) => message.author === "user").length,
        exportedAt: new Date(),
        exporterVersion: EXPORTER_VERSION,
        threadUrl: Utils.getCleanUrl(),
      };
    },

    chatgptRememberDom(visible) {
      const key = this.chatgptLocationKey();
      if (!visible) return this._chatgptFullChatKey === key ? this._chatgptFullChat : null;
      if (this._chatgptFullChat && this._chatgptFullChatKey === key && this._chatgptFullChat._source === "api") {
        this.scheduleChatGPTFullLoad();
        return this._chatgptFullChat;
      }
      const previous = this._chatgptFullChatKey === key && this._chatgptFullChat ? this._chatgptFullChat.messages : [];
      const messages = this.claudeSpliceWindow(previous, visible.messages);
      this.chatgptNoteModel(messages);
      this._chatgptFullChat = Object.assign({}, visible, {
        messages: messages,
        messageCount: messages.filter((message) => message.author === "user").length,
        _source: "dom",
      });
      this._chatgptFullChatKey = key;
      this.scheduleChatGPTFullLoad();
      return this._chatgptFullChat;
    },

    chatgptCacheCoversDom() {
      if (!this._chatgptFullChat || this._chatgptFullChat._source !== "api") return false;
      if (this._chatgptFullChatKey !== this.chatgptLocationKey()) return false;
      const known = new Set(this._chatgptFullChat.messages.map((msg) => msg.responseId).filter(Boolean));
      const visibleIds = [...document.querySelectorAll("[data-chatgpt-search-unit-key], " + CHATGPT_ARTICLE_SELECTOR)]
        .map((node) => this.chatgptNodeId(node))
        .filter(Boolean);
      if (!visibleIds.length) return true;
      const hits = visibleIds.filter((id) => known.has(id)).length;
      if (!hits && known.size) return true;
      return hits === visibleIds.length;
    },

    async fetchChatGPTChatFromApi() {
      const id = this.chatgptChatId();
      if (!id) return null;
      const share = /\/share\//.test(location.pathname);
      const path = share
        ? "/backend-api/share/" + encodeURIComponent(id)
        : "/backend-api/conversation/" + encodeURIComponent(id);
      const data = await this.chatgptRequestJson(path);
      return data ? this.chatgptChatFromApi(data) : null;
    },

    _chatgptFullChat: null,
    _chatgptFullChatKey: null,
    _chatgptLoadPromise: null,
    _chatgptLoadKey: null,
    _chatgptRefreshTimer: null,

    scheduleChatGPTFullLoad() {
      if (CURRENT_PLATFORM !== CHATGPT) return;
      if (this.chatgptCacheCoversDom()) return;
      clearTimeout(this._chatgptRefreshTimer);
      this._chatgptRefreshTimer = setTimeout(() => {
        this.ensureChatGPTChat({ force: false });
      }, 700);
    },

    async ensureChatGPTChat({ force = false } = {}) {
      const key = this.chatgptLocationKey();
      if (!force && this.chatgptCacheCoversDom()) return this._chatgptFullChat;
      if (this._chatgptLoadPromise && this._chatgptLoadKey === key) return this._chatgptLoadPromise;
      const run = (async () => {
        let data = null;
        try {
          data = await this.fetchChatGPTChatFromApi();
        } catch (error) {
          console.warn("ChatGPT full-thread API failed. Keeping the messages that scrolled into view.", error);
        }
        if (data && data.messages && data.messages.length) {
          this.chatgptNoteModel(data.messages);
          this._chatgptFullChat = data;
          this._chatgptFullChatKey = key;
          UIManager.generateOutlineContent();
          if (UIManager.renderPriorExports) UIManager.renderPriorExports();
        }
        return this._chatgptFullChatKey === key ? this._chatgptFullChat : null;
      })();
      this._chatgptLoadKey = key;
      this._chatgptLoadPromise = run;
      try {
        return await run;
      } finally {
        if (this._chatgptLoadPromise === run) this._chatgptLoadPromise = null;
      }
    },

    /**
     * Extracts chat data from Claude's DOM structure.
     * @param {Document} doc - The Document object.
     * @returns {object|null} The standardized chat data, or null.
     */
    claudeNodeId(node) {
      if (!node) return "";
      const turn = node.getAttribute("data-turn-key") || "";
      if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(turn)) return turn;
      let scope = node;
      for (let depth = 0; depth < 6 && scope; depth++) {
        const id = scope.id || "";
        const match = id.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
        if (match) return match[0];
        scope = scope.parentElement;
      }
      return "";
    },

    claudeModelLabel(root) {
      const trigger = root.querySelector("[data-testid='model-selector-dropdown']");
      const label = trigger ? trigger.getAttribute("aria-label") || trigger.textContent || "" : "";
      const match = String(label).match(/Model:\s*(.+)/i);
      return (match ? match[1] : label).replace(/\s+/g, " ").trim();
    },

    claudeUploads(node) {
      let scope = node;
      for (let depth = 0; depth < 8 && scope && scope.parentElement; depth++) {
        const parent = scope.parentElement;
        if (parent.querySelector("[data-testid='assistant-message']")) break;
        if (parent.querySelectorAll("[data-testid='user-message']").length > 1) break;
        scope = parent;
      }
      const uploads = [];
      const seen = new Set();
      scope.querySelectorAll("[data-testid='file-thumbnail']").forEach((tile) => {
        const titled = tile.querySelector("[title]");
        const name = ((titled && titled.getAttribute("title")) || tile.getAttribute("title") || "").trim();
        if (!name || seen.has(name)) return;
        seen.add(name);
        uploads.push({ name: name, size: 0, mediaType: "" });
      });
      return uploads;
    },

    extractClaudeChatData(doc) {
      const root = doc || document;
      const messageItems = [...root.querySelectorAll(CLAUDE_MESSAGE_SELECTOR)];
      if (messageItems.length === 0) return null;

      const messages = [];
      let chatIndex = 1;
      const rawTitle = root.title || DEFAULT_CHAT_TITLE;
      const chatTitle = rawTitle.replace(/\s[-|]\sClaude$/, "").trim();
      const modelLabel = this.claudeModelLabel(root);

      messageItems.forEach((item) => {
        const isUser = item.matches(CLAUDE_USER_MESSAGE_SELECTOR);
        const author = isUser ? "user" : "ai";
        const responseId = this.claudeNodeId(item);
        let messageContentHtml = null;
        let messageContentText = "";
        let thinking = "";
        let uploads = [];

        if (isUser) {
          messageContentHtml = item;
          messageContentText = (item.innerText || "").trim();
          uploads = this.claudeUploads(item);
        } else {
          const thoughts = [];
          const pushThought = (value) => {
            const line = String(value || "").trim();
            if (line && thoughts.indexOf(line) < 0) thoughts.push(line);
          };
          item.querySelectorAll("[data-cds-row-title], [data-cds='TurnStatusStep'] .standard-markdown").forEach((node) => {
            if (node.closest && !node.closest("[data-cds='TurnStatus'], [data-cds='TurnStatusStep']")) return;
            const fromTitle = node.getAttribute && node.getAttribute("data-cds-row-title");
            const line = String(fromTitle || node.innerText || "").replace(/\s+/g, " ").trim();
            if (!line || thoughts[thoughts.length - 1] === line) return;
            thoughts.push(line);
          });
          if (!thoughts.length) {
            item.querySelectorAll("[data-cds='TurnStatus']").forEach((status) => {
              const label = status.querySelector("[id$='-label']");
              const line = ((label ? label.innerText : status.innerText) || "").replace(/\s+/g, " ").trim();
              pushThought(line);
            });
          }
          thinking = thoughts.join("\n\n");
          const holder = root.createElement ? root.createElement("div") : document.createElement("div");
          item.querySelectorAll(".standard-markdown").forEach((block) => {
            if (block.closest && block.closest("[data-cds='TurnStatusStep'], [data-cds='TurnStatus']")) return;
            holder.appendChild(block.cloneNode(true));
          });
          messageContentHtml = holder;
          messageContentText = (holder.innerText || "").trim();
        }

        if (!messageContentText && !thinking) return;
        messages.push({
          id: `${author}-${chatIndex}-${responseId || messages.length}`,
          responseId: responseId,
          author: author,
          contentHtml: messageContentHtml,
          contentText: messageContentText,
          thinking: thinking,
          modelMode: author === "ai" ? modelLabel : "",
          uploads: uploads,
          timestamp: new Date(),
          originalIndex: chatIndex,
        });
        if (!isUser) chatIndex++;
      });

      if (!messages.length) {
        return this._claudeFullChatKey === this.claudeLocationKey() ? this._claudeFullChat : null;
      }
      const parsed = Utils.parseChatTitleAndTags(chatTitle);
      return this.claudeRememberDom({
        _raw_title: chatTitle,
        _source: "dom",
        title: parsed.title || DEFAULT_CHAT_TITLE,
        tags: parsed.tags,
        author: CURRENT_PLATFORM,
        messages: messages,
        messageCount: messages.filter((message) => message.author === "user").length,
        exportedAt: new Date(),
        exporterVersion: EXPORTER_VERSION,
        threadUrl: Utils.getCleanUrl(),
      });
    },

    claudeLocationKey() {
      return location.pathname;
    },

    claudeChatId() {
      const match = location.pathname.match(/\/(?:chat|share)\/([0-9a-f-]{36})/i);
      return match ? match[1] : "";
    },

    claudeOrgId() {
      try {
        const history = JSON.parse(sessionStorage.getItem("history-organizations") || "null");
        if (history && history.current) return history.current;
      } catch (error) {}
      try {
        const stored = localStorage.getItem("spa:codeOnboardingNonRavenOrg") || "";
        if (/^[0-9a-f-]{36}$/i.test(stored)) return stored;
      } catch (error) {}
      const html = document.documentElement ? document.documentElement.innerHTML : "";
      const found = html.match(/\/api\/organizations\/([0-9a-f-]{36})\//i);
      return found ? found[1] : "";
    },

    async claudeRequestJson(path) {
      const response = await fetch(path, {
        credentials: "include",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) return null;
      const type = response.headers.get("content-type") || "";
      if (type.indexOf("json") === -1) return null;
      return response.json();
    },

    claudeMessageRecords(data) {
      if (!data || typeof data !== "object") return [];
      if (Array.isArray(data.chat_messages)) return data.chat_messages;
      if (Array.isArray(data.messages)) return data.messages;
      if (data.chat && Array.isArray(data.chat.chat_messages)) return data.chat.chat_messages;
      if (data.conversation && Array.isArray(data.conversation.chat_messages)) return data.conversation.chat_messages;
      return [];
    },

    claudeCurrentBranch(data, list) {
      const byId = new Map();
      list.forEach((item) => {
        const id = item && (item.uuid || item.id || item.message_uuid);
        if (id) byId.set(id, item);
      });
      const leaf = data.current_leaf_message_uuid || data.current_leaf || data.leaf_message_uuid || "";
      if (!leaf || !byId.has(leaf)) return list;
      const chain = [];
      const guard = new Set();
      let node = byId.get(leaf);
      while (node) {
        const id = node.uuid || node.id || node.message_uuid;
        if (!id || guard.has(id)) break;
        guard.add(id);
        chain.push(node);
        const parent = node.parent_message_uuid || node.parent_uuid || node.parentId || "";
        node = parent ? byId.get(parent) : null;
      }
      return chain.reverse();
    },

    claudeParts(record) {
      const texts = [];
      const thoughts = [];
      const toolCalls = [];
      const pending = new Map();
      const pushText = (value) => {
        const text = String(value || "").trim();
        if (text) texts.push(text);
      };
      const pushThought = (value) => {
        const text = String(value || "").replace(/\s+/g, " ").trim();
        if (text && thoughts.indexOf(text) < 0) thoughts.push(text);
      };
      const blocks = Array.isArray(record && record.content) ? record.content : [];
      blocks.forEach((block) => {
        if (!block) return;
        if (typeof block === "string") {
          pushText(block);
          return;
        }
        const kind = String(block.type || "").toLowerCase();
        if (kind === "thinking" || kind === "redacted_thinking" || kind === "reasoning") {
          pushThought(block.thinking || block.text || block.reasoning);
          return;
        }
        if (kind === "tool_use" || kind === "server_tool_use") {
          const call = {
            id: String(block.id || ("call-" + (toolCalls.length + 1))),
            name: String(block.name || "tool"),
            arguments: block.input && typeof block.input === "object" ? block.input : {},
          };
          toolCalls.push(call);
          if (call.id) pending.set(call.id, call);
          return;
        }
        if (kind === "tool_result") {
          const id = String(block.tool_use_id || block.toolUseId || "");
          let text = "";
          if (typeof block.content === "string") text = block.content;
          else if (Array.isArray(block.content)) {
            text = block.content.map((part) => {
              if (!part) return "";
              if (typeof part === "string") return part;
              return part.text || part.content || "";
            }).filter(Boolean).join("\n");
          }
          const call = id ? pending.get(id) : null;
          if (call && text.trim()) call.result = text.trim();
          return;
        }
        if (typeof block.text === "string") pushText(block.text);
      });
      if (!texts.length && record && typeof record.text === "string") pushText(record.text);
      return { text: texts.join("\n\n"), thinking: thoughts.join("\n\n"), toolCalls: toolCalls };
    },

    claudeChatFromApi(data) {
      const records = this.claudeCurrentBranch(data, this.claudeMessageRecords(data));
      if (!records.length) return null;
      const messages = [];
      let chatIndex = 1;
      records.forEach((record) => {
        const sender = String(record.sender || record.role || "").toLowerCase();
        const author = sender === "human" || sender === "user" ? "user" : (sender === "assistant" ? "ai" : "");
        if (!author) return;
        const parts = this.claudeParts(record);
        if (!parts.text && !parts.thinking && !(parts.toolCalls && parts.toolCalls.length)) return;
        const responseId = String(record.uuid || record.id || record.message_uuid || "");
        const uploads = [];
        []
          .concat(record.attachments || [])
          .concat(record.files || [])
          .forEach((file) => {
            if (!file) return;
            const name = file.file_name || file.fileName || file.name || "";
            if (!name) return;
            uploads.push({
              name: String(name),
              size: Number(file.file_size || file.size || 0) || 0,
              mediaType: String(file.file_type || file.fileType || file.media_type || ""),
            });
          });
        const recordMessage = {
          id: author + "-" + chatIndex + "-" + (responseId || messages.length),
          responseId: responseId,
          author: author,
          contentHtml: null,
          contentMarkdown: parts.text,
          contentText: parts.text,
          thinking: author === "ai" ? parts.thinking : "",
          modelMode: author === "ai" ? String(record.model || data.model || "") : "",
          uploads: uploads,
          timestamp: record.created_at ? new Date(record.created_at) : new Date(),
          originalIndex: chatIndex,
        };
        if (parts.toolCalls && parts.toolCalls.length) recordMessage.toolCalls = parts.toolCalls;
        messages.push(recordMessage);
        if (author === "ai") chatIndex += 1;
      });
      if (!messages.length) return null;
      const rawTitle = String(data.name || data.title || document.title || DEFAULT_CHAT_TITLE);
      const chatTitle = rawTitle.replace(/\s[-|]\sClaude$/, "").trim();
      const parsed = Utils.parseChatTitleAndTags(chatTitle);
      const label = this.claudeModelLabel(document);
      if (label) {
        messages.forEach((msg) => {
          if (msg.author === "ai") msg.modelMode = label;
        });
      }
      return {
        _raw_title: chatTitle,
        _source: "api",
        title: parsed.title || DEFAULT_CHAT_TITLE,
        tags: parsed.tags,
        author: CURRENT_PLATFORM,
        messages: messages,
        messageCount: messages.filter((message) => message.author === "user").length,
        exportedAt: new Date(),
        exporterVersion: EXPORTER_VERSION,
        threadUrl: Utils.getCleanUrl(),
      };
    },

    claudeSpliceWindow(stored, window) {
      const keyOf = (msg) => msg.responseId || msg.author + ":" + String(msg.contentText || "").slice(0, 80);
      const have = new Map();
      (stored || []).forEach((msg, index) => have.set(keyOf(msg), index));
      if (!stored || !stored.length) return (window || []).slice();
      let first = -1;
      let last = -1;
      (window || []).forEach((msg, index) => {
        if (!have.has(keyOf(msg))) return;
        if (first < 0) first = index;
        last = index;
      });
      if (first < 0) return stored.concat(window.filter((msg) => !have.has(keyOf(msg))));
      const start = have.get(keyOf(window[first]));
      const end = have.get(keyOf(window[last]));
      const before = stored.slice(0, Math.min(start, end));
      const after = stored.slice(Math.max(start, end) + 1);
      const pieces = before
        .concat(window.slice(0, first).filter((msg) => !have.has(keyOf(msg))))
        .concat(window.slice(first, last + 1))
        .concat(window.slice(last + 1).filter((msg) => !have.has(keyOf(msg))))
        .concat(after);
      const seen = new Set();
      const out = [];
      pieces.forEach((msg) => {
        const key = keyOf(msg);
        if (seen.has(key)) return;
        seen.add(key);
        out.push(msg);
      });
      return out;
    },

    claudeRememberDom(visible) {
      const key = this.claudeLocationKey();
      if (!visible) {
        return this._claudeFullChatKey === key ? this._claudeFullChat : null;
      }
      if (this._claudeFullChat && this._claudeFullChatKey === key && this._claudeFullChat._source === "api") {
        this.scheduleClaudeFullLoad();
        return this._claudeFullChat;
      }
      const previous = this._claudeFullChatKey === key && this._claudeFullChat ? this._claudeFullChat.messages : [];
      const messages = this.claudeSpliceWindow(previous, visible.messages);
      this._claudeFullChat = Object.assign({}, visible, {
        messages: messages,
        messageCount: messages.filter((message) => message.author === "user").length,
        _source: "dom",
      });
      this._claudeFullChatKey = key;
      this.scheduleClaudeFullLoad();
      return this._claudeFullChat;
    },

    claudeCacheCoversDom() {
      if (!this._claudeFullChat || this._claudeFullChat._source !== "api") return false;
      if (this._claudeFullChatKey !== this.claudeLocationKey()) return false;
      const known = new Set(this._claudeFullChat.messages.map((msg) => msg.responseId).filter(Boolean));
      const visibleIds = [...document.querySelectorAll(CLAUDE_MESSAGE_SELECTOR)]
        .map((node) => this.claudeNodeId(node))
        .filter(Boolean);
      if (!visibleIds.length) return true;
      const hits = visibleIds.filter((id) => known.has(id)).length;
      if (!hits && known.size) return true;
      return hits === visibleIds.length;
    },

    async fetchClaudeChatFromApi() {
      const id = this.claudeChatId();
      if (!id) return null;
      if (/\/share\//.test(location.pathname)) {
        const shared = await this.claudeRequestJson("/api/share/" + encodeURIComponent(id));
        const built = shared && this.claudeChatFromApi(shared);
        if (built) return built;
      }
      const org = this.claudeOrgId();
      if (!org) return null;
      const data = await this.claudeRequestJson(
        "/api/organizations/" + encodeURIComponent(org) +
        "/chat_conversations/" + encodeURIComponent(id) +
        "?tree=True&rendering_mode=messages&render_all_tools=true"
      );
      return data ? this.claudeChatFromApi(data) : null;
    },

    _claudeFullChat: null,
    _claudeFullChatKey: null,
    _claudeLoadPromise: null,
    _claudeLoadKey: null,
    _claudeRefreshTimer: null,

    scheduleClaudeFullLoad() {
      if (CURRENT_PLATFORM !== CLAUDE) return;
      if (this.claudeCacheCoversDom()) return;
      clearTimeout(this._claudeRefreshTimer);
      this._claudeRefreshTimer = setTimeout(() => {
        this.ensureClaudeChat({ force: false });
      }, 700);
    },

    claudeApplyVisibleThoughts(chat) {
      if (!chat || !Array.isArray(chat.messages) || typeof document === "undefined") return chat;
      const byId = new Map();
      document.querySelectorAll("[data-testid='assistant-message']").forEach((node) => {
        const id = this.claudeNodeId(node);
        const thoughts = [];
        node.querySelectorAll("[data-cds-row-title], [data-cds='TurnStatusStep'] .standard-markdown").forEach((row) => {
          if (row.closest && !row.closest("[data-cds='TurnStatus'], [data-cds='TurnStatusStep']")) return;
          const fromTitle = row.getAttribute && row.getAttribute("data-cds-row-title");
          const line = String(fromTitle || row.innerText || "").replace(/\s+/g, " ").trim();
          if (!line || thoughts[thoughts.length - 1] === line) return;
          thoughts.push(line);
        });
        if (id && thoughts.length) byId.set(id, thoughts.join("\n\n"));
      });
      chat.messages.forEach((message) => {
        if (!message || message.author !== "ai") return;
        const visible = byId.get(message.responseId) || "";
        if (visible.length > (message.thinking || "").length) message.thinking = visible;
      });
      return chat;
    },

    async ensureClaudeChat({ force = false } = {}) {
      const key = this.claudeLocationKey();
      if (!force && this.claudeCacheCoversDom()) return this._claudeFullChat;
      if (this._claudeLoadPromise && this._claudeLoadKey === key) return this._claudeLoadPromise;
      const run = (async () => {
        let data = null;
        try {
          data = await this.fetchClaudeChatFromApi();
        } catch (error) {
          console.warn("Claude full-thread API failed. Keeping the messages that scrolled into view.", error);
        }
        if (data && data.messages && data.messages.length) {
          this.claudeApplyVisibleThoughts(data);
          this._claudeFullChat = data;
          this._claudeFullChatKey = key;
          UIManager.generateOutlineContent();
          if (UIManager.renderPriorExports) UIManager.renderPriorExports();
        }
        return this._claudeFullChatKey === key ? this._claudeFullChat : null;
      })();
      this._claudeLoadKey = key;
      this._claudeLoadPromise = run;
      try {
        return await run;
      } finally {
        if (this._claudeLoadPromise === run) this._claudeLoadPromise = null;
      }
    },

    /**
     * Extracts chat data from Copilot's DOM structure.
     * @param {Document} doc - The Document object.
     * @returns {object|null} The standardized chat data, or null.
     */
    extractCopilotChatData(doc) {
      const messageItems = [...doc.querySelectorAll(COPILOT_MESSAGE_SELECTOR)];
      if (messageItems.length === 0) return null;

      const messages = [];
      let chatIndex = 1;

      let rawTitle = "";
      const selected = doc.querySelector(
        '[role="option"][aria-selected="true"]'
      );
      if (selected) {
        rawTitle =
          selected.querySelector("p")?.textContent.trim() ||
          (selected.getAttribute("aria-label") || "")
            .split(",")
            .slice(1)
            .join(",")
            .trim();
      }
      if (!rawTitle) {
        rawTitle = (doc.title || "")
          .replace(/^\s*Microsoft[_\s-]*Copilot.*$/i, "")
          .replace(/\s*[-–|]\s*Copilot.*$/i, "")
          .trim();
      }
      if (!rawTitle) rawTitle = "Copilot Conversation";

      for (const item of messageItems) {
        const isUser = item.matches(COPILOT_USER_MESSAGE_SELECTOR);
        const author = isUser ? "user" : "ai";

        // Target the specific inner content wrappers based on the new DOM
        const messageContentElem = isUser
          ? item.querySelector('[data-content="user-message"]')
          : item.querySelector(".group\\/ai-message-item");

        if (!messageContentElem) continue;

        const messageId = `${author}-${chatIndex}-${Date.now()}-${Math.random()
          .toString(36)
          .substring(2, 9)}`;

        messages.push({
          id: messageId,
          author: author,
          contentHtml: isUser
            ? messageContentElem
            : messageContentElem.cloneNode(true),
          contentText: messageContentElem.innerText.trim(),
          timestamp: new Date(),
          originalIndex: chatIndex,
        });

        if (author === "ai") chatIndex++;
      }

      const _parsedTitle = Utils.parseChatTitleAndTags(rawTitle);

      return {
        _raw_title: rawTitle,
        title: _parsedTitle.title,
        tags: _parsedTitle.tags,
        author: COPILOT,
        messages: messages,
        messageCount: messages.filter((m) => m.author === "user").length,
        exportedAt: new Date(),
        exporterVersion: EXPORTER_VERSION,
        threadUrl: Utils.getCleanUrl(),
      };
    },

    /**
     * One Ask Brave round is a .tap-round: the question, the answer, and the
     * source cards. The left sidebar and the Copy / Try again row are not part
     * of the thread.
     */
    extractBraveAskChatData(doc) {
      const center = doc.querySelector(".ask-center-content") || doc.body;
      const rounds = [...center.querySelectorAll(".tap-round")];
      const messages = [];
      let chatIndex = 1;

      const pushMessage = (author, node, text, partial) => {
        const cleaned = String(text || "").replace(/\n{3,}/g, "\n\n").trim();
        if (!cleaned || !node) return;
        messages.push({
          id: (author === "user" ? "user-" : "ai-") + messages.length,
          author: author,
          contentHtml: node,
          contentText: cleaned,
          timestamp: new Date(),
          originalIndex: chatIndex,
          partial: partial === true,
        });
        if (author !== "user") chatIndex += 1;
      };

      const sourceList = (round) => {
        const list = doc.createElement("ul");
        const seen = new Set();
        let count = 0;
        round.querySelectorAll("a.enrichment-card-item").forEach((card) => {
          const href = card.getAttribute("href") || "";
          if (!href || seen.has(href)) return;
          seen.add(href);
          const titleNode = card.querySelector(".line-clamp-2");
          const siteNode = card.querySelector(".enrichment-card-site .text-ellipsis");
          const title = ((titleNode && titleNode.textContent) || "").trim();
          const site = ((siteNode && siteNode.textContent) || "").trim();
          const item = doc.createElement("li");
          const link = doc.createElement("a");
          link.href = href;
          link.textContent = title || site || href;
          item.appendChild(link);
          if (site && title) {
            item.appendChild(doc.createTextNode(" (" + site + ")"));
          }
          list.appendChild(item);
          count += 1;
        });
        if (!count) return null;
        const block = doc.createElement("div");
        const heading = doc.createElement("h2");
        heading.textContent = "Sources";
        block.appendChild(heading);
        block.appendChild(list);
        return block;
      };

      if (rounds.length) {
        for (const round of rounds) {
          const question = round.querySelector(".user-bubble-text");
          const questionText = question ? question.innerText : "";
          if (question && questionText.trim()) {
            pushMessage("user", question.cloneNode(true), questionText, false);
          }
          const answer = round.querySelector(".message.assistant.llm-output, .llm-output");
          if (!answer) continue;
          const answerClone = answer.cloneNode(true);
          answerClone
            .querySelectorAll("button, svg, .inline-citation")
            .forEach((node) => node.remove());
          const sources = sourceList(round);
          if (sources) answerClone.appendChild(sources);
          const stillStreaming = !round.classList.contains("is-complete");
          pushMessage("ai", answerClone, answerClone.innerText, stillStreaming);
        }
      } else {
        const turns = [...center.querySelectorAll(".user-bubble-text, .llm-output")];
        for (const node of turns) {
          const isUser = node.classList.contains("user-bubble-text");
          const clone = node.cloneNode(true);
          clone.querySelectorAll("button, svg").forEach((child) => child.remove());
          pushMessage(isUser ? "user" : "ai", clone, clone.innerText, false);
        }
      }

      if (!messages.length) return null;

      const firstQuestion = messages.find((message) => message.author === "user");
      let rawTitle = firstQuestion
        ? firstQuestion.contentText.replace(/\s+/g, " ").trim()
        : (doc.title || "").replace(/\s*[-|]\s*Ask Brave\s*$/i, "").trim();
      if (rawTitle.length > 80) rawTitle = rawTitle.slice(0, 80).trim();
      if (!rawTitle) rawTitle = "Ask Brave";
      const parsedTitle = Utils.parseChatTitleAndTags(rawTitle);
      const conversationId =
        new URLSearchParams(location.search || "").get("conversation") || "";

      return {
        _raw_title: rawTitle,
        title: parsedTitle.title,
        tags: parsedTitle.tags,
        author: BRAVE,
        messages: messages,
        messageCount: messages.filter((message) => message.author === "user").length,
        exportedAt: new Date(),
        exporterVersion: EXPORTER_VERSION,
        threadUrl: location.origin + location.pathname + location.search,
        conversationId: conversationId,
      };
    },

    /**
     * Extracts chat data from Gemini's DOM structure.
     * @param {Document} doc - The Document object.
     * @returns {object|null} The standardized chat data, or null.
     */
    extractGeminiChatData(doc) {
      const messageItems = [
        ...doc.querySelectorAll(GEMINI_MESSAGE_ITEM_SELECTOR),
      ];
      if (messageItems.length === 0) return null;

      let title = DEFAULT_CHAT_TITLE;

      // 1. Prioritize title from sidebar if available and not generic
      const sidebarActiveChatItem = doc.querySelector(
        GEMINI_SIDEBAR_ACTIVE_CHAT_SELECTOR
      );

      // 2. Fallback to topbar title
      const topbarActiveChatItem = doc.querySelector(
        GEMINI_TOPBAR_ACTIVE_CHAT_SELECTOR
      );

      if (sidebarActiveChatItem && sidebarActiveChatItem.textContent.trim()) {
        title = sidebarActiveChatItem.textContent.trim();
      } else if (
        topbarActiveChatItem &&
        topbarActiveChatItem.textContent.trim()
      ) {
        title = topbarActiveChatItem.textContent.trim();
      } else {
        title = doc.title;
      }

      // 3. Clean up the title for the filename
      // Remove the generic "Gemini - " prefix if present
      if (title.startsWith(GEMINI_TITLE_REPLACE_TEXT)) {
        title = title.replace(GEMINI_TITLE_REPLACE_TEXT, "").trim();
      }

      // 4. Specifically strip the configurable chat title prefix
      // This ensures the filename doesn't include the status mark/prefix
      const configuredPrefix = GM_getValue(
        GM_CONTROLS_CHAT_TITLE_PREFIX,
        DEFAULT_CHAT_TITLE_PREFIX
      );

      if (configuredPrefix && title.startsWith(configuredPrefix.trim())) {
        // Escape prefix for regex safety (handles characters like [, *, +, etc.)
        const escapedPrefix = configuredPrefix
          .trim()
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const prefixRegex = new RegExp(`^${escapedPrefix}\\s*`);
        title = title.replace(prefixRegex, "").trim();
      }

      const messages = [];
      let chatIndex = 1;

      for (const item /* @type {HTMLElement} */ of messageItems) {
        let author = "";
        let messageContentElem = null;

        const tagName = item.tagName.toLowerCase();

        if (tagName === "user-query") {
          author = "user";
          messageContentElem = item.querySelector("div.query-content");
        } else if (tagName === "model-response") {
          author = "ai";
          messageContentElem = item.querySelector("message-content");
        }

        if (!messageContentElem) continue;

        // Assign a unique ID to each message. This is crucial for selection.
        const messageId = `${author}-${chatIndex}-${Date.now()}-${Math.random()
          .toString(36)
          .substring(2, 9)}`;

        messages.push({
          id: messageId, // Unique ID
          author: author,
          contentHtml: messageContentElem, // Store the direct DOM Element
          contentText: messageContentElem.innerText
            .replace(/^you said\s+/i, "")
            .trim(),
          timestamp: new Date(),
          originalIndex: chatIndex, // Keep original index for outline
        });

        if (author === "ai") chatIndex++;
      }

      // Final fallback to the first user message if title is still default
      if (
        title === DEFAULT_CHAT_TITLE &&
        messages.length > 0 &&
        messages[0].author === "user"
      ) {
        const firstUserMessage = messages[0].contentText;
        const words = firstUserMessage
          .split(/\s+/)
          .filter((word) => word.length > 0);
        if (words.length > 0) {
          let generatedTitle = words.slice(0, 7).join(" ");
          generatedTitle = generatedTitle.replace(/[,.;:!?\-+]$/, "").trim();
          if (generatedTitle.length < 5 && words.length > 1) {
            generatedTitle = words
              .slice(0, Math.min(words.length, 10))
              .join(" ");
            generatedTitle = generatedTitle.replace(/[,.;:!?\-+]$/, "").trim();
          }
          title = generatedTitle || DEFAULT_CHAT_TITLE;
        }
      }

      const _parsedTitle = Utils.parseChatTitleAndTags(title);

      return {
        _raw_title: title,
        title: _parsedTitle.title,
        tags: _parsedTitle.tags,
        author: CURRENT_PLATFORM,
        messages: messages,
        messageCount: messages.filter((m) => m.author === "user").length, // Count user messages as questions
        exportedAt: new Date(),
        exporterVersion: EXPORTER_VERSION,
        threadUrl: Utils.getCleanUrl(),
      };
    },


    parseKimiTarget() {
      const path = location.pathname || "";
      const shareMatch = path.match(/\/share\/([^/?#]+)/);
      if (shareMatch) {
        return { kind: "share", id: decodeURIComponent(shareMatch[1]) };
      }
      const chatMatch = path.match(/\/chat\/([^/?#]+)/);
      if (!chatMatch) return null;
      const chatId = decodeURIComponent(chatMatch[1]);
      if (!chatId || chatId === "history") return null;
      return { kind: "chat", id: chatId };
    },

    kimiRequestHeaders() {
      const headers = {
        "content-type": "application/json",
        "connect-protocol-version": "1",
        "x-msh-platform": "web",
        "x-language": "en-US",
      };
      let accessToken = "";
      try {
        accessToken = localStorage.getItem("access_token") || "";
      } catch {
        accessToken = "";
      }
      if (accessToken) {
        headers.Authorization = "Bearer " + accessToken;
      }
      return headers;
    },

    async kimiPost(method, body) {
      const pageWindow = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
      const pageFetch = pageWindow.fetch.bind(pageWindow);
      let response = null;
      let responseText = "";
      try {
        response = await pageFetch(
          "https://www.kimi.ai/apiv2/kimi.gateway.chat.v1.ChatService/" + method,
          {
            method: "POST",
            credentials: "include",
            headers: this.kimiRequestHeaders(),
            body: JSON.stringify(body),
          }
        );
        responseText = await response.text();
      } catch (error) {
        this._kimiLastProbe = { method, error: String(error) };
        return null;
      }
      this._kimiLastProbe = {
        method,
        status: response.status,
        body: responseText.slice(0, 4000),
      };
      if (!response.ok) return null;
      try {
        return JSON.parse(responseText);
      } catch {
        return null;
      }
    },

    async fetchKimiShare(shareId) {
      return this.kimiPost("GetChatShare", { share_id: shareId });
    },

    async fetchKimiOwnChat(chatId) {
      const info = await this.kimiPost("GetChat", { chat_id: chatId });
      const messages = [];
      let pageToken = "";
      for (let page = 0; page < 50; page++) {
        const listed = await this.kimiPost("ListMessages", {
          chat_id: chatId,
          page_size: 100,
          page_token: pageToken,
        });
        if (!listed || !Array.isArray(listed.messages)) break;
        messages.push(...listed.messages);
        pageToken = listed.nextPageToken || listed.next_page_token || "";
        if (!pageToken) break;
      }
      if (!messages.length) return null;
      const chatInfo = (info && info.chat) || { name: document.title };
      return this.buildKimiChatFromMessages(chatInfo, messages);
    },

    kimiBlockText(block) {
      if (!block) return "";
      if (block.text && typeof block.text.content === "string") {
        return block.text.content.trim();
      }
      const fileName = block.file && block.file.meta && block.file.meta.name;
      if (fileName) return String(fileName).trim();
      return "";
    },

    buildKimiChatFromShare(payload) {
      const share = payload && payload.share;
      if (!share || !Array.isArray(share.messages)) return null;
      return this.buildKimiChatFromMessages(share.chat, share.messages);
    },

    orderKimiSourceMessages(sourceMessages) {
      const byId = new Map();
      for (const sourceMessage of sourceMessages) {
        if (sourceMessage && sourceMessage.id) {
          byId.set(sourceMessage.id, sourceMessage);
        }
      }

      const roots = sourceMessages.filter((sourceMessage) => {
        const parentId = sourceMessage && sourceMessage.parentId;
        return !parentId || !byId.has(parentId);
      });

      if (roots.length === 1 && roots[0] && roots[0].id) {
        const ordered = [];
        const seen = new Set();
        let current = roots[0];
        while (current && current.id && !seen.has(current.id)) {
          seen.add(current.id);
          ordered.push(current);
          let next = null;
          const childIds = Array.isArray(current.childrenMessageIds)
            ? current.childrenMessageIds
            : [];
          for (const childId of childIds) {
            if (byId.has(childId)) {
              next = byId.get(childId);
            }
          }
          if (!next) {
            const parentId = current.id;
            next =
              sourceMessages.find(
                (sourceMessage) => sourceMessage && sourceMessage.parentId === parentId
              ) || null;
          }
          current = next;
        }
        if (ordered.length === sourceMessages.length) {
          return ordered;
        }
      }

      const timed = sourceMessages.map((sourceMessage, index) => ({
        sourceMessage,
        index,
        time: sourceMessage && sourceMessage.createTime
          ? new Date(sourceMessage.createTime).getTime()
          : 0,
      }));
      const distinctTimes = new Set(timed.map((item) => item.time).filter(Boolean));
      if (distinctTimes.size > 1) {
        timed.sort((left, right) => left.time - right.time || left.index - right.index);
        return timed.map((item) => item.sourceMessage);
      }

      return sourceMessages;
    },

    buildKimiChatFromMessages(chatInfo, sourceMessages) {
      if (!Array.isArray(sourceMessages)) return null;

      const orderedMessages = this.orderKimiSourceMessages(sourceMessages);

      const messages = [];
      let chatIndex = 1;
      for (const sourceMessage of orderedMessages) {
        const role = String(sourceMessage.role || "").toLowerCase();
        let author = "";
        if (role === "user") {
          author = "user";
        } else if (role === "assistant") {
          author = "ai";
        }
        if (!author) continue;

        const parts = [];
        const uploads = [];
        const seenParts = new Set();
        const seenUploads = new Set();
        for (const block of sourceMessage.blocks || []) {
          const file = block && block.file && block.file.meta;
          if (file && file.name && !seenUploads.has(file.name)) {
            seenUploads.add(file.name);
            uploads.push({
              name: String(file.name),
              size: Number(file.size || file.fileSize || 0) || 0,
              mediaType: file.contentType || file.mimeType || file.type || "",
            });
          }
          const part = this.kimiBlockText(block);
          if (!part || seenParts.has(part)) continue;
          seenParts.add(part);
          parts.push(part);
        }
        const body = parts.join("\n\n").trim();
        if (!body && !uploads.length) continue;

        messages.push({
          id: `${author}-${chatIndex}-${sourceMessage.id || messages.length}`,
          responseId: sourceMessage.id || "",
          author,
          contentHtml: null,
          contentMarkdown: body,
          contentText: body,
          uploads: uploads,
          parentResponseId: sourceMessage.parentId || "",
          timestamp: sourceMessage.createTime
            ? new Date(sourceMessage.createTime)
            : new Date(),
          originalIndex: chatIndex,
        });
        if (author === "ai") chatIndex++;
      }

      if (!messages.length) return null;
      const chatTitle = String(
        (chatInfo && chatInfo.name) || document.title || DEFAULT_CHAT_TITLE
      ).trim();
      const parsed = Utils.parseChatTitleAndTags(chatTitle || DEFAULT_CHAT_TITLE);
      return {
        _raw_title: chatTitle,
        _source: "api",
        title: parsed.title,
        tags: parsed.tags,
        author: KIMI,
        messages,
        messageCount: messages.filter((message) => message.author === "user").length,
        exportedAt: new Date(),
        exporterVersion: EXPORTER_VERSION,
        threadUrl: Utils.getCleanUrl(),
      };
    },

    extractKimiChatData() {
      const key = location.pathname || "";
      if (
        this._kimiFullChat &&
        this._kimiFullChatKey === key &&
        this._kimiFullChat.messages &&
        this._kimiFullChat.messages.length
      ) {
        return this._kimiFullChat;
      }
      return null;
    },

    _kimiFullChat: null,
    _kimiFullChatKey: null,
    _kimiLoadPromise: null,

    scheduleKimiLoad() {
      if (CURRENT_PLATFORM !== KIMI) return;
      const key = location.pathname || "";
      if (this._kimiFullChat && this._kimiFullChatKey === key) return;
      if (this._kimiLoadPromise) return;
      this._kimiLoadPromise = this.ensureKimiChat().finally(() => {
        this._kimiLoadPromise = null;
      });
    },

    async ensureKimiChat() {
      const target = this.parseKimiTarget();
      if (!target) return null;
      let chat = null;
      if (target.kind === "share") {
        const payload = await this.fetchKimiShare(target.id);
        chat = this.buildKimiChatFromShare(payload);
      } else {
        chat = await this.fetchKimiOwnChat(target.id);
      }
      if (!chat) return null;
      const changed = !this.sameMessageBodies(this._kimiFullChat, chat);
      this._kimiFullChat = chat;
      this._kimiFullChatKey = location.pathname || "";
      this._currentChatData = chat;
      if (changed) UIManager.generateOutlineContent();
      return chat;
    },

    pageNetworkRecords() {
      const pageWindow = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
      const head = Array.isArray(pageWindow.__exporterNet) ? pageWindow.__exporterNet : [];
      const tail = Array.isArray(pageWindow.__exporterNetTail) ? pageWindow.__exporterNetTail : [];
      return head.concat(tail);
    },

    pageNetworkLog() {
      const pageWindow = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
      const head = Array.isArray(pageWindow.__exporterNet) ? pageWindow.__exporterNet : [];
      const tail = Array.isArray(pageWindow.__exporterNetTail) ? pageWindow.__exporterNetTail : [];
      const dropped = pageWindow.__exporterDebugState ? pageWindow.__exporterDebugState.truncatedRecords || 0 : 0;
      if (!dropped || !tail.length) return head.concat(tail);
      return head.concat([{
        kind: "gap",
        dropped: dropped,
        note: "Requests between the first 3000 and the latest 3000 were not kept.",
      }], tail);
    },

    crc32(bytes) {
      let crc = 0xffffffff;
      for (let index = 0; index < bytes.length; index++) {
        crc = (crc >>> 8) ^ ChatExporter._crcTable[(crc ^ bytes[index]) & 0xff];
      }
      return (crc ^ 0xffffffff) >>> 0;
    },

    _crcTable: (() => {
      const table = new Uint32Array(256);
      for (let index = 0; index < 256; index++) {
        let value = index;
        for (let bit = 0; bit < 8; bit++) {
          if (value & 1) {
            value = (value >>> 1) ^ 0xedb88320;
          } else {
            value = value >>> 1;
          }
        }
        table[index] = value >>> 0;
      }
      return table;
    })(),

    storeZip(files) {
      return exporterBuildZip(files);
    },

    _lastError: "",

    debugPageWindow() {
      return typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
    },

    triggerDebugDownload(bytes, name, type) {
      const blob = new Blob([bytes], { type: type || "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      (document.body || document.documentElement).appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    },

    sevenInWorker(files) {
      return new Promise((resolve, reject) => {
        let worker;
        let workerUrl = "";
        try {
          const helpers = [
            sevenCrc32,
            sevenPushByte,
            sevenPushBytes,
            sevenPushUint32,
            sevenPushRealUint64,
            sevenPushUint64,
            sevenPushBooleanBits,
            sevenPushUtf16Name,
            sevenFileTime,
            sevenDeflateRaw,
            exporterBuild7z,
          ].map((fn) => fn.toString()).join("\n");
          const source = "var bigIntegerConstructor=BigInt;var window=self;\n"
            + "self.onmessage=async function(event){\n"
            + helpers
            + "\ntry{var bytes=await exporterBuild7z(event.data);self.postMessage({ok:true,bytes:bytes});}"
            + "catch(error){self.postMessage({ok:false,error:String(error&&error.stack||error)});}"
            + "};";
          const blob = new Blob([source], { type: "text/javascript" });
          workerUrl = URL.createObjectURL(blob);
          worker = new Worker(workerUrl);
        } catch (error) {
          if (workerUrl) URL.revokeObjectURL(workerUrl);
          reject(error);
          return;
        }
        let timer = 0;
        const finish = (failed, value) => {
          clearTimeout(timer);
          URL.revokeObjectURL(workerUrl);
          try { worker.terminate(); } catch (terminateError) { /* already gone */ }
          if (failed) reject(value);
          else resolve(value);
        };
        timer = setTimeout(() => {
          finish(true, new Error("7z-worker-timeout"));
        }, 45000);
        worker.onmessage = (event) => {
          const data = event.data || {};
          if (!data.ok || !data.bytes) {
            finish(true, new Error(data.error || "7z-worker-error"));
            return;
          }
          finish(false, data.bytes);
        };
        worker.onerror = (event) => {
          finish(true, new Error((event && event.message) || "7z-worker-error"));
        };
        try {
          worker.postMessage(files);
        } catch (error) {
          finish(true, error);
        }
      });
    },

    async sevenOnPage(files) {
      let timer;
      try {
        return await Promise.race([
          exporterBuild7z(files),
          new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error("7z-page-timeout")), 45000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },

    async saveDebugLadder(files, stamp, raw) {
      const base = (raw ? "chat-debug-raw-" : "chat-debug-") + stamp;
      UIManager.setExportStatus("Packing the 7z", 0.8);
      await new Promise((resolve) => setTimeout(resolve, 0));
      try {
        const archiveBytes = await this.sevenInWorker(files);
        this.triggerDebugDownload(archiveBytes, base + ".7z", "application/x-7z-compressed");
        return { kind: "full", name: base + ".7z" };
      } catch (error) {
        this._lastError = String(error);
      }
      UIManager.setExportStatus("Packing the 7z on the page", 0.86);
      await new Promise((resolve) => setTimeout(resolve, 0));
      try {
        const withoutBodies = files.filter((file) => file.name !== "bodies.json");
        this.triggerDebugDownload(
          await this.sevenOnPage(withoutBodies),
          base + ".7z",
          "application/x-7z-compressed"
        );
        return { kind: "no-bodies", name: base + ".7z" };
      } catch (error) {
        this._lastError = String(error);
      }
      UIManager.setExportStatus("Saving the debug text", 0.9);
      const meta = files.find((file) => file.name === "meta.json");
      const consoleFile = files.find((file) => file.name === "console.json");
      if (meta) {
        this.triggerDebugDownload(meta.text, base + "-meta.json", "application/json");
      }
      if (consoleFile) {
        this.triggerDebugDownload(
          consoleFile.text,
          base + "-console.json",
          "application/json"
        );
      }
      if (!meta && !consoleFile) throw new Error(this._lastError || "debug-download-failed");
      return { kind: "text", name: base + "-meta.json" };
    },

    async downloadDebugArchive(raw) {
      const button = document.getElementById("export-debug-btn");
      const menuButton = document.getElementById("export-debug-menu-btn");
      if (button) {
        button.disabled = true;
        button.textContent = "Saving…";
      }
      if (menuButton) menuButton.disabled = true;
      let settled = false;
      const note = (message, ratio) => {
        UIManager.setExportStatus(message, ratio);
      };
      try {
        UIManager.beginExportStatus("Collecting the debug");
        note("Waiting for open requests", 0.12);
        const deadline = Date.now() + 1500;
        while (Date.now() < deadline) {
          const pending = this.pageNetworkRecords().some(
            (entry) => entry.status === undefined && !entry.error && !entry.body
          );
          if (!pending) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        note("Reading saved responses", 0.28);
        const pageWindow = this.debugPageWindow();
        let bodyReport = {
          bodies: [],
          truncatedRecords: 0,
          truncatedConsole: false,
          worker: "unknown",
        };
        if (typeof pageWindow.__exporterCollectBodies === "function") {
          const collected = await Promise.race([
            pageWindow.__exporterCollectBodies(),
            new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
          ]);
          if (collected) bodyReport = collected;
        }
        if (!bodyReport.bodies.length && pageWindow.__exporterDebugState) {
          bodyReport.bodies = pageWindow.__exporterDebugState.bodies || [];
          bodyReport.truncatedRecords = pageWindow.__exporterDebugState.truncatedRecords || 0;
          bodyReport.truncatedConsole = pageWindow.__exporterDebugState.truncatedConsole || false;
          bodyReport.worker = pageWindow.__exporterDebugState.worker ? "up" : "unavailable";
        }
        note("Reading storage", 0.42);
        await new Promise((resolve) => setTimeout(resolve, 0));
        const keepRaw = raw === true;
        const storage = {};
        try {
          for (let index = 0; index < localStorage.length; index++) {
            const key = localStorage.key(index);
            const value = localStorage.getItem(key);
            storage[key] = keepRaw ? value : exporterRedactStoredValue(key, value);
          }
        } catch (storageError) {
          storage.__readError = String(storageError);
        }
        const session = {};
        try {
          for (let index = 0; index < sessionStorage.length; index++) {
            const key = sessionStorage.key(index);
            const value = sessionStorage.getItem(key);
            session[key] = keepRaw ? value : exporterRedactStoredValue(key, value);
          }
        } catch (storageError) {
          session.__readError = String(storageError);
        }
        const cookie = keepRaw
          ? String(document.cookie || "")
          : String(document.cookie || "").split("; ").filter(Boolean).map((part) => {
            const splitAt = part.indexOf("=");
            if (splitAt === -1) return part;
            return part.slice(0, splitAt) + "=" + exporterRedactToken(part.slice(splitAt + 1));
          }).join("; ");
        const resources = performance.getEntriesByType("resource").map((entry) => ({
          name: keepRaw ? entry.name : exporterRedactUrl(entry.name),
          type: entry.initiatorType,
          duration: entry.duration,
          transferSize: entry.transferSize,
        }));
        const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
        const consoleEntries = Array.isArray(pageWindow.__exporterConsole) ? pageWindow.__exporterConsole : [];
        note("Reading the page", 0.58);
        await new Promise((resolve) => setTimeout(resolve, 0));
        const pageHtml = document.documentElement ? document.documentElement.outerHTML : "";
        const pageText = document.body ? document.body.innerText : "";
        const files = [
          {
            name: "meta.json",
            text: JSON.stringify(
              {
                url: location.href,
                title: document.title,
                when: new Date().toISOString(),
                userAgent: navigator.userAgent,
                exporter: EXPORTER_VERSION,
                platform: CURRENT_PLATFORM,
                kimiProbe: this._kimiLastProbe || null,
                raw: keepRaw,
                viewport: {
                  width: window.innerWidth,
                  height: window.innerHeight,
                  devicePixelRatio: window.devicePixelRatio,
                },
                visibility: document.visibilityState,
                language: navigator.language,
                languages: navigator.languages,
                hardwareConcurrency: navigator.hardwareConcurrency,
                deviceMemory: navigator.deviceMemory,
                connection: connection ? {
                  effectiveType: connection.effectiveType,
                  downlink: connection.downlink,
                  rtt: connection.rtt,
                  saveData: connection.saveData,
                } : null,
                referrer: document.referrer,
                historyLength: history.length,
                readyState: document.readyState,
                exporterLastError: this._lastError || "",
                consoleTruncated: bodyReport.truncatedConsole,
                networkTruncated: bodyReport.truncatedRecords,
                bodyWorker: bodyReport.worker,
                bodyPolicy: {
                  streams: "left-unread",
                  maxStoredBytes: DEBUG_BODY_CAP,
                  hardCapBytes: DEBUG_HARD_CAP,
                  redacted: keepRaw ? [] : ["storage", "bodies", "urls", "cookies", "bearer", "jwt"],
                },
              },
              null,
              2
            ),
          },
          { name: "page.html", text: keepRaw ? pageHtml : exporterRedactSecretsInText(pageHtml) },
          { name: "page.txt", text: keepRaw ? pageText : exporterRedactSecretsInText(pageText) },
          {
            name: "storage.json",
            text: JSON.stringify({ localStorage: storage, sessionStorage: session, cookie: cookie }, null, 2),
          },
          { name: "network.json", text: JSON.stringify(exporterCopyNetworkLog(this.pageNetworkLog(), keepRaw), null, 2) },
          { name: "resources.json", text: JSON.stringify(resources, null, 2) },
          { name: "console.json", text: JSON.stringify(exporterCopyConsole(consoleEntries, keepRaw), null, 2) },
          { name: "match.json", text: this.grokMatchDebugReport() },
          { name: "bodies.json", text: JSON.stringify(exporterCopyBodies(bodyReport.bodies, keepRaw), null, 2) },
        ];
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const saved = await this.saveDebugLadder(files, stamp, keepRaw);
        settled = true;
        if (saved.kind === "text") {
          UIManager.finishExportStatus("Saved " + saved.name + " (7z failed: " + this._lastError + ")", false);
        } else {
          UIManager.finishExportStatus("Saved " + saved.name, true);
        }
      } catch (error) {
        this._lastError = String(error);
        settled = true;
        UIManager.finishExportStatus("Debug failed: " + error, false);
        alert("Debug 7z failed: " + error);
      } finally {
        if (!settled) UIManager.finishExportStatus("Debug stopped", false);
        if (button) {
          button.disabled = false;
          button.textContent = "Debug";
        }
        if (menuButton) menuButton.disabled = false;
      }
    },

    /**
     * Extracts chat data from Grok nodes already in the DOM.
     * Prefer ensureGrokFullChat(), which replaces this with the full thread.
     * @param {ParentNode} root - Document or a container of cloned messages.
     * @returns {object|null} The standardized chat data, or null.
     */
    extractGrokDomPass(root) {
      const scope = root && root.querySelectorAll ? root : document;
      const titleSource = scope.title ? scope : document;
      const messageItems = [...scope.querySelectorAll(GROK_MESSAGE_SELECTOR)];
      if (messageItems.length === 0) return null;

      const messages = [];
      let chatIndex = 1;
      // --- Strip the autogenerated '- Grok' suffix ---
      let rawTitle = titleSource.title || DEFAULT_CHAT_TITLE;
      const chatTitle = rawTitle
        .replace(/\s*[|–-]\s*Shared Grok Conversation\s*$/i, "")
        .replace(/\s-\sGrok$/i, "")
        .trim();

      for (const item of messageItems) {
        const isUser = item.matches(GROK_USER_INDICATOR);
        const author = isUser ? "user" : "ai";
        const messageContentElem = item.querySelector(GROK_CONTENT_SELECTOR);
        const fallbackText = (item.innerText || "").trim();
        if (!messageContentElem && !fallbackText) continue;

        const textSourceElem = messageContentElem || null;

        const messageId = `${author}-${chatIndex}-${(item.id || "").replace(/^response-/, "") || "dom"}`;

        const clonedContent = messageContentElem
          ? isUser
            ? messageContentElem
            : messageContentElem.cloneNode(true)
          : null;

        messages.push({
          id: messageId,
          responseId: (item.id || "").replace(/^response-/, ""),
          author: author,
          contentHtml: clonedContent,
          contentText: textSourceElem
            ? textSourceElem.innerText.trim()
            : fallbackText,
          timestamp: new Date(),
          originalIndex: chatIndex,
        });

        if (author === "ai") chatIndex++;
      }

      const _parsedTitle = Utils.parseChatTitleAndTags(chatTitle);

      return {
        _raw_title: chatTitle,
        title: _parsedTitle.title,
        tags: _parsedTitle.tags,
        author: GROK,
        messages: messages,
        messageCount: messages.filter((m) => m.author === "user").length,
        exportedAt: new Date(),
        exporterVersion: EXPORTER_VERSION,
        threadUrl: Utils.getCleanUrl(),
      };
    },

    extractGrokChatData(doc) {
      const key = this.grokLocationKey();
      if (
        this._grokFullChat &&
        this._grokFullChatKey === key &&
        this._grokFullChat.messages &&
        this._grokFullChat.messages.length
      ) {
        return this._grokFullChat;
      }
      return this.extractGrokDomPass(doc || document);
    },

    /**
     * Grok virtualizes the thread: only the on-screen slice is in the DOM.
     * Load every turn from the same-origin API (share links are public; your
     * own chats use the logged-in cookie jar) and fall back to scrolling the
     * virtualizer if the API is unavailable.
     */
    _grokFullChat: null,
    _grokFullChatKey: null,
    _grokCacheAt: 0,
    _grokLoadPromise: null,
    _grokLoadKey: null,
    _grokRefreshTimer: null,

    grokLocationKey() {
      return location.pathname || "";
    },

    parseGrokTarget() {
      const path = location.pathname || "";
      let match = path.match(/\/share\/([^/]+)/);
      if (match) {
        return { kind: "share", id: decodeURIComponent(match[1]) };
      }
      match = path.match(
        /^\/(?:chat|chat-v1|chat-v2|c|conversation)\/([^/?#]+)/i
      );
      if (match) {
        return { kind: "chat", id: decodeURIComponent(match[1]) };
      }
      const params = new URLSearchParams(location.search || "");
      const queryId =
        params.get("conversation") ||
        params.get("conversationId") ||
        params.get("id");
      if (queryId) return { kind: "chat", id: queryId };
      return null;
    },

    grokRequest(url, { method = "GET", body = null } = {}) {
      const absolute = new URL(url, location.origin).href;
      const headers = { Accept: "application/json" };
      if (body) headers["Content-Type"] = "application/json";
      const pageWindow = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
      const pageFetch = (pageWindow.fetch || fetch).bind(pageWindow);

      const viaFetch = () => {
        const fetchOptions = {
          method,
          credentials: "include",
          headers,
          body: body ? JSON.stringify(body) : undefined,
        };
        if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
          fetchOptions.signal = AbortSignal.timeout(20000);
        }
        return pageFetch(absolute, fetchOptions).then(async (res) => ({
          ok: res.ok,
          status: res.status,
          text: await res.text(),
        }));
      };

      const remember = (res) => {
        this._grokLastProbe = {
          url: absolute,
          status: res && res.status,
          body: res && res.text ? String(res.text).slice(0, 300) : "",
        };
        return res;
      };

      return viaFetch()
        .then(remember)
        .catch((error) => {
          if (typeof GM_xmlhttpRequest !== "function") throw error;
          return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
              method,
              url: absolute,
              headers,
              data: body ? JSON.stringify(body) : undefined,
              anonymous: false,
              timeout: 20000,
              onload: (res) =>
                resolve(
                  remember({
                    ok: res.status >= 200 && res.status < 300,
                    status: res.status,
                    text: res.responseText || "",
                  })
                ),
              onerror: () => reject(error),
              ontimeout: () => reject(error),
            });
          });
        });
    },

    async grokRequestJson(url, options) {
      const res = await this.grokRequest(url, options);
      if (!res.ok) return null;
      try {
        return JSON.parse(res.text);
      } catch {
        return null;
      }
    },

    grokResponseText(resp) {
      const direct = typeof resp.message === "string" ? resp.message.trim() : "";
      if (direct) return direct;
      const chunks = [].concat(resp.inputChunks || [], resp.outputChunks || []);
      let out = "";
      for (const chunk of chunks) {
        const text = chunk && chunk.text && chunk.text.text;
        if (!text) continue;
        const channel = chunk.text.channel || "";
        if (channel && channel !== "CHANNEL_ASSISTANT_RESPONSE") continue;
        out += text;
      }
      return out.trim();
    },

    grokFence(lang, text) {
      const body = String(text || "").replace(/\s+$/, "");
      let mark = "```";
      while (body.includes(mark)) mark += "`";
      return mark + lang + "\n" + body + "\n" + mark;
    },

    grokToolCardMarkdown(card) {
      if (!card) return "";
      if (card.editFile && card.editFile.args) {
        const args = card.editFile.args;
        const path = args.filePath || "file";
        const removed = String(args.oldString || "").split("\n").map((line) => "-" + line);
        const added = String(args.newString || "").split("\n").map((line) => "+" + line);
        return "Edited `" + path + "`\n\n" + this.grokFence("diff", removed.concat(added).join("\n"));
      }
      if (card.bash && card.bash.args) {
        const args = card.bash.args;
        const title = args.description || "Ran a command";
        return title + "\n\n" + this.grokFence("bash", args.command || "");
      }
      if (card.readFile && card.readFile.args) {
        const args = card.readFile.args;
        const where = args.offset || args.limit
          ? " (from " + (args.offset || 0) + ", " + (args.limit || "the rest") + " lines)"
          : "";
        return "Read `" + (args.filePath || "file") + "`" + where;
      }
      if (card.grep && card.grep.args) {
        const args = card.grep.args;
        const where = args.path ? " in `" + args.path + "`" : "";
        return "Searched" + where + " for `" + (args.pattern || "") + "`";
      }
      if (card.listDir && card.listDir.args) {
        return "Listed `" + (card.listDir.args.targetDirectory || "") + "`";
      }
      if (card.webSearch && card.webSearch.args) {
        return "Searched the web for `" + (card.webSearch.args.query || "") + "`";
      }
      if (card.browsePage && card.browsePage.args) {
        return "Opened `" + (card.browsePage.args.url || "") + "`";
      }
      if (card.viewImage) return "Viewed an image";
      if (card.mcp) {
        const name = card.mcp.toolName || "tool";
        const raw = card.mcp.toolArgsJson || "";
        return "Called `" + name + "`" + (raw ? "\n\n" + this.grokFence("json", raw) : "");
      }
      if (card.initTerminalSession) return "Opened a terminal";
      return "";
    },

    grokToolResultText(node) {
      if (!node || typeof node !== "object") return "";
      const names = ["result", "output", "stdout", "stderr", "content", "response", "toolResult"];
      for (const name of names) {
        const value = node[name];
        if (typeof value === "string" && value.trim()) return value.trim();
        if (value && typeof value === "object") {
          try {
            return JSON.stringify(value);
          } catch (error) {
            return "";
          }
        }
      }
      return "";
    },

    grokToolUsageResultText(item) {
      if (!item || typeof item !== "object") return "";
      const web = item.webSearchResults && item.webSearchResults.results;
      if (Array.isArray(web) && web.length) {
        const lines = [];
        for (const result of web) {
          if (!result || !result.url) continue;
          const title = String(result.title || result.url).replace(/\s+/g, " ").trim();
          lines.push(title + "\n" + result.url);
        }
        if (lines.length) return lines.join("\n");
      }
      return this.grokToolResultText(item);
    },

    grokToolCallFromCard(card) {
      if (!card || typeof card !== "object") return null;
      const kinds = [
        ["bash", "bash"],
        ["read_file", "readFile"],
        ["edit_file", "editFile"],
        ["grep", "grep"],
        ["list_dir", "listDir"],
        ["web_search", "webSearch"],
        ["browse_page", "browsePage"],
        ["view_image", "viewImage"],
      ];
      for (let index = 0; index < kinds.length; index++) {
        const name = kinds[index][0];
        const key = kinds[index][1];
        const node = card[key];
        if (!node) continue;
        const args = node.args && typeof node.args === "object" ? node.args : {};
        const call = { name: name, arguments: args };
        const result = this.grokToolResultText(node) || this.grokToolResultText(card);
        if (result) call.result = result;
        return call;
      }
      if (card.mcp) {
        let args = {};
        const raw = card.mcp.toolArgsJson || "";
        if (raw) {
          try {
            const parsed = JSON.parse(raw);
            args = parsed && typeof parsed === "object" ? parsed : { json: raw };
          } catch (error) {
            args = { json: raw };
          }
        }
        const call = { name: card.mcp.toolName || "mcp", arguments: args };
        const result = this.grokToolResultText(card.mcp);
        if (result) call.result = result;
        return call;
      }
      if (card.initTerminalSession) {
        const args = card.initTerminalSession.args;
        return { name: "init_terminal", arguments: args && typeof args === "object" ? args : {} };
      }
      const keys = Object.keys(card).filter((key) => key !== "toolUsageCardId");
      if (!keys.length) return null;
      const key = keys[0];
      const node = card[key];
      const args = node && node.args && typeof node.args === "object" ? node.args : {};
      const call = { name: key, arguments: args };
      const result = this.grokToolResultText(node);
      if (result) call.result = result;
      return call;
    },

    grokToolCallList(resp) {
      const steps = resp && resp.steps;
      if (!Array.isArray(steps)) return [];
      const calls = [];
      for (const step of steps) {
        const tags = (step && step.tags) || [];
        if (tags.includes("tool_usage_card")) {
          const resultsById = new Map();
          for (const item of step.toolUsageResults || []) {
            if (item && item.toolUsageCardId) resultsById.set(item.toolUsageCardId, item);
          }
          for (const card of step.toolUsageCards || []) {
            const call = this.grokToolCallFromCard(card);
            if (!call) continue;
            const packed = card.toolUsageCardId ? resultsById.get(card.toolUsageCardId) : null;
            const result = this.grokToolUsageResultText(packed) || this.grokToolResultText(step);
            if (result && !call.result) call.result = result;
            calls.push(call);
          }
        }
        if (!tags.includes("raw_function_result")) continue;
        const results = step.webSearchResults || [];
        const lines = [];
        for (const result of results) {
          if (!result || !result.url) continue;
          const title = String(result.title || result.url).replace(/\s+/g, " ").trim();
          lines.push(title + "\n" + result.url);
        }
        if (!lines.length) continue;
        for (let index = calls.length - 1; index >= 0; index--) {
          if (calls[index].name === "web_search" && !calls[index].result) {
            calls[index].result = lines.join("\n");
            break;
          }
        }
      }
      for (let index = 0; index < calls.length; index++) {
        calls[index].id = "call-" + (index + 1);
      }
      return calls;
    },

    grokThoughtMarkdown(resp) {
      const steps = resp && resp.steps;
      if (!Array.isArray(steps) || !steps.length) return "";
      const blocks = [];
      for (const step of steps) {
        const tags = step && step.tags || [];
        if (tags.includes("header")) {
          const text = (step.text || []).join(" ").replace(/\s+/g, " ").trim();
          if (text && text !== "Thinking about your request") blocks.push("- " + text);
          continue;
        }
        if (tags.includes("tool_usage_card")) {
          for (const card of step.toolUsageCards || []) {
            const rendered = this.grokToolCardMarkdown(card);
            if (rendered) blocks.push(rendered);
          }
          continue;
        }
        if (tags.includes("raw_function_result")) {
          const results = step.webSearchResults || [];
          const lines = [];
          for (const result of results) {
            if (!result || !result.url) continue;
            const title = String(result.title || result.url).replace(/\s+/g, " ").trim();
            lines.push("- [" + title + "](" + result.url + ")");
          }
          if (lines.length) blocks.push(lines.join("\n"));
        }
      }
      if (!blocks.length) return "";
      return blocks.join("\n\n");
    },

    grokCleanMessage(resp) {
      let text = this.grokResponseText(resp);
      const hadCitation = /<grok:render\b/i.test(text);
      text = text
        .replace(/<grok:render\b[^>]*>[\s\S]*?<\/grok:render>/gi, "")
        .replace(/<grok\b[^>]*\/>/gi, "")
        .replace(/<\/?grok:[^>]+>/gi, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

      const images = [];
      const pushImage = (url) => {
        if (
          typeof url === "string" &&
          /^https?:\/\//.test(url) &&
          !images.includes(url)
        ) {
          images.push(url);
        }
      };
      for (const url of resp.generatedImageUrls || []) pushImage(url);
      for (const attachment of resp.imageAttachments || []) {
        if (typeof attachment === "string") pushImage(attachment);
        else if (attachment) {
          pushImage(attachment.url || attachment.imageUrl || attachment.src);
        }
      }
      if (images.length) {
        text += "\n\n" + images.map((url) => `![](${url})`).join("\n");
      }

      const names = [];
      const seenNames = new Set();
      for (const meta of [].concat(
        resp.fileAttachmentsMetadata || [],
        resp.fileAttachmentAssetMetadata || []
      )) {
        const name = meta && (meta.fileName || meta.name);
        if (!name || seenNames.has(name)) continue;
        seenNames.add(name);
        names.push(name);
      }
      if (names.length && !names.every((name) => text.includes(name))) {
        text +=
          "\n\n**Attachments**\n\n" + names.map((name) => `- ${name}`).join("\n");
      }

      if (hadCitation) {
        const cited = resp.citedWebSearchResults;
        const web = resp.webSearchResults;
        const results =
          (Array.isArray(cited) && cited.length ? cited : web) || [];
        const lines = [];
        const seenUrls = new Set();
        if (Array.isArray(results)) {
          for (const result of results) {
            if (!result || !result.url || seenUrls.has(result.url)) continue;
            seenUrls.add(result.url);
            const title = String(result.title || result.url)
              .replace(/\s+/g, " ")
              .trim();
            lines.push(`- [${title}](${result.url})`);
          }
        }
        if (lines.length) text += `\n\n**Sources**\n\n${lines.join("\n")}`;
      }

      return text.trim();
    },

    grokUploadList(resp) {
      const records = [];
      const seen = new Set();
      const add = (name, size, mediaType) => {
        const clean = String(name || "").trim();
        if (!clean || seen.has(clean)) return;
        seen.add(clean);
        records.push({
          name: clean,
          size: Number(size) || 0,
          mediaType: String(mediaType || ""),
        });
      };
      for (const meta of [].concat(
        resp.fileAttachmentsMetadata || [],
        resp.fileAttachmentAssetMetadata || []
      )) {
        if (!meta) continue;
        add(
          meta.fileName || meta.name,
          meta.fileSizeBytes || meta.fileSize || meta.size,
          meta.fileMimeType || meta.mimeType || meta.contentType
        );
      }
      for (const attachment of resp.imageAttachments || []) {
        if (!attachment || typeof attachment === "string") continue;
        add(
          attachment.fileName || attachment.name,
          attachment.fileSizeBytes || attachment.size,
          attachment.mimeType || attachment.contentType || "image/*"
        );
      }
      return records;
    },

    grokAuthor(sender) {
      const role = String(sender || "").toLowerCase();
      if (role === "human" || role === "user") return "user";
      if (
        role === "assistant" ||
        role === "bot" ||
        role === "grok" ||
        role === "ai"
      ) {
        return "ai";
      }
      return "";
    },

    orderGrokResponses(responses) {
      const byId = new Map();
      for (const resp of responses || []) {
        if (!resp || !resp.responseId || byId.has(resp.responseId)) continue;
        byId.set(resp.responseId, resp);
      }
      if (!byId.size) return [];

      const byTime = (left, right) =>
        new Date(left.createTime || 0).getTime() -
        new Date(right.createTime || 0).getTime();
      const timeOrdered = [...byId.values()].sort(byTime);
      const children = new Map();
      for (const resp of byId.values()) {
        const parentId = resp.parentResponseId;
        if (!parentId || !byId.has(parentId)) continue;
        if (!children.has(parentId)) children.set(parentId, []);
        children.get(parentId).push(resp);
      }

      const latestTime = (resp, seen = new Set()) => {
        if (!resp || seen.has(resp.responseId)) return 0;
        seen.add(resp.responseId);
        let best = new Date(resp.createTime || 0).getTime();
        for (const child of children.get(resp.responseId) || []) {
          best = Math.max(best, latestTime(child, seen));
        }
        return best;
      };

      // An edited question is a second root with the same parent. The page
      // shows one of them ("2 / 2") and leaves the other unmounted, so the
      // other one must not be a reply the matcher waits for.
      const domIds = new Set();
      if (typeof document !== "undefined" && document.querySelectorAll) {
        document.querySelectorAll("div[id^='response-']").forEach((el) => {
          const id = this.grokResponseElementId(el);
          if (id && byId.has(id)) domIds.add(id);
        });
      }
      let focusId = "";
      try {
        focusId = new URL(location.href).searchParams.get("rid") || "";
      } catch (error) {
        focusId = "";
      }
      if (focusId && !byId.has(focusId)) focusId = "";

      const branchScore = (resp, seen = new Set()) => {
        if (!resp || seen.has(resp.responseId)) return 0;
        seen.add(resp.responseId);
        let score = domIds.has(resp.responseId) ? 2 : 0;
        if (resp.responseId === focusId) score += 1;
        for (const child of children.get(resp.responseId) || []) {
          score += branchScore(child, seen);
        }
        return score;
      };

      const pickChild = (kids) => {
        const finished = kids.filter((child) => !child.partial);
        const pool = finished.length ? finished : kids;
        return pool
          .slice()
          .sort(
            (left, right) =>
              branchScore(right) - branchScore(left) ||
              latestTime(right) - latestTime(left) ||
              byTime(left, right)
          )[0];
      };

      const roots = [...byId.values()]
        .filter((resp) => !resp.parentResponseId || !byId.has(resp.parentResponseId))
        .sort(byTime);
      if (!roots.length) return timeOrdered;

      const siblingGroups = new Map();
      roots.forEach((root) => {
        const key = root.parentResponseId || "";
        if (!siblingGroups.has(key)) siblingGroups.set(key, []);
        siblingGroups.get(key).push(root);
      });
      const starts = [];
      siblingGroups.forEach((group) => {
        starts.push(group.length === 1 ? group[0] : pickChild(group));
      });
      starts.sort(byTime);

      const walkFrom = (start) => {
        const chain = [];
        const guard = new Set();
        let node = start;
        while (node && node.responseId && !guard.has(node.responseId)) {
          guard.add(node.responseId);
          chain.push(node);
          const kids = children.get(node.responseId) || [];
          node = kids.length ? pickChild(kids) : null;
        }
        return chain;
      };

      // Each root is its own thread. Walk them separately so a second thread
      // cannot land between a question and its reply.
      const emitted = new Set();
      const ordered = [];
      for (const start of starts) {
        for (const node of walkFrom(start)) {
          if (emitted.has(node.responseId)) continue;
          emitted.add(node.responseId);
          ordered.push(node);
        }
      }
      return ordered.length ? ordered : timeOrdered;
    },

    buildGrokChatFromResponses(rawTitle, responses) {
      const ordered = this.orderGrokResponses(responses);

      const messages = [];
      let chatIndex = 1;
      const seen = new Set();
      for (const resp of ordered) {
        if (!resp || resp.isControl) continue;
        const responseId = resp.responseId || "";
        if (responseId && seen.has(responseId)) continue;
        if (responseId) seen.add(responseId);
        const author = this.grokAuthor(resp.sender);
        if (!author) continue;
        const rawMessage = this.grokResponseText(resp);
        const content = this.grokCleanMessage(
          Object.assign({}, resp, { message: rawMessage })
        );
        const thinking = author === "ai" ? this.grokThoughtMarkdown(resp) : "";
        const toolCalls = author === "ai" ? this.grokToolCallList(resp) : [];
        if (!content && !thinking && !toolCalls.length) {
          // Keep an empty user turn so the following reply stays with its question.
          if (author !== "user") continue;
        }
        const body = content || "";
        const record = {
          id: `${author}-${chatIndex}-${responseId || messages.length}`,
          responseId,
          author,
          contentHtml: null,
          contentMarkdown: body,
          contentText: body,
          thinking: thinking,
          modelMode: author === "ai"
            ? (resp.model || (resp.requestMetadata && resp.requestMetadata.model) || "")
            : "",
          uploads: this.grokUploadList(resp),
          partial: !!resp.partial,
          parentResponseId: resp.parentResponseId || "",
          _apiMessage: rawMessage,
          _resp: resp,
          timestamp: resp.createTime ? new Date(resp.createTime) : new Date(),
          originalIndex: chatIndex,
        };
        if (toolCalls.length) record.toolCalls = toolCalls;
        messages.push(record);
        if (author === "ai") chatIndex++;
      }

      if (!messages.length) return null;
      // A partial flag on a turn the chat already left is a saved cutoff,
      // not a reply that is still streaming. The bubble is still scrolled
      // and cut like any other reply.
      for (let index = 0; index < messages.length - 1; index++) {
        const earlierMessage = messages[index];
        if (!earlierMessage.partial) continue;
        earlierMessage.partial = false;
        earlierMessage._interrupted = true;
      }
      const lastMessage = messages[messages.length - 1];
      const tailStillGenerating = !!(lastMessage && lastMessage.partial);
      const chatTitle = String(rawTitle || document.title || DEFAULT_CHAT_TITLE)
        .replace(/\s*[|–-]\s*Shared Grok Conversation\s*$/i, "")
        .replace(/\s-\sGrok$/i, "")
        .trim();
      const parsed = Utils.parseChatTitleAndTags(chatTitle || DEFAULT_CHAT_TITLE);
      const chat = {
        _raw_title: chatTitle,
        _source: "api",
        _incomplete: tailStillGenerating,
        title: parsed.title,
        tags: parsed.tags,
        author: GROK,
        messages,
        messageCount: messages.filter((m) => m.author === "user").length,
        exportedAt: new Date(),
        exporterVersion: EXPORTER_VERSION,
        threadUrl: Utils.getCleanUrl(),
      };
      this.sealGrokPairs(chat);
      return chat;
    },

    /**
     * An assistant turn stays only when the user message that triggered it is
     * in the same thread. A user turn stays when its reply is in the thread,
     * or when no reply exists yet. Nothing is deleted here: a broken chain is
     * flagged so the export does not pretend the file is complete.
     */
    sealGrokPairs(chat) {
      if (!chat || !chat.messages) return chat;
      const byId = new Map();
      for (const msg of chat.messages) {
        if (msg.responseId) byId.set(msg.responseId, msg);
      }
      const reachesUser = (msg, guard = new Set()) => {
        let cur = msg;
        while (cur && !guard.has(cur.responseId)) {
          if (cur.author === "user") return true;
          guard.add(cur.responseId);
          cur = byId.get(cur.parentResponseId);
        }
        return false;
      };
      let pairBreak = false;
      for (const msg of chat.messages) {
        if (msg.author !== "ai") continue;
        if (!reachesUser(msg)) pairBreak = true;
      }
      for (let i = 1; i < chat.messages.length; i++) {
        const msg = chat.messages[i];
        const prev = chat.messages[i - 1];
        if (!msg.responseId || !prev.responseId) continue;
        if (msg.parentResponseId && msg.parentResponseId !== prev.responseId) {
          // A second root is a separate thread placed after the first, not a hole.
          const parentInThread = byId.has(msg.parentResponseId);
          if (parentInThread && msg.parentResponseId !== prev.responseId) {
            // Parent is earlier in the thread. The messages between them were
            // skipped, which is a hole in the middle.
            const parentIndex = chat.messages.findIndex(
              (item) => item.responseId === msg.parentResponseId
            );
            if (parentIndex !== -1 && parentIndex < i - 1) pairBreak = true;
          }
        }
      }
      if (pairBreak) {
        chat._pairBreak = true;
        chat._incomplete = true;
      }
      return chat;
    },

    grokFoldMap(text) {
      const source = String(text || "");
      const foldedCharacters = [];
      const sourceIndexes = [];
      let sourceIndex = 0;
      const pushCollapsedSpace = () => {
        if (
          foldedCharacters.length &&
          foldedCharacters[foldedCharacters.length - 1] !== " "
        ) {
          foldedCharacters.push(" ");
          sourceIndexes.push(Math.min(sourceIndex, source.length));
        }
      };
      while (sourceIndex < source.length) {
        if (source.startsWith("```", sourceIndex)) {
          const newlineIndex = source.indexOf("\n", sourceIndex);
          if (newlineIndex === -1) {
            sourceIndex = Math.min(sourceIndex + 3, source.length);
          } else {
            sourceIndex = newlineIndex + 1;
          }
          pushCollapsedSpace();
          continue;
        }

        const linkMatch = /^\[([^\]]+)\]\([^)]*\)/.exec(source.slice(sourceIndex));
        if (linkMatch) {
          const label = linkMatch[1];
          for (let labelIndex = 0; labelIndex < label.length; labelIndex++) {
            const labelCharacter = label.charAt(labelIndex);
            if ("`*_#>|".indexOf(labelCharacter) !== -1) continue;
            if (/\s/.test(labelCharacter)) {
              pushCollapsedSpace();
              continue;
            }
            foldedCharacters.push(labelCharacter.toLowerCase());
            sourceIndexes.push(sourceIndex + 1 + labelIndex);
          }
          sourceIndex += linkMatch[0].length;
          continue;
        }

        const schemeMatch = /^https?:\/\//i.exec(source.slice(sourceIndex));
        if (schemeMatch) {
          sourceIndex += schemeMatch[0].length;
          continue;
        }

        const character = source.charAt(sourceIndex);
        if ("`*_#>|".indexOf(character) !== -1) {
          sourceIndex += 1;
          continue;
        }
        if (/\s/.test(character)) {
          pushCollapsedSpace();
          sourceIndex += 1;
          continue;
        }
        foldedCharacters.push(character.toLowerCase());
        sourceIndexes.push(sourceIndex);
        sourceIndex += 1;
      }
      while (foldedCharacters[0] === " ") {
        foldedCharacters.shift();
        sourceIndexes.shift();
      }
      while (
        foldedCharacters.length &&
        foldedCharacters[foldedCharacters.length - 1] === " "
      ) {
        foldedCharacters.pop();
        sourceIndexes.pop();
      }
      return { folded: foldedCharacters.join(""), idxs: sourceIndexes };
    },

    /**
     * The rendered bubble is the answer the page shows. It matches the saved
     * message when that bubble is the tail of the saved text and the hidden
     * prefix is the status narration. A partial paint does not reach the end.
     * A bubble that is only the end of a long answer is not cut. Returns the index to slice at, or null when the bubble must
     * not replace the saved text.
     */
    grokBubbleCut(apiText, domText) {
      const fenceLanguages = new Set();
      const unlabeledFenceBodies = [];
      const fencePattern = /```+[ \t]*([^\n]*)\n/g;
      const savedForFences = String(apiText || "");
      let fenceMatch = fencePattern.exec(savedForFences);
      while (fenceMatch) {
        const fenceInfo = (fenceMatch[1] || "").trim();
        if (fenceInfo) {
          const language = fenceInfo.split(/\s+/)[0];
          if (language.length <= 32) fenceLanguages.add(language.toLowerCase());
        } else {
          const bodyStart = fencePattern.lastIndex;
          const bodyLine = savedForFences.slice(bodyStart).split("\n")[0] || "";
          if (bodyLine.trim()) unlabeledFenceBodies.push(bodyLine.trim());
        }
        fenceMatch = fencePattern.exec(savedForFences);
      }
      const removeCodeBlockChrome = (value) => {
        const withoutCitation = String(value || "")
          .replace(/^[ \t]*\d+:\d+:\S+[ \t]*$/gm, "")
          .replace(/^[ \t]*Copy code[ \t]*$/gim, "");
        const withoutLanguageLine = withoutCitation.replace(
          /(?:^|\n)[ \t]*[A-Za-z0-9_+#.-]{1,32}[ \t]*(?=\n[ \t]*(?:Copy|Copied|Wrap|Collapse|Run|Show more|Show less|Copy code)[ \t]*(?:\n|$))/gi,
          ""
        );
        const withoutButtons = withoutLanguageLine.replace(
          /^[ \t]*(?:Copy|Copied|Wrap|Collapse|Run|Show more|Show less|Copy code)[ \t]*$/gim,
          ""
        );
        if (!fenceLanguages.size && !unlabeledFenceBodies.length) return withoutButtons;
        const withoutLanguage = withoutButtons.replace(
          /^[ \t]*([A-Za-z0-9_+#.-]{1,32})[ \t]*$/gm,
          (line, word) => (fenceLanguages.has(word.toLowerCase()) ? "" : line)
        );
        if (!unlabeledFenceBodies.length) return withoutLanguage;
        return withoutLanguage.replace(
          /^[ \t]*Text[ \t]*\n(?=[ \t]*([^\n]*\S)[ \t]*$)/gim,
          (line, nextLine) => {
            const following = String(nextLine || "").trim();
            for (let index = 0; index < unlabeledFenceBodies.length; index++) {
              if (unlabeledFenceBodies[index] === following) return "";
            }
            return line;
          }
        );
      };
      const blankLinesTheBubbleOmits = (value) =>
        String(value || "")
          .replace(/^[ \t]*([-*_])\1{2,}[ \t]*$/gm, (line) =>
            " ".repeat(line.length)
          )
          .replace(/^[ \t]*[-*+][ \t]+/gm, (mark) => " ".repeat(mark.length))
          .replace(/<grok\b[^>]*\/>/gi, (tag) => " ".repeat(tag.length))
          .replace(/<grok:render\b[^>]*>[\s\S]*?<\/grok:render>/gi, (tag) =>
            " ".repeat(tag.length)
          )
          .replace(/<file\b[^>]*\/>/gi, (tag) => " ".repeat(tag.length))
          .replace(/<file\b[^>]*>[\s\S]*?<\/file>/gi, (tag) => " ".repeat(tag.length));
      const savedText = blankLinesTheBubbleOmits(apiText);
      const bubbleText = blankLinesTheBubbleOmits(removeCodeBlockChrome(domText));
      const foldedSaved = this.grokFoldMap(savedText);
      const foldedBubble = this.grokFoldMap(bubbleText);
      const savedFold = foldedSaved.folded;
      const bubbleFold = foldedBubble.folded;
      if (!bubbleFold || bubbleFold.length < 8 || !savedFold) return null;

      const cutAt = (headIndex, bubbleStart) => {
        // The bubble starts where the saved answer starts. Keep that
        // markdown. A shorter render must not replace it, and a status
        // line jammed on the front does not start at 0.
        if (headIndex === 0) return 0;

        const tailLength = Math.min(48, bubbleFold.length - bubbleStart);
        const bubbleTail = bubbleFold.slice(-tailLength);
        const tailIndex = savedFold.lastIndexOf(bubbleTail);
        if (tailIndex < 0 || tailIndex < headIndex) return null;
        const tailEnd = tailIndex + tailLength;
        if (tailEnd < savedFold.length - 16) {
          const remainder = savedFold.slice(tailEnd);
          const stoppedInsideToken = tailEnd > 0 && savedFold.charAt(tailEnd - 1) !== " ";
          const remainderIsOneToken = remainder.indexOf(" ") === -1;
          // The page shortens a long link. The hidden part is the rest of that
          // one token, not another sentence the bubble failed to paint.
          if (!stoppedInsideToken || !remainderIsOneToken) return null;
        }
        const savedSpan = tailEnd - headIndex;
        const bubbleSpan = bubbleFold.length - bubbleStart;
        if (savedSpan > bubbleSpan * 1.45 + 120) return null;
        if (bubbleSpan > savedSpan * 1.45 + 120) return null;
        let cutIndex = foldedSaved.idxs[headIndex];
        if (
          typeof cutIndex !== "number" ||
          cutIndex < 0 ||
          cutIndex > savedText.length
        ) {
          return null;
        }
        // A folded link keeps the label only, so the cut lands on the label.
        // Step back to the '[' or the slice is a broken link and will not match.
        const linkStart = savedText.lastIndexOf("[", cutIndex);
        if (linkStart >= 0 && linkStart < cutIndex) {
          const link = /^\[[^\]]+\]\([^)]*\)/.exec(savedText.slice(linkStart));
          if (link && cutIndex < linkStart + link[0].length) cutIndex = linkStart;
        }
        while (cutIndex > 0 && "`*_#>|".indexOf(savedText.charAt(cutIndex - 1)) !== -1) {
          cutIndex -= 1;
        }
        const prefix = savedText.slice(0, cutIndex);
        // Several short status paragraphs can sit above the answer the page
        // shows. A long stretch of the real answer must not be cut off.
        if (/[\r\n]/.test(prefix)) {
          const statusParagraphs = prefix
            .split(/\n{2,}/)
            .map((paragraph) => paragraph.trim())
            .filter((paragraph) => paragraph.length > 0);
          const shortStatus =
            statusParagraphs.length > 0 &&
            statusParagraphs.length <= 12 &&
            statusParagraphs.every((paragraph) => paragraph.length <= 420);
          if (!shortStatus) return null;
        }
        if (cutIndex > 0 && /[A-Za-z0-9]/.test(savedText.charAt(cutIndex - 1))) {
          return null;
        }
        return cutIndex;
      };

      const chromeLimit = Math.min(480, Math.max(0, bubbleFold.length - 8));
      for (let probeFrom = 0; probeFrom <= chromeLimit; ) {
        const headLength = Math.min(48, bubbleFold.length - probeFrom);
        if (headLength < 8) break;
        const needle = bubbleFold.slice(probeFrom, probeFrom + headLength);
        let searchFrom = 0;
        while (searchFrom < savedFold.length) {
          const foundAt = savedFold.indexOf(needle, searchFrom);
          if (foundAt < 0) break;
          const cutIndex = cutAt(foundAt, probeFrom);
          if (typeof cutIndex === "number") return cutIndex;
          searchFrom = foundAt + 1;
        }
        const nextSpace = bubbleFold.indexOf(" ", probeFrom + 1);
        if (nextSpace < 0) break;
        probeFrom = nextSpace + 1;
      }
      return null;
    },

    // A bubble often starts after a fence line, because the fence is not
    // visible text. Cutting there used to drop the opening ``` and leave the
    // closing one, which flips every fence after it.
    grokUnclosedFences(prefix) {
      const stack = [];
      for (const line of String(prefix || "").split("\n")) {
        const match = line.match(/^(`{3,}|~{3,})(.*)$/);
        if (!match) continue;
        const mark = match[1];
        const info = match[2] || "";
        const top = stack[stack.length - 1];
        if (top && info.trim() === "" && mark[0] === top.mark[0] && mark.length >= top.mark.length) {
          stack.pop();
          continue;
        }
        stack.push({ mark: mark, line: line });
      }
      return stack.map((item) => item.line).join("\n");
    },

    _grokKeptBubbles: new Map(),

    grokResponseElementId(element) {
      const id = ((element && element.id) || "").replace(/^response-/, "");
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id
        )
      ) {
        return "";
      }
      return id;
    },

    captureVisibleGrokBubbles() {
      const collected = new Map();
      document.querySelectorAll(GROK_MESSAGE_SELECTOR).forEach((item) => {
        const id = this.grokResponseElementId(item);
        if (!id) return;
        const md = item.querySelector(GROK_CONTENT_SELECTOR);
        const text = md ? (md.innerText || "").trim() : "";
        const prev = collected.get(id);
        if (prev === undefined || text.length > prev.length) collected.set(id, text);
      });
      return collected;
    },

    reapplyGrokKeeps(chat) {
      if (!chat || !chat.messages || !this._grokKeptBubbles) return;
      for (const msg of chat.messages) {
        const kept = msg.responseId && this._grokKeptBubbles.get(msg.responseId);
        if (!kept || kept.raw !== msg._apiMessage) continue;
        if (kept.cleaned) {
          msg.contentMarkdown = kept.cleaned;
          msg.contentText = kept.cleaned;
          msg._textSource = "bubble";
        }
        if (kept.seen) msg._bubbleSeen = true;
      }
    },

    /**
     * Read only the bubbles already on screen. Never changes scroll position.
     * A longer look at the same reply replaces a shorter one, so a fragment
     * from a fast scrollbar drag cannot stay locked.
     */
    /**
     * The page labels a stopped reply "Interrupted". That label is not part
     * of the answer. The saved text is everything that was written, so the
     * file is not still generating. The bubble is still cut like any other.
     */
    markInterruptedGrokReplies(chat) {
      if (!chat || !chat.messages) return;
      const interruptedIds = new Set();
      document.querySelectorAll(GROK_MESSAGE_SELECTOR).forEach((item) => {
        const responseId = this.grokResponseElementId(item);
        if (!responseId) return;
        const markdown = item.querySelector(GROK_CONTENT_SELECTOR);
        const markdownText = markdown ? markdown.innerText || "" : "";
        const outside = (item.innerText || "").replace(markdownText, "");
        if (/^\s*(?:[·.]{1,3}\s*)?Interrupted\s*$/im.test(outside)) {
          interruptedIds.add(responseId);
        }
      });
      for (const msg of chat.messages) {
        if (!interruptedIds.has(msg.responseId)) continue;
        msg._interrupted = true;
        msg.partial = false;
      }
      const stillGenerating = chat.messages.some((msg) => msg.partial);
      if (!stillGenerating && !chat._pairBreak) chat._incomplete = false;
    },

    keepVisibleGrokMatches(chat) {
      if (!chat || chat._source !== "api" || !chat.messages) {
        this.updateGrokMatchStatus(chat);
        return chat;
      }
      this.markInterruptedGrokReplies(chat);
      const bubbles = this.captureVisibleGrokBubbles();
      for (const msg of chat.messages) {
        if (!msg || msg.author !== "ai" || !msg.responseId) continue;
        if (msg._interrupted) msg.partial = false;
        if (msg.partial) continue;
        const domText = bubbles.has(msg.responseId) ? bubbles.get(msg.responseId) || "" : null;
        const raw = typeof msg._apiMessage === "string" ? msg._apiMessage : "";
        if (domText === null) continue;
        // A stopped reply can have thoughts and no answer. The bubble is the
        // whole of what was saved, so seeing it is the match.
        if (!raw) {
          msg._bubbleSeen = true;
          this._grokKeptBubbles.set(msg.responseId, {
            raw: raw,
            cleaned: msg.contentMarkdown || "",
            seen: true,
            cut: 0,
            domLen: domText.length,
          });
          continue;
        }
        if (!domText) {
          // The turn is mounted and the page is not showing an answer.
          // A hidden empty box, or a bubble whose only text is the "Grok"
          // label, has nothing to line up. The saved reply stands.
          const node = document.getElementById("response-" + msg.responseId);
          const md = node && node.querySelector(GROK_CONTENT_SELECTOR);
          const visible = node
            ? (node.innerText || "").replace(/\bGrok\b/g, "").replace(/\s+/g, " ").trim()
            : "";
          if (node && (!visible || (md && md.closest(".hidden")))) {
            msg._bubbleSeen = true;
            this._grokKeptBubbles.set(msg.responseId, {
              raw: raw,
              seen: true,
              cut: 0,
              domLen: 0,
            });
          }
          continue;
        }
        const prev = this._grokKeptBubbles.get(msg.responseId);
        const domLen = domText.length;
        if (prev && prev.domLen && domLen < prev.domLen - 40) continue;
        let cut = this.grokBubbleCut(raw, domText);
        if (typeof cut !== "number") {
          const cleanedBody = typeof msg.contentMarkdown === "string" ? msg.contentMarkdown : "";
          if (cleanedBody && cleanedBody !== raw && this.grokBubbleCut(cleanedBody, domText) === 0) {
            msg._bubbleSeen = true;
            this._grokKeptBubbles.set(msg.responseId, {
              raw: raw,
              seen: true,
              cut: 0,
              domLen: domLen,
            });
          }
          continue;
        }
        if (
          prev &&
          prev.cut === 0 &&
          domLen <= (prev.domLen || 0) + 40
        ) {
          continue;
        }
        if (
          prev &&
          typeof prev.cut === "number" &&
          prev.cut > 0 &&
          cut > prev.cut &&
          domLen <= (prev.domLen || 0) + 40
        ) {
          continue;
        }
        if (cut === 0) {
          if (msg._textSource === "bubble") {
            const restored = this.grokCleanMessage(
              Object.assign({}, msg._resp || {}, { message: raw })
            );
            if (restored) {
              msg.contentMarkdown = restored;
              msg.contentText = restored;
              delete msg._textSource;
            }
          }
          msg._bubbleSeen = true;
          this._grokKeptBubbles.set(msg.responseId, {
            raw: raw,
            seen: true,
            cut: 0,
            domLen: domLen,
          });
          continue;
        }
        const sliced = raw.slice(cut).replace(/^\s+/, "");
        if (!sliced) continue;
        const cleaned = this.grokCleanMessage(
          Object.assign({}, msg._resp || {}, { message: sliced })
        );
        if (!cleaned) continue;
        if (this.grokBubbleCut(sliced, domText) !== 0) continue;
        const openers = this.grokUnclosedFences(raw.slice(0, cut));
        const kept = openers ? openers + "\n" + cleaned : cleaned;
        msg.contentMarkdown = kept;
        msg.contentText = kept;
        msg._textSource = "bubble";
        msg._bubbleSeen = true;
        this._grokKeptBubbles.set(msg.responseId, {
          raw: raw,
          cleaned: kept,
          seen: true,
          cut: cut,
          domLen: domLen,
        });
      }
      this.updateGrokMatchStatus(chat);
      return chat;
    },

    grokMatchProgress(chat) {
      const ai = (chat && chat.messages ? chat.messages : []).filter(
        (msg) => msg.author === "ai" && !msg.partial
      );
      const matched = ai.filter(
        (msg) => msg._bubbleSeen || msg._textSource === "bubble"
      ).length;
      return { matched: matched, total: ai.length };
    },

    grokMatchDebugReport() {
      if (CURRENT_PLATFORM !== GROK) {
        return JSON.stringify({
          platform: CURRENT_PLATFORM,
          scrollMatch: "grok-only",
          matched: null,
          total: null,
          messages: [],
        }, null, 2);
      }
      const chat = this._grokFullChat;
      const progress = this.grokMatchProgress(chat);
      const bubbles = this.captureVisibleGrokBubbles();
      const messages = chat && chat.messages ? chat.messages : [];
      const rows = [];
      for (let index = 0; index < messages.length; index++) {
        const msg = messages[index];
        if (!msg) continue;
        const responseId = msg.responseId || "";
        const apiText = typeof msg._apiMessage === "string" ? msg._apiMessage : "";
        const cleaned = typeof msg.contentMarkdown === "string" ? msg.contentMarkdown : "";
        const domText = bubbles.has(responseId) ? (bubbles.get(responseId) || "") : "";
        const mounted = !!(responseId && document.getElementById("response-" + responseId));
        let cut = null;
        if (msg.author === "ai" && domText && apiText) {
          const result = this.grokBubbleCut(apiText, domText);
          cut = typeof result === "number" ? result : "no-cut";
        }
        const kept = this._grokKeptBubbles && responseId
          ? this._grokKeptBubbles.get(responseId)
          : null;
        const matched = !!(msg._bubbleSeen || msg._textSource === "bubble");
        const previewSource = cleaned || apiText;
        const row = {
          index: index,
          author: msg.author || "",
          responseId: responseId,
          partial: !!msg.partial,
          interrupted: !!msg._interrupted,
          bubbleSeen: !!msg._bubbleSeen,
          textSource: msg._textSource || "",
          mounted: mounted,
          apiChars: apiText.length,
          cleanedChars: cleaned.length,
          thinkingChars: typeof msg.thinking === "string" ? msg.thinking.length : 0,
          domChars: domText.length,
          cut: cut,
          keptCut: kept && typeof kept.cut === "number" ? kept.cut : null,
          preview: previewSource.replace(/\s+/g, " ").trim().slice(0, 240),
        };
        if (msg.author === "ai" && !msg.partial && !matched) {
          row.cleaned = cleaned;
          row.apiText = apiText;
          row.domText = domText;
        }
        rows.push(row);
      }
      return JSON.stringify({
        locationKey: this._grokFullChatKey || "",
        source: (chat && chat._source) || "",
        matched: progress.matched,
        total: progress.total,
        messages: rows,
      }, null, 2);
    },

    updateGrokMatchStatus(chat) {
      const badge = document.getElementById("ai-exporter-match-status");
      if (!badge) return;
      const progress = this.grokMatchProgress(chat);
      if (!progress.total) {
        badge.textContent = "scroll to match";
        return;
      }
      if (progress.matched >= progress.total) {
        badge.textContent = "matched";
        badge.title = "Every reply matched. The page was not moved.";
        badge.style.color = "#1e7e34";
        badge.style.backgroundColor = "#e8f5e9";
        badge.style.borderColor = "#c3e6cb";
        return;
      }
      badge.textContent = "scroll to match " + progress.matched + "/" + progress.total;
      badge.title =
        "Scroll the chat yourself. A reply is kept when its bubble matches. This page will not jump.";
      badge.style.color = "#8a5a00";
      badge.style.backgroundColor = "#fff6e0";
      badge.style.borderColor = "#f0d9a0";
    },

    watchGrokMatches() {
      if (this._grokMatchWatch || CURRENT_PLATFORM !== GROK) return;
      this._grokMatchWatch = true;
      const matchNow = () => {
        const chat = this._grokFullChat;
        if (!chat || this._grokFullChatKey !== this.grokLocationKey()) return;
        this.keepVisibleGrokMatches(chat);
      };
      const kick = () => {
        matchNow();
      };
      // Capture in the scroll event itself. A debounced read misses bubbles
      // the virtualizer unmounts as soon as you scroll past them. A fast
      // drag used to skip that read. The shorter-look guard still refuses
      // a torn fragment once a longer look is stored.
      window.addEventListener("scroll", kick, { passive: true, capture: true });
      window.addEventListener(
        "scroll",
        () => requestAnimationFrame(() => kick({ type: "scroll" })),
        { passive: true, capture: true }
      );
      const attach = () => {
        const root = this.findGrokScroller();
        if (!root || root === this._grokObserved) return;
        if (this._grokMatchObserver) this._grokMatchObserver.disconnect();
        if (this._grokScrollTarget) {
          this._grokScrollTarget.removeEventListener("scroll", kick);
        }
        const obs = new MutationObserver(() => kick());
        obs.observe(root, { childList: true, subtree: true });
        this._grokMatchObserver = obs;
        // Firefox does not deliver a div's scroll event to window, so the
        // listener has to sit on the list itself or the badge never moves.
        root.addEventListener("scroll", kick, { passive: true });
        this._grokScrollTarget = root;
        this._grokObserved = root;
      };
      attach();
      window.addEventListener("scroll", attach, { passive: true, capture: true });
      this._grokScrollerAttach = setInterval(attach, 1000);
      this._grokMatchKick = kick;
    },

    async fetchGrokShare(shareId) {
      const encoded = encodeURIComponent(shareId);
      const responses = [];
      const seen = new Set();
      let title = "";
      let pageToken = "";
      const seenTokens = new Set();
      let truncated = false;
      for (let page = 0; page < 40; page++) {
        const url =
          `/rest/app-chat/share_links/${encoded}` +
          (pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : "");
        const data = await this.grokRequestJson(url);
        if (!data) {
          if (page === 0) return null;
          const partial = this.buildGrokChatFromResponses(title, responses);
          if (partial) partial._incomplete = true;
          return partial;
        }
        title =
          title ||
          (data.conversation &&
            (data.conversation.title || data.conversation.name)) ||
          "";
        for (const resp of data.responses || []) {
          if (resp && resp.responseId && seen.has(resp.responseId)) continue;
          if (resp && resp.responseId) seen.add(resp.responseId);
          responses.push(resp);
        }
        const next = data.nextPageToken || data.next_page_token || "";
        if (!next || next === pageToken || seenTokens.has(next)) break;
        if (page === 39) {
          truncated = true;
          break;
        }
        seenTokens.add(pageToken);
        pageToken = next;
      }
      const built = this.buildGrokChatFromResponses(title, responses);
      if (built && truncated) built._incomplete = true;
      return built;
    },

    async fetchGrokPrivateChat(conversationId) {
      const encoded = encodeURIComponent(conversationId);
      const detail = await this.grokRequestJson(
        `/rest/app-chat/conversations_v2/${encoded}`
      );
      const conversation = (detail && (detail.conversation || detail)) || {};
      const title =
        (conversation && (conversation.title || conversation.name)) || "";
      const byId = new Map();
      const remember = (resp) => {
        if (!resp || !resp.responseId) return;
        const previous = byId.get(resp.responseId);
        if (!previous) {
          byId.set(resp.responseId, resp);
          return;
        }
        if (!previous.parentResponseId && resp.parentResponseId) {
          previous.parentResponseId = resp.parentResponseId;
        }
        if (!previous.message && resp.message) byId.set(resp.responseId, resp);
      };

      // A single page of /responses is the window on screen, not the thread.
      let pageToken = "";
      const seenTokens = new Set();
      let listTruncated = false;
      for (let page = 0; page < 40; page++) {
        const url =
          `/rest/app-chat/conversations/${encoded}/responses` +
          (pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : "");
        const listed = await this.grokRequestJson(url);
        if (!listed) {
          if (page === 0) break;
          listTruncated = true;
          break;
        }
        const batch = listed.responses || [];
        for (const resp of batch) remember(resp);
        const next = listed.nextPageToken || listed.next_page_token || "";
        if (!next || next === pageToken || seenTokens.has(next)) break;
        if (page === 39) {
          listTruncated = true;
          break;
        }
        seenTokens.add(pageToken);
        pageToken = next;
      }

      const nodesPayload = await this.grokRequestJson(
        `/rest/app-chat/conversations/${encoded}/response-node`
      );
      const nodes =
        (nodesPayload && (nodesPayload.responseNodes || nodesPayload.nodes)) ||
        [];
      const responseIds = [];
      const seenIds = new Set();
      const parentById = new Map();
      for (const node of nodes) {
        const responseId = node && (node.responseId || node.id);
        if (!responseId || seenIds.has(responseId)) continue;
        seenIds.add(responseId);
        responseIds.push(responseId);
        const parentId = node && (node.parentResponseId || node.parentId || "");
        if (parentId) parentById.set(responseId, parentId);
      }
      byId.forEach((resp, responseId) => {
        if (!resp.parentResponseId && parentById.has(responseId)) {
          resp.parentResponseId = parentById.get(responseId);
        }
      });

      const missing = responseIds.filter((responseId) => !byId.has(responseId));
      let loadTruncated = false;
      for (let index = 0; index < missing.length; index += 40) {
        const batch = missing.slice(index, index + 40);
        const payload = await this.grokRequestJson(
          `/rest/app-chat/conversations/${encoded}/load-responses`,
          { method: "POST", body: { responseIds: batch } }
        );
        if (!payload) {
          loadTruncated = true;
          break;
        }
        for (const resp of payload.responses ||
          payload.responseList ||
          payload.messages ||
          []) {
          remember(resp);
        }
      }

      const ordered = [];
      const emitted = new Set();
      const idOrder = responseIds.length ? responseIds : [...byId.keys()];
      for (const responseId of idOrder) {
        const resp = byId.get(responseId);
        if (!resp || emitted.has(responseId)) continue;
        emitted.add(responseId);
        ordered.push(resp);
      }
      byId.forEach((resp, responseId) => {
        if (emitted.has(responseId)) return;
        emitted.add(responseId);
        ordered.push(resp);
      });
      if (!ordered.length) return null;
      const built = this.buildGrokChatFromResponses(title, ordered);
      if (
        built &&
        (listTruncated || loadTruncated || (responseIds.length && ordered.length < responseIds.length))
      ) {
        built._incomplete = true;
      }
      return built;
    },

    async fetchGrokChatFromApi() {
      const target = this.parseGrokTarget();
      if (!target) return null;
      if (target.kind === "share") return this.fetchGrokShare(target.id);
      return this.fetchGrokPrivateChat(target.id);
    },

    findGrokScroller() {
      const message = document.querySelector(GROK_MESSAGE_SELECTOR);
      let node = message ? message.parentElement : null;
      while (node && node !== document.body) {
        const style = getComputedStyle(node);
        if (
          (style.overflowY === "auto" || style.overflowY === "scroll") &&
          node.scrollHeight > node.clientHeight + 40
        ) {
          return node;
        }
        node = node.parentElement;
      }
      return document.querySelector(".scrollbar-gutter-stable");
    },

    async scrollGrokToResponse(responseId) {
      if (!responseId) return;
      const selector = `response-${responseId}`;
      const existing = document.getElementById(selector);
      if (existing) {
        existing.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      const scroller = this.findGrokScroller();
      if (!scroller) return;
      const previousTop = scroller.scrollTop;
      const step = Math.max(240, Math.floor(scroller.clientHeight * 0.65));
      let y = 0;
      for (let i = 0; i < 250; i++) {
        scroller.scrollTop = y;
        await new Promise((resolve) => setTimeout(resolve, 50));
        const found = document.getElementById(selector);
        if (found) {
          found.scrollIntoView({ behavior: "smooth", block: "center" });
          return;
        }
        const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        if (y >= max - 1) break;
        const next = Math.min(max, y + step);
        if (next === y) break;
        y = next;
      }
      scroller.scrollTop = previousTop;
    },

    grokCacheCoversDom() {
      if (!this._grokFullChat || this._grokFullChatKey !== this.grokLocationKey()) {
        return false;
      }
      const known = new Set(
        this._grokFullChat.messages.map((msg) => msg.responseId).filter(Boolean)
      );
      const domIds = [...document.querySelectorAll(GROK_MESSAGE_SELECTOR)]
        .map((el) => this.grokResponseElementId(el))
        .filter(Boolean);
      if (!domIds.length) return true;
      return domIds.every((id) => !id || known.has(id));
    },

    scheduleGrokFullLoad() {
      if (CURRENT_PLATFORM !== GROK) return;
      // Already have this thread, and every bubble on screen is part of it.
      // Don't poll: a reload rebuilds the outline and would wipe a search.
      if (
        this._grokFullChat &&
        this._grokFullChatKey === this.grokLocationKey() &&
        this.grokCacheCoversDom()
      ) {
        return;
      }
      clearTimeout(this._grokRefreshTimer);
      this._grokRefreshTimer = setTimeout(() => {
        this.ensureGrokFullChat({ force: false });
      }, 700);
    },

    async ensureGrokFullChat({ force = false } = {}) {
      const key = this.grokLocationKey();
      const cacheFresh =
        this._grokFullChat &&
        this._grokFullChatKey === key &&
        this.grokCacheCoversDom();
      if (!force && cacheFresh) return this._grokFullChat;

      if (this._grokLoadPromise && this._grokLoadKey === key) {
        const pending = this._grokLoadPromise;
        const pendingResult = await pending;
        if (!force) return pendingResult;
        // Export must not reuse a fetch that started while a reply was still streaming.
        if (this._grokLoadPromise && this._grokLoadPromise !== pending) {
          return this._grokLoadPromise;
        }
      }

      const run = (async () => {
        let data = null;
        try {
          data = await this.fetchGrokChatFromApi();
        } catch (error) {
          console.warn(
            "Grok full-thread API failed. Nothing will scroll on its own.",
            error
          );
        }
        if (!data || !data.messages.length) {
          data = this.extractGrokDomPass(document);
          if (data) data._source = "dom";
        } else if (force && data._incomplete) {
          // The tail was still streaming. One more read before saving it.
          await new Promise((resolve) => setTimeout(resolve, 900));
          try {
            const again = await this.fetchGrokChatFromApi();
            if (
              again &&
              again.messages &&
              again.messages.length >= data.messages.length
            ) {
              data = again;
            }
          } catch (error) {
            console.warn("Grok retry after a partial reply failed.", error);
          }
        }
        if (data && data._source === "api" && data.messages.length) {
          this.reapplyGrokKeeps(data);
          this.keepVisibleGrokMatches(data);
        }
        if (!data || !data.messages.length) return null;

        const previous = this._grokFullChatKey === key ? this._grokFullChat : null;
        const changed =
          !previous || !ChatExporter.sameMessageBodies(previous, data);
        this._grokFullChat = data;
        this._grokFullChatKey = key;
        this._grokCacheAt = Date.now();
        if (changed) {
          UIManager.generateOutlineContent();
          if (UIManager.renderPriorExports) UIManager.renderPriorExports();
        }
        return data;
      })();

      this._grokLoadKey = key;
      this._grokLoadPromise = run;
      try {
        return await run;
      } finally {
        if (this._grokLoadPromise === run) this._grokLoadPromise = null;
      }
    },

    // Open WebUI already stores the whole thread. Download → Export chat (.json)
    // is GET /api/v1/chats/{id} with the page token. Read that, then write the
    // same Markdown or JSON as the other platforms. The current branch is the
    // one on screen (history.currentId walked through parentId).
    _openWebUIChat: null,
    _openWebUIChatKey: null,
    _openWebUICacheAt: 0,
    _openWebUILoadPromise: null,
    _openWebUILoadKey: null,
    _openWebUIRefreshTimer: null,
    _openWebUIConfirmed: false,

    openWebUILocationKey() {
      return `${location.pathname}${location.search}`;
    },

    openWebUIChatId() {
      const match = String(location.pathname || "").match(/\/c\/([^/?#]+)/);
      if (!match) {
        return "";
      }

      try {
        return decodeURIComponent(match[1]);
      } catch (error) {
        return match[1];
      }
    },

    openWebUIToken() {
      let stored = "";
      try {
        if (typeof unsafeWindow !== "undefined" && unsafeWindow.localStorage) {
          stored = unsafeWindow.localStorage.getItem("token") || "";
        }
      } catch (error) {
        stored = "";
      }

      if (!stored) {
        try {
          stored = localStorage.getItem("token") || "";
        } catch (error) {
          stored = "";
        }
      }

      stored = String(stored || "").trim();
      if (
        stored.length >= 2 &&
        stored.charAt(0) === '"' &&
        stored.charAt(stored.length - 1) === '"'
      ) {
        try {
          const parsed = JSON.parse(stored);
          if (typeof parsed === "string") {
            stored = parsed.trim();
          }
        } catch (error) {
          stored = stored.slice(1, -1).trim();
        }
      }

      if (/^bearer\s+/i.test(stored)) {
        stored = stored.replace(/^bearer\s+/i, "").trim();
      }
      return stored;
    },

    openWebUIAbsoluteUrl(url) {
      if (typeof url !== "string") {
        return "";
      }

      const trimmed = url.trim();
      if (!trimmed) {
        return "";
      }

      if (/^https?:\/\//i.test(trimmed) || trimmed.indexOf("data:") === 0) {
        return trimmed;
      }

      if (trimmed.charAt(0) === "/") {
        return `${location.origin}${trimmed}`;
      }

      return "";
    },

    async openWebUIRequestJson(path) {
      const absolute = new URL(path, location.origin).href;
      const headers = { Accept: "application/json" };
      const token = this.openWebUIToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }

      const parseBody = (ok, text) => {
        if (!ok) {
          return null;
        }
        try {
          return JSON.parse(text);
        } catch (error) {
          return null;
        }
      };

      const viaFetch = () => {
        return fetch(absolute, {
          method: "GET",
          credentials: "include",
          headers,
        }).then(async (response) => {
          const text = await response.text();
          return parseBody(response.ok, text);
        });
      };

      if (typeof GM_xmlhttpRequest !== "function") {
        try {
          return await viaFetch();
        } catch (error) {
          return null;
        }
      }

      return new Promise((resolve) => {
        GM_xmlhttpRequest({
          method: "GET",
          url: absolute,
          headers,
          anonymous: false,
          timeout: 20000,
          onload: (response) => {
            const ok = response.status >= 200 && response.status < 300;
            resolve(parseBody(ok, response.responseText || ""));
          },
          onerror: () => {
            viaFetch().then(resolve, () => resolve(null));
          },
          ontimeout: () => {
            resolve(null);
          },
        });
      });
    },

    openWebUIConfigLooksReal(config) {
      if (!config || typeof config !== "object" || Array.isArray(config)) {
        return false;
      }

      if (typeof config.version !== "string" || !config.version.trim()) {
        return false;
      }

      if (config.features && typeof config.features === "object") {
        return true;
      }

      if (typeof config.name === "string" && /webui/i.test(config.name)) {
        return true;
      }

      return false;
    },

    async confirmOpenWebUI() {
      const config = await this.openWebUIRequestJson("/api/config");
      return this.openWebUIConfigLooksReal(config);
    },

    openWebUIOutputText(output) {
      if (!Array.isArray(output)) {
        return "";
      }

      const messageTexts = [];
      for (const item of output) {
        if (!item || item.type !== "message" || !Array.isArray(item.content)) {
          continue;
        }

        let messageText = "";
        for (const part of item.content) {
          if (!part || part.text === undefined || part.text === null) {
            continue;
          }

          if (typeof part.text === "string") {
            messageText += part.text;
          } else {
            messageText += String(part.text);
          }
        }

        if (messageText.trim()) {
          messageTexts.push(messageText);
        }
      }

      return messageTexts.join("\n").trim();
    },

    openWebUIModelId(value) {
      if (!value) return "";
      if (typeof value === "string") return value.trim();
      if (typeof value === "object") {
        return String(value.id || value.name || value.model || "").trim();
      }
      return "";
    },

    openWebUIThinking(message) {
      const blocks = [];
      const push = (value) => {
        const text = String(value || "").trim();
        if (text && blocks.indexOf(text) < 0) blocks.push(text);
      };
      const details = message && message.details;
      if (details && typeof details === "object") {
        push(details.reasoning);
        push(details.thinking);
      }
      push(message && message.reasoning);
      push(message && message.thinking);
      const output = message && message.output;
      if (Array.isArray(output)) {
        output.forEach((item) => {
          if (!item) return;
          const kind = String(item.type || "").toLowerCase();
          if (kind !== "reasoning" && kind !== "thinking" && kind !== "redacted_thinking") return;
          push(item.text);
          push(item.thinking);
          if (Array.isArray(item.content)) {
            item.content.forEach((part) => push(part && (part.text || part.thinking)));
          }
        });
      }
      const content = message && message.content;
      if (Array.isArray(content)) {
        content.forEach((part) => {
          if (!part || typeof part !== "object") return;
          const kind = String(part.type || "").toLowerCase();
          if (kind === "reasoning" || kind === "thinking" || kind === "redacted_thinking") {
            push(part.text || part.thinking || part.reasoning);
          }
        });
      }
      return blocks.join("\n\n");
    },

    openWebUIUploadList(message) {
      const records = [];
      const seen = new Set();
      const files = []
        .concat((message && message.files) || [])
        .concat((message && message.fileAttachments) || []);
      for (const file of files) {
        if (!file || typeof file === "string") {
          if (typeof file === "string" && file && !seen.has(file)) {
            seen.add(file);
            records.push({ name: file, size: 0, mediaType: "" });
          }
          continue;
        }
        const nested = file.file && typeof file.file === "object" ? file.file : null;
        const name = file.name || file.filename || (nested && (nested.filename || nested.name)) || "";
        if (!name || seen.has(name)) continue;
        seen.add(name);
        records.push({
          name: String(name),
          size: Number(file.size || (nested && nested.size) || 0) || 0,
          mediaType: String(file.type || (nested && nested.type) || file.content_type || ""),
        });
      }
      return records;
    },

    openWebUIContentText(content) {
      if (typeof content === "string") {
        return content.trim();
      }

      if (Array.isArray(content)) {
        const pieces = [];
        for (const part of content) {
          if (typeof part === "string") {
            if (part.trim()) {
              pieces.push(part);
            }
          } else if (part && typeof part === "object") {
            const kind = String(part.type || "").toLowerCase();
            if (kind === "reasoning" || kind === "thinking" || kind === "redacted_thinking") {
              continue;
            }
            if (kind === "image_url") {
              const imageUrl = part.image_url;
              const rawUrl = typeof imageUrl === "string" ? imageUrl : imageUrl && imageUrl.url;
              const absolute = this.openWebUIAbsoluteUrl(rawUrl);
              if (absolute) pieces.push(`![](${absolute})`);
              continue;
            }
            if (typeof part.text === "string" && part.text.trim()) {
              pieces.push(part.text);
            }
          }
        }
        return pieces.join("\n").trim();
      }

      if (content && typeof content.text === "string") {
        return content.text.trim();
      }

      return "";
    },

    openWebUIMessageText(message) {
      const outputText = this.openWebUIOutputText(message && message.output);
      const contentText = this.openWebUIContentText(message && message.content);
      let text = outputText || contentText;

      const attachmentNames = [];
      const seenNames = new Set();
      const imageLines = [];
      const files = []
        .concat((message && message.files) || [])
        .concat((message && message.fileAttachments) || []);

      for (const file of files) {
        if (!file) {
          continue;
        }

        let name = "";
        let url = "";
        let fileType = "";

        if (typeof file === "string") {
          name = file;
        } else {
          const nested = file.file && typeof file.file === "object" ? file.file : null;
          name =
            file.name ||
            file.filename ||
            (nested && (nested.filename || nested.name)) ||
            "";
          url = file.url || (nested && nested.url) || "";
          fileType = String(file.type || (nested && nested.type) || "");
        }

        const absolute = this.openWebUIAbsoluteUrl(url);
        if (
          fileType === "image" &&
          absolute &&
          text.indexOf(absolute) === -1
        ) {
          imageLines.push(`![](${absolute})`);
        }

        if (name && !seenNames.has(name)) {
          seenNames.add(name);
          attachmentNames.push(String(name));
        }
      }

      if (imageLines.length) {
        text = `${text}\n\n${imageLines.join("\n")}`.trim();
      }

      const missingNames = attachmentNames.filter((name) => text.indexOf(name) === -1);
      if (missingNames.length) {
        text +=
          "\n\n**Attachments**\n\n" +
          missingNames.map((name) => `- ${name}`).join("\n");
      }

      const sourceLines = [];
      const seenSources = new Set();
      const groups = []
        .concat((message && message.sources) || [])
        .concat((message && message.citations) || []);

      for (const group of groups) {
        if (!group || typeof group !== "object") {
          continue;
        }

        const metadataList = Array.isArray(group.metadata)
          ? group.metadata
          : group.metadata
            ? [group.metadata]
            : [group];

        for (const metadata of metadataList) {
          if (!metadata || typeof metadata !== "object") {
            continue;
          }

          const rawUrl = metadata.source || metadata.url || metadata.link || "";
          const title =
            metadata.name ||
            metadata.title ||
            (group.source && group.source.name) ||
            rawUrl;
          const absolute = this.openWebUIAbsoluteUrl(
            typeof rawUrl === "string" ? rawUrl : ""
          );
          const label = String(title || absolute || "")
            .replace(/\s+/g, " ")
            .trim();
          const key = absolute || label;
          if (!key || seenSources.has(key)) {
            continue;
          }
          seenSources.add(key);

          if (/^https?:\/\//i.test(absolute)) {
            sourceLines.push(`- [${label || absolute}](${absolute})`);
          } else if (label && text.indexOf(label) === -1) {
            sourceLines.push(`- ${label}`);
          }
        }
      }

      if (sourceLines.length) {
        text += `\n\n**Sources**\n\n${sourceLines.join("\n")}`;
      }

      return String(text || "").trim();
    },

    openWebUIAuthor(role) {
      const name = String(role || "").toLowerCase();

      if (name === "user" || name === "human") {
        return "user";
      }

      if (name === "assistant" || name === "model") {
        return "ai";
      }

      return "";
    },

    openWebUITimestamp(value) {
      const number = typeof value === "number" ? value : Number(value);
      if (!Number.isFinite(number) || number <= 0) {
        return Date.now();
      }

      // Open WebUI stores unix seconds. A millisecond value is already large.
      if (number < 100000000000) {
        return number * 1000;
      }

      return number;
    },

    openWebUIChatBody(record) {
      if (!record || typeof record !== "object" || Array.isArray(record)) {
        return null;
      }

      let chat = record.chat;
      if (typeof chat === "string") {
        try {
          chat = JSON.parse(chat);
        } catch (error) {
          chat = null;
        }
      }

      if (chat && typeof chat === "object" && !Array.isArray(chat)) {
        return chat;
      }

      if (record.history && typeof record.history === "object") {
        return record;
      }

      return null;
    },

    openWebUICurrentBranch(chatBody) {
      const history =
        chatBody && chatBody.history && typeof chatBody.history === "object"
          ? chatBody.history
          : null;
      const messagesById =
        history &&
        history.messages &&
        typeof history.messages === "object" &&
        !Array.isArray(history.messages)
          ? history.messages
          : null;

      if (messagesById) {
        const currentId = history.currentId || chatBody.currentId || "";
        if (currentId && messagesById[currentId]) {
          const chain = [];
          const seen = new Set();
          let messageId = currentId;

          while (messageId && !seen.has(messageId)) {
            const message = messagesById[messageId];
            if (!message) {
              break;
            }
            seen.add(messageId);
            chain.push(message);
            messageId = message.parentId || "";
          }

          chain.reverse();
          if (chain.length) {
            return chain;
          }
        }
      }

      if (chatBody && Array.isArray(chatBody.messages)) {
        return chatBody.messages;
      }

      return [];
    },

    openWebUIChatFromRecord(record) {
      const row = Array.isArray(record) ? record[0] : record;
      const chatBody = this.openWebUIChatBody(row);
      if (!chatBody) {
        return null;
      }

      const branch = this.openWebUICurrentBranch(chatBody);
      const messages = [];
      let pairIndex = 1;
      let stillGenerating = false;
      const chatModels = []
        .concat((chatBody && chatBody.models) || [])
        .concat((row && row.models) || []);
      const chatModel = this.openWebUIModelId(chatModels[0]);

      for (const message of branch) {
        if (!message || typeof message !== "object") {
          continue;
        }

        const author = this.openWebUIAuthor(message.role);
        if (!author) {
          continue;
        }

        const body = this.openWebUIMessageText(message);
        const thinking = author === "ai" ? this.openWebUIThinking(message) : "";
        if (!body && !thinking) {
          continue;
        }

        if (author === "ai" && message.done === false) {
          stillGenerating = true;
        }

        const responseId = message.id ? String(message.id) : "";
        messages.push({
          id: `${author}-${pairIndex}-${responseId || messages.length}`,
          responseId,
          author,
          contentHtml: null,
          contentMarkdown: body,
          contentText: body,
          thinking: thinking,
          modelMode: author === "ai" ? (this.openWebUIModelId(message.model) || chatModel) : "",
          uploads: this.openWebUIUploadList(message),
          timestamp: new Date(this.openWebUITimestamp(message.timestamp)),
          originalIndex: pairIndex,
        });

        if (author === "ai") {
          pairIndex += 1;
        }
      }

      if (!messages.length) {
        return null;
      }

      let rawTitle = "";
      if (row && typeof row.title === "string" && row.title.trim()) {
        rawTitle = row.title.trim();
      } else if (typeof chatBody.title === "string" && chatBody.title.trim()) {
        rawTitle = chatBody.title.trim();
      } else {
        rawTitle = (typeof document !== "undefined" && document.title) || DEFAULT_CHAT_TITLE;
      }

      const chatTitle =
        rawTitle.replace(/\s*[|–-]\s*Open WebUI\s*$/i, "").trim() ||
        DEFAULT_CHAT_TITLE;
      const parsed = Utils.parseChatTitleAndTags(chatTitle);
      const tags = parsed.tags.slice();
      const meta = row && row.meta && typeof row.meta === "object" ? row.meta : {};
      const metaTags = Array.isArray(meta.tags) ? meta.tags : [];

      for (const tag of metaTags) {
        let tagName = "";
        if (typeof tag === "string") {
          tagName = tag.trim();
        } else if (tag && typeof tag.name === "string") {
          tagName = tag.name.trim();
        }

        if (tagName && tags.indexOf(tagName) === -1) {
          tags.push(tagName);
        }
      }

      return {
        _raw_title: chatTitle,
        _source: "api",
        _incomplete: stillGenerating,
        title: parsed.title || DEFAULT_CHAT_TITLE,
        tags,
        author: OPEN_WEBUI,
        messages,
        messageCount: messages.filter((message) => message.author === "user").length,
        exportedAt: new Date(),
        exporterVersion: EXPORTER_VERSION,
        threadUrl: Utils.getCleanUrl(),
      };
    },

    extractOpenWebUIChatData() {
      const key = this.openWebUILocationKey();
      if (this._openWebUIChatKey !== key || !this._openWebUIChat) {
        return null;
      }
      return this._openWebUIChat;
    },

    scheduleOpenWebUILoad() {
      const key = this.openWebUILocationKey();
      if (this._openWebUILoadPromise && this._openWebUILoadKey === key) {
        return;
      }
      if (this._openWebUIRefreshTimer) {
        return;
      }

      const age = Date.now() - (this._openWebUICacheAt || 0);
      const sameChat =
        this._openWebUIChatKey === key && this._openWebUIChat;
      const wait = sameChat && age < 1500 ? 1500 - age : 0;

      this._openWebUIRefreshTimer = setTimeout(() => {
        this._openWebUIRefreshTimer = null;
        this.ensureOpenWebUIChat();
      }, wait);
    },

    async ensureOpenWebUIChat(options) {
      const force = !!(options && options.force);
      const key = this.openWebUILocationKey();
      if (
        !force &&
        this._openWebUIChat &&
        this._openWebUIChatKey === key &&
        Date.now() - this._openWebUICacheAt < 1500
      ) {
        return this._openWebUIChat;
      }
      if (this._openWebUILoadPromise && this._openWebUILoadKey === key) {
        return this._openWebUILoadPromise;
      }

      const run = (async () => {
        const chatId = this.openWebUIChatId();
        if (!chatId) {
          return null;
        }

        const record = await this.openWebUIRequestJson(
          `/api/v1/chats/${encodeURIComponent(chatId)}`
        );
        const data = record ? this.openWebUIChatFromRecord(record) : null;
        if (!data || !data.messages.length) {
          return null;
        }

        const previous =
          this._openWebUIChatKey === key ? this._openWebUIChat : null;
        const changed =
          !previous || !ChatExporter.sameMessageBodies(previous, data);
        this._openWebUIChat = data;
        this._openWebUIChatKey = key;
        this._openWebUICacheAt = Date.now();
        if (changed) {
          UIManager.generateOutlineContent();
        }
        return data;
      })();

      this._openWebUILoadKey = key;
      this._openWebUILoadPromise = run;
      try {
        return await run;
      } finally {
        if (this._openWebUILoadPromise === run) {
          this._openWebUILoadPromise = null;
        }
      }
    },

    sameMessageBodies(left, right) {
      if (!left || !right || left.messages.length !== right.messages.length) {
        return false;
      }
      for (let i = 0; i < left.messages.length; i++) {
        const a = left.messages[i];
        const b = right.messages[i];
        if (a.author !== b.author || a.contentText !== b.contentText) return false;
      }
      return true;
    },

    markdownForMessage(msg, turndownServiceInstance) {
      if (typeof msg.contentMarkdown === "string" && msg.contentMarkdown.trim()) {
        return msg.contentMarkdown.trim();
      }
      if (!msg.contentHtml || !turndownServiceInstance) {
        return msg.contentText || "";
      }
      try {
        return turndownServiceInstance.turndown(msg.contentHtml);
      } catch (e) {
        console.error(`Error converting AI message ${msg.id} to Markdown:`, e);
        return `[CONVERSION ERROR: Failed to render this section. Original content below]\n\n\`\`\`\n${msg.contentText}\n\`\`\`\n`;
      }
    },

    /**
     * Converts standardized chat data to Markdown format.
     * This function now expects a pre-filtered `chatData`.
     * @param {object} chatData - The standardized chat data (already filtered).
     * @param {TurndownService} turndownServiceInstance - Configured TurndownService.
     * @returns {{output: string, fileName: string}} Markdown string and filename.
     */
    formatToMarkdown(chatData, turndownServiceInstance, includeThoughts) {
      let toc = "";
      let content = "";
      let exportChatIndex = 0; // Initialize to 0 for sequential user message numbering

      chatData.messages.forEach((msg) => {
        if (msg.author === "user") {
          exportChatIndex++; // Increment only for user messages
          const preview = Utils.truncate(
            msg.contentText.replace(/\s+/g, " "),
            70
          );
          toc += `- [${exportChatIndex}: ${Utils.escapeMd(
            preview
          )}](#chat-${exportChatIndex})\n`;
          content +=
            `## chat-${exportChatIndex}\n\n> ` +
            msg.contentText.replace(/\n/g, "\n> ") +
            "\n\n";
        } else {
          let markdownContent = ChatExporter.markdownForMessage(
            msg,
            turndownServiceInstance
          );
          const trace = includeThoughts && typeof msg.thinking === "string" ? msg.thinking.trim() : "";
          if (trace) {
            markdownContent = markdownContent
              ? "**Thoughts**\n\n" + trace + "\n\n" + markdownContent
              : "**Thoughts**\n\n" + trace;
          }
          content += markdownContent + "\n\n" + MARKDOWN_BACK_TO_TOP_LINK;
        }
      });

      const localTime = Utils.formatLocalTime(chatData.exportedAt);

      const models = ChatExporter.grokModelsUsed(chatData);
      const modelYaml = models.length
        ? "models: [" + models.map((entry) => '"' + ChatExporter.grokModelLabel(entry).replace(/"/g, "") + '"').join(", ") + "]\n"
        : "";
      const yaml = `---\ntitle: "${chatData.title.replaceAll(
        '"',
        '\\"'
      )}"\ntags: [${chatData.tags.join(", ")}]\n${modelYaml}author: ${
        chatData.author
      }\ncount: ${
        chatData.messageCount
      }\nexporter: ${EXPORTER_VERSION}\ndate: ${localTime}\nurl: ${
        chatData.threadUrl
      }\n---\n`;
      const tocBlock = `## Table of Contents\n\n${toc.trim()}\n\n`;

      const finalOutput =
        yaml + `\n# ${chatData.title}\n\n` + tocBlock + content.trim() + "\n\n";

      const fileName = Utils.formatFileName(
        GM_getValue(GM_OUTPUT_FILE_FORMAT, OUTPUT_FILE_FORMAT_DEFAULT),
        chatData.title,
        chatData.tags,
        "md"
      );
      return {
        output: finalOutput,
        fileName: includeThoughts ? fileName.replace(/\.md$/i, ".thoughts.md") : fileName,
      };
    },

    /**
     * Control tokens for the training row. The row itself stays messages.
     * A loader picks one of these names and renders. It does not train the
     * other model's tokens.
     */
    trainingTemplates() {
      return {
        qwen: {
          id: "qwen",
          turnOpen: "<|im_start|>",
          turnClose: "<|im_end|>",
          thinkingOpen: "<think>\n",
          thinkingClose: "\n</think>\n\n",
          toolOpen: "<tool_call>\n",
          toolClose: "</tool_call>",
          functionOpen: "<function=",
          functionClose: "</function>",
          parameterOpen: "<parameter=",
          parameterClose: "</parameter>",
        },
        inkling: {
          id: "inkling",
          roles: {
            user: "<|message_user|>",
            assistant: "<|message_model|>",
            system: "<|message_system|>",
            tool: "<|message_tool|>",
          },
          thinkingOpen: "<|content_thinking|>\n",
          textOpen: "<|content_text|>\n",
          xmlOpen: "<|content_xml|>\n",
          turnClose: "<|end_message|>",
          toolDeclare: "tool_declare",
          effortSystem: "Thinking effort level: {value}",
          effort: {
            none: 0,
            minimal: 0.1,
            low: 0.2,
            medium: 0.7,
            high: 0.9,
            xhigh: 0.99,
          },
        },
      };
    },

    renderTrainingText(messages, templateName, effortName) {
      const template = this.trainingTemplates()[templateName];
      if (!template) return "";
      const rows = Array.isArray(messages) ? messages : [];
      const qwenTool = (call) => {
        const args = call && call.arguments && typeof call.arguments === "object" ? call.arguments : {};
        const params = Object.keys(args).map((name) => {
          const value = args[name];
          const text = typeof value === "string" ? value : JSON.stringify(value);
          return template.parameterOpen + name + ">\n" + text + "\n" + template.parameterClose;
        }).join("\n");
        return template.toolOpen + template.functionOpen + (call.name || "tool") + ">\n" + params + "\n" + template.functionClose + "\n" + template.toolClose;
      };
      if (template.id === "qwen") {
        return rows.map((message) => {
          const role = message.role || "user";
          let body = message.content || "";
          const trace = message.reasoning_content || "";
          if (role === "assistant" && trace) {
            body = template.thinkingOpen + trace + template.thinkingClose + body;
          }
          const calls = role === "assistant" && Array.isArray(message.tool_calls) ? message.tool_calls : [];
          if (calls.length) {
            const rendered = calls.map(qwenTool).join("\n");
            body = body ? body.replace(/\s+$/, "") + "\n" + rendered : rendered;
          }
          return template.turnOpen + role + "\n" + body + "\n" + template.turnClose;
        }).join("\n");
      }
      const roles = template.roles;
      const parts = [];
      if (effortName && template.effort && Object.prototype.hasOwnProperty.call(template.effort, effortName)) {
        const effortLine = template.effortSystem.replace("{value}", String(template.effort[effortName]));
        parts.push(roles.system + template.textOpen + effortLine + "\n" + template.turnClose);
      }
      for (const message of rows) {
        if (message.role === "tool") {
          parts.push(roles.tool + template.textOpen + (message.content || "") + "\n" + template.turnClose);
          continue;
        }
        const role = roles[message.role] || roles.user;
        const trace = message.reasoning_content || "";
        if (message.role === "assistant" && trace) {
          parts.push(role + template.thinkingOpen + trace + "\n" + template.turnClose);
        }
        const calls = message.role === "assistant" && Array.isArray(message.tool_calls) ? message.tool_calls : [];
        for (const call of calls) {
          const payload = JSON.stringify({
            name: call.name || "tool",
            arguments: call.arguments || {},
          });
          parts.push(role + template.xmlOpen + payload + "\n" + template.turnClose);
        }
        const text = message.content || "";
        if (text || (!trace && !calls.length)) {
          parts.push(role + template.textOpen + text + "\n" + template.turnClose);
        }
      }
      return parts.join("\n");
    },

    trainingRows(message) {
      const calls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
      const row = {
        role: message.role,
        content: message.content || "",
      };
      if (message.thinking) row.reasoning_content = message.thinking;
      if (message.role === "assistant" && message.model) row.model = message.model;
      if (message.modelVersion) row.modelVersion = message.modelVersion;
      if (!calls.length) return [row];
      const rows = [];
      for (let index = 0; index < calls.length; index++) {
        const call = calls[index];
        const callId = call.id || ("call-" + (index + 1));
        const assistant = {
          role: "assistant",
          content: "",
          tool_calls: [{
            id: callId,
            name: call.name,
            arguments: call.arguments || {},
          }],
        };
        if (index === 0 && message.thinking) assistant.reasoning_content = message.thinking;
        if (index === 0 && message.model) assistant.model = message.model;
        if (index === 0 && message.modelVersion) assistant.modelVersion = message.modelVersion;
        rows.push(assistant);
        if (!call.result) continue;
        rows.push({
          role: "tool",
          name: call.name,
          tool_call_id: callId,
          content: call.result,
        });
      }
      const answer = {
        role: "assistant",
        content: message.content || "",
      };
      if (message.model) answer.model = message.model;
      if (message.modelVersion) answer.modelVersion = message.modelVersion;
      rows.push(answer);
      return rows;
    },

    formatToJSON(chatData, turndownServiceInstance) {
      const processMessageContent = function (msg) {
        if (msg.author === "user") {
          return msg.contentText;
        }
        return ChatExporter.markdownForMessage(msg, turndownServiceInstance);
      };
      const jsonOutput = {
        title: chatData.title,
        tags: chatData.tags,
        author: chatData.author,
        count: chatData.messageCount,
        exporter: EXPORTER_VERSION,
        date: chatData.exportedAt.toISOString(),
        url: chatData.threadUrl,
        messages: chatData.messages.map((msg) => {
          const record = {
            id: msg.responseId
              ? `${msg.author}-${msg.responseId}`
              : msg.id.split("-").slice(0, 2).join("-"),
            author: msg.author,
            content: processMessageContent(msg),
          };
          if (msg.thinking && String(msg.thinking).trim()) record.thinking = String(msg.thinking).trim();
          return record;
        }),
      };

      const fileName = Utils.formatFileName(
        GM_getValue(GM_OUTPUT_FILE_FORMAT, OUTPUT_FILE_FORMAT_DEFAULT),
        chatData.title,
        chatData.tags,
        "json"
      );

      return {
        output: JSON.stringify(jsonOutput, null, 2),
        fileName: fileName,
      };
    },

    async formatToTrain(chatData, turndownServiceInstance) {
      UIManager.setExportStatus("Writing the markdown", 0.55);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const markdown = ChatExporter.formatToMarkdown(chatData, turndownServiceInstance, false);
      const markdownWithThoughts = ChatExporter.formatToMarkdown(chatData, turndownServiceInstance, true);
      const model = chatData.author || CURRENT_PLATFORM;
      const wants = chatUploadWants(chatData);
      const catalogFor = () => uploadCatalog().concat(ChatExporter.priorHeldRecords());
      const needsPrompt = wants.some((wanted) => !uploadNameExcluded(wanted) && !preferredCopy(wanted, catalogFor()));
      if (needsPrompt) {
        UIManager.setExportStatus("Waiting for files", null);
        const proceed = await promptForMissingUploads(wants);
        if (!proceed) return null;
      }
      UIManager.setExportStatus("Reading the files you kept", 0.7);
      const ready = [];
      const seenKeys = new Set();
      for (let index = 0; index < wants.length; index++) {
        const picked = preferredCopy(wants[index], catalogFor());
        if (!picked || seenKeys.has(picked.key)) continue;
        seenKeys.add(picked.key);
        UIManager.setExportStatus(
          "Reading " + (index + 1) + "/" + wants.length + " · " + fileBaseName(picked.name),
          0.7 + (0.12 * (index + 1)) / Math.max(wants.length, 1)
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        let record = uploadStore.get(picked.key) || picked;
        if (!record.bytes && record.file) record = await readHeldRecord(record);
        if (!record.bytes) {
          const loaded = await readStoredUpload(record);
          if (loaded && loaded.bytes) record = loaded;
        }
        if (record && record.bytes) ready.push(record);
      }
      UIManager.setExportStatus("Pairing turns", 0.86);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const claimed = new Set();
      const claimHeld = (wanted) => {
        if (uploadNameExcluded(wanted)) return null;
        for (const record of ready) {
          if (claimed.has(record.key) || !record.bytes) continue;
          if (fileBaseName(record.name) !== fileBaseName(wanted.name)) continue;
          claimed.add(record.key);
          return record;
        }
        return null;
      };
      const usedZipNames = new Set();
      const zipPathFor = (name) => {
        const cleaned = String(name || "file").replace(/[\\/:*?"<>|]/g, "_").trim() || "file";
        let candidate = cleaned;
        let suffix = 2;
        while (usedZipNames.has(candidate)) {
          const dot = cleaned.lastIndexOf(".");
          candidate = dot > 0
            ? cleaned.slice(0, dot) + "-" + suffix + cleaned.slice(dot)
            : cleaned + "-" + suffix;
          suffix += 1;
        }
        usedZipNames.add(candidate);
        return "files/" + candidate;
      };
      const describeUpload = (wanted) => {
        if (uploadNameExcluded(wanted)) {
          return {
            name: wanted.name,
            mediaType: wanted.mediaType || "",
            bytes: wanted.size || 0,
            kind: "binary",
            stored: false,
            reason: "excluded",
          };
        }
        const heldRecord = claimHeld(wanted);
        const rawBytes = heldRecord && heldRecord.bytes;
        const mediaType = (heldRecord && heldRecord.mediaType) || wanted.mediaType || "";
        const kind = uploadKind(wanted.name, mediaType, rawBytes);
        const described = {
          name: wanted.name,
          mediaType: mediaType,
          bytes: heldRecord ? heldRecord.size : (wanted.size || 0),
          kind: kind,
          stored: !!rawBytes,
        };
        if (!rawBytes) {
          described.reason = (heldRecord && heldRecord.reason) || "not-held";
          return described;
        }
        described.path = zipPathFor(wanted.name);
        described.zipBytes = rawBytes;
        described.modified = heldRecord.lastModified || 0;
        if (kind === "text") {
          described.content = new TextDecoder("utf-8", { fatal: false }).decode(rawBytes);
        }
        return described;
      };
      const uploadsFor = (msg, content) => {
        const wanted = Array.isArray(msg.uploads) ? msg.uploads.slice() : [];
        const seen = new Set(wanted.map((item) => item && item.name).filter(Boolean));
        if (msg.author === "user") {
          for (const record of ready) {
            if (!record.name || record.name.length < 3 || seen.has(record.name)) continue;
            if (String(content || "").indexOf(record.name) === -1) continue;
            wanted.push({
              name: record.name,
              size: record.size,
              mediaType: record.mediaType,
            });
            seen.add(record.name);
          }
        }
        return wanted.filter((item) => item && item.name).map(describeUpload);
      };
      const publicFile = (file) => {
        const copy = {
          name: file.name,
          mediaType: file.mediaType,
          bytes: file.bytes,
          kind: file.kind,
          stored: file.stored,
        };
        if (file.path) copy.path = file.path;
        if (file.reason) copy.reason = file.reason;
        if (typeof file.content === "string") copy.content = file.content;
        return copy;
      };
      const fileNote = (file) => {
        if (file.kind === "text" && typeof file.content === "string") {
          return "[file " + file.name + "]\n" + file.content;
        }
        return "[file " + file.name + "]";
      };
      const messages = [];
      const turns = [];
      const zipFiles = [];
      let pendingUser = "";
      let pendingFiles = [];
      chatData.messages.forEach((msg) => {
        const isUser = msg.author === "user";
        let content = isUser
          ? (msg.contentText || "")
          : ChatExporter.markdownForMessage(msg, turndownServiceInstance);
        const files = uploadsFor(msg, content);
        for (const file of files) {
          if (file.zipBytes) {
            zipFiles.push({ name: file.path, bytes: file.zipBytes, modified: file.modified || 0 });
          }
        }
        if (isUser && files.length) {
          const notes = files
            .filter((file) => content.indexOf("[file " + file.name + "]") === -1)
            .map(fileNote)
            .join("\n\n");
          if (notes) content = content ? content + "\n\n" + notes : notes;
        }
        const record = {
          role: isUser ? "user" : "assistant",
          content: content,
        };
        if (msg.responseId) record.id = msg.responseId;
        if (!isUser) {
          const mode = msg.modelMode || "";
          const entry = mode ? ChatExporter.grokModelCatalog().get(mode) : null;
          record.model = mode || model;
          record.modelName = (entry && entry.name) || msg.modelName || "";
          record.modelVersion = (entry && entry.version) || msg.modelVersion || "";
          if (!record.modelName) delete record.modelName;
          if (!record.modelVersion) delete record.modelVersion;
        }
        if (msg._interrupted) record.interrupted = true;
        const trace = !isUser && typeof msg.thinking === "string" ? msg.thinking.trim() : "";
        if (trace) record.thinking = trace;
        if (Array.isArray(msg.toolCalls) && msg.toolCalls.length) record.toolCalls = msg.toolCalls;
        if (files.length) record.files = files.map(publicFile);
        messages.push(record);
        if (isUser) {
          pendingUser = pendingUser ? pendingUser + "\n\n" + content : content;
          pendingFiles = pendingFiles.concat(files.map(publicFile));
          return;
        }
        turns.push({
          input: pendingUser,
          files: pendingFiles,
          outputs: [{
            model: record.model || model,
            modelVersion: record.modelVersion || "",
            content: content,
            thinking: trace,
            toolCalls: record.toolCalls || [],
            interrupted: msg._interrupted === true,
          }],
        });
        pendingUser = "";
        pendingFiles = [];
      });
      const dataset = {
        schema: 3,
        source: {
          platform: model,
          title: chatData.title,
          url: chatData.threadUrl,
          conversationId: ChatExporter.conversationKey(chatData.threadUrl),
          exportedAt: chatData.exportedAt.toISOString(),
          exporter: EXPORTER_VERSION,
          incomplete: chatData._incomplete === true,
          models: ChatExporter.grokModelsUsed(chatData).map((entry) => ({
            id: entry.id,
            name: entry.name,
            version: entry.version,
            badge: entry.badge,
            label: ChatExporter.grokModelLabel(entry),
          })),
        },
        training: {
          reasoningField: "reasoning_content",
          toolField: "tool_calls",
          templates: ChatExporter.trainingTemplates(),
        },
        messages: messages,
        turns: turns,
      };
      const trainMessages = [];
      for (const message of messages) {
        const rows = ChatExporter.trainingRows(message);
        for (const row of rows) trainMessages.push(row);
      }
      const trainLine = JSON.stringify({
        templates: ChatExporter.trainingTemplates(),
        messages: trainMessages,
      }) + "\n";
      const base = markdown.fileName.replace(/\.md$/i, "");
      return {
        zipName: base + ".7z",
        files: [
          { name: markdown.fileName, text: markdown.output },
          { name: markdownWithThoughts.fileName, text: markdownWithThoughts.output },
          { name: base + ".train.jsonl", text: trainLine },
          { name: base + ".dataset.json", text: JSON.stringify(dataset, null, 2) },
        ].concat(zipFiles),
      };
    },

    /**
     * This function setups the rules for turndownServiceInstance
     * @param {TurndownService} turndownServiceInstance - Configured TurndownService.
     */
    setupTurndownRules(turndownServiceInstance) {
      if (CURRENT_PLATFORM === BRAVE) {
        turndownServiceInstance.addRule("braveDropChrome", {
          filter: (node) =>
            node.nodeName === "BUTTON" ||
            node.nodeName === "SVG" ||
            (node.classList &&
              (node.classList.contains("inline-citation") ||
                node.classList.contains("user-message-actions") ||
                node.classList.contains("tap-followups"))),
          replacement: () => "",
        });
      }
      if (CURRENT_PLATFORM === CHATGPT) {
        turndownServiceInstance.addRule("chatgptRemoveReactions", {
          filter: (node) =>
            node.nodeName === "DIV" &&
            // Check for the language div (2nd child).
            node.querySelector(
              ':scope > div:nth-child(1) > button[data-testid="copy-turn-action-button"]'
            ),
          replacement: () => "",
        });
        turndownServiceInstance.addRule("chatgptRemoveH6ChatGPTSaid", {
          filter: (node) =>
            node.nodeName === "H6" &&
            node.classList.contains("sr-only") &&
            node.textContent.trim().toLowerCase().startsWith("chatgpt said"),
          replacement: () => "",
        });
      }

      if (CURRENT_PLATFORM === COPILOT) {
        turndownServiceInstance.addRule("copilotRemoveReactions", {
          filter: (node) =>
            node.matches('[data-testid="message-item-reactions"]'),
          replacement: () => "",
        });

        // This single rule handles the entire Copilot code block structure.
        turndownServiceInstance.addRule("copilotCodeBlock", {
          filter: function (node, options) {
            // Filter for the grandparent div of the pre element using more concise CSS selectors.
            return (
              node.nodeName === "DIV" &&
              // Removed strict child combinator (>) to handle new nested flex div
              node.querySelector(":scope > div:nth-child(1) span") &&
              // Check for the code block div (3rd child) with a direct <pre> child.
              node.querySelector(":scope > div:nth-child(2) > div > pre")
            );
          },
          replacement: function (content, node) {
            // Get the language from the span inside the first child div.
            const languageNode = node.querySelector(
              ":scope > div:nth-child(1) span"
            );
            const language = languageNode
              ? languageNode.textContent.trim().toLowerCase()
              : "";

            // Get the code content from the pre > code element within the second child div.
            const codeNode = node.querySelector(
              ":scope > div:nth-child(2) > div > pre > code"
            );
            if (!codeNode) return "";

            const codeText = codeNode.textContent || "";

            return "\n\n```" + language + "\n" + codeText + "\n```\n\n";
          },
        });

        turndownServiceInstance.addRule("copilotFooterLinks", {
          filter: function (node, options) {
            // Footer links for each message is an <a> with children: span, img, and span
            // Use the last span content as text
            return (
              node.nodeName === "A" &&
              node.querySelector(":scope > span:nth-child(1)") &&
              node.querySelector(":scope > img:nth-child(2)") &&
              node.querySelector(":scope > span:nth-child(3)")
            );
          },
          replacement: function (content, node) {
            // Get the link text from last span.
            const lastSpan = node.querySelector(":scope > span:nth-child(3)");
            const linkText = lastSpan
              ? lastSpan.textContent.trim()
              : node.getAttribute("href");

            return `[${linkText}](${node.getAttribute("href")}) `;
          },
        });
      }

      turndownServiceInstance.addRule("lineBreak", {
        filter: "br",
        replacement: () => "  \n",
      });

      turndownServiceInstance.addRule("heading", {
        filter: ["h1", "h2", "h3", "h4", "h5", "h6"],
        replacement: (content, node) => {
          const hLevel = Number(node.nodeName.charAt(1));
          return `\n\n${"#".repeat(hLevel)} ${content}\n\n`;
        },
      });

      // Custom rule for list items to ensure proper nesting and markers
      turndownServiceInstance.addRule("customLi", {
        filter: "li",
        replacement: function (content, node) {
          let processedContent = content.trim();

          // Heuristic: If content contains multiple lines and the second line
          // looks like a list item, ensure a double newline for nested lists.
          if (processedContent.length > 0) {
            const lines = processedContent.split("\n");
            if (lines.length > 1 && /^\s*[-*+]|^[0-9]+\./.test(lines[1])) {
              processedContent = lines.join("\n\n").trim();
            }
          }

          let listItemMarkdown;
          if (node.parentNode.nodeName === "UL") {
            let indent = "";
            let liAncestorCount = 0;
            let parent = node.parentNode;

            // Calculate indentation for nested unordered lists
            while (parent) {
              if (parent.nodeName === "LI") {
                liAncestorCount++;
              }
              parent = parent.parentNode;
            }
            for (let i = 0; i < liAncestorCount; i++) {
              indent += "    "; // 4 spaces per nesting level
            }
            listItemMarkdown = `${indent}${turndownServiceInstance.options.bulletListMarker} ${processedContent}`;
          } else if (node.parentNode.nodeName === "OL") {
            // Get the correct index for ordered list items
            const siblings = Array.from(node.parentNode.children).filter(
              (child) => child.nodeName === "LI"
            );
            const index = siblings.indexOf(node);
            listItemMarkdown = `${index + 1}. ${processedContent}`;
          } else {
            listItemMarkdown = processedContent; // Fallback
          }
          // Always add a newline after each list item for separation
          return listItemMarkdown + "\n";
        },
      });

      if (CURRENT_PLATFORM === CLAUDE) {
        // This single rule handles the entire Claude code block structure.
        turndownServiceInstance.addRule("claudeCodeBlock", {
          filter: function (node, options) {
            // Filter for the grandparent div of the pre element using more concise CSS selectors.
            return (
              node.nodeName === "DIV" &&
              // Check for the language div (2nd child).
              node.querySelector(":scope > div:nth-child(2)") &&
              // Check for the code block div (3rd child) with a direct <pre> child.
              node.querySelector(":scope > div:nth-child(3) > pre > code")
            );
          },
          replacement: function (content, node) {
            // Get the language from the second child div.
            const languageNode = node.querySelector(
              ":scope > div:nth-child(2)"
            );
            const language = languageNode
              ? languageNode.textContent.trim().toLowerCase()
              : "";

            // Get the code content from the pre > code element within the third child div.
            const codeNode = node.querySelector(
              ":scope > div:nth-child(3) > pre > code"
            );
            if (!codeNode) return "";

            const codeText = codeNode.textContent || "";

            return "\n\n```" + language + "\n" + codeText + "\n```\n\n";
          },
        });
      }

      if (CURRENT_PLATFORM === GROK) {
        // Fix for single-line preview (Preserve pre-wrap newlines)
        turndownServiceInstance.addRule("grokPreserveNewlines", {
          filter: (node) => {
            return (
              node.nodeName === "P" &&
              node.getAttribute("style")?.includes("white-space: pre-wrap")
            );
          },
          replacement: (content) => {
            // Adds two spaces at the end of lines to force a hard break in MD
            const preservedContent = content.trim().replace(/\n/g, "\n\n");
            return `\n\n${preservedContent}\n\n`;
          },
        });

        turndownServiceInstance.addRule("grokCodeBlock", {
          filter: function (node) {
            return (
              node.nodeName === "DIV" &&
              node.getAttribute("data-testid") === "code-block"
            );
          },
          replacement: function (content, node) {
            const langSpan = node.querySelector(".font-mono.text-xs");
            const rawLang = langSpan
              ? langSpan.textContent.trim().toLowerCase()
              : "";
            const lang = rawLang === "text" ? "" : rawLang;

            // Case 1: <pre> was rendered and the pre rule already produced
            // a fenced block inside content — extract it and re-wrap with correct lang.
            const existingFence = content.match(/```[\w]*\n([\s\S]*?)\n```/);
            if (existingFence) {
              const codeText = existingFence[1].trim();
              if (codeText) return `\n\`\`\`${lang}\n${codeText}\n\`\`\`\n\n`;
            }

            // Case 2: Grok lazy-renders <pre><code> for off-screen blocks.
            // The code text is still in `content` as raw concatenated text nodes,
            // prefixed by the lang label and Grok UI button labels.
            // Strip them from the start to isolate the code.
            let codeText = content;
            if (langSpan) {
              const langLabel = langSpan.textContent.trim();
              if (codeText.startsWith(langLabel)) {
                codeText = codeText.slice(langLabel.length);
              }
            }
            // Strip leading Grok UI button labels (vary by block type)
            codeText = codeText.replace(/^(Collapse|Run|Copy|Wrap)+/, "");
            codeText = codeText.trim();

            if (!codeText) return "";
            return `\n\`\`\`${lang}\n${codeText}\n\`\`\`\n\n`;
          },
        });
      }

      turndownServiceInstance.addRule("code", {
        filter: "code",
        replacement: (content, node) => {
          if (node.parentNode.nodeName === "PRE") return content;

          // Prevent wrapping in single backticks if the code is inside a Grok code block
          if (
            typeof CURRENT_PLATFORM !== "undefined" &&
            CURRENT_PLATFORM === GROK
          ) {
            if (node.closest && node.closest('[data-testid="code-block"]')) {
              return content;
            }
          }

          return `\`${content}\``;
        },
      });

      // Rule for preformatted code blocks
      turndownServiceInstance.addRule("pre", {
        filter: "pre",
        replacement: (content, node) => {
          let lang = "";
          let codeText = "";

          // 1. GEMINI STRICT ISOLATION
          if (
            typeof CURRENT_PLATFORM !== "undefined" &&
            CURRENT_PLATFORM === GEMINI
          ) {
            const geminiCodeBlockParent = node.closest(".code-block");
            if (geminiCodeBlockParent) {
              const geminiLanguageSpan = geminiCodeBlockParent.querySelector(
                ".code-block-decoration span"
              );
              if (geminiLanguageSpan && geminiLanguageSpan.textContent.trim()) {
                lang = geminiLanguageSpan.textContent.trim();
              }
            }
          }

          // 2. CHATGPT STRICT ISOLATION (Optimized for CodeMirror 6)
          if (
            typeof CURRENT_PLATFORM !== "undefined" &&
            CURRENT_PLATFORM === CHATGPT
          ) {
            const chatgptLanguageDiv = node.querySelector(
              ".text-token-text-primary, .flex.items-center.text-token-text-secondary, .text-xs.font-sans"
            );
            if (chatgptLanguageDiv) {
              const firstSpan = chatgptLanguageDiv.querySelector("span");
              lang = firstSpan
                ? firstSpan.textContent.trim()
                : chatgptLanguageDiv.textContent
                    .replace(/Copy code|Run/gi, "")
                    .trim();
            }

            const cmContent = node.querySelector(".cm-content");
            if (cmContent) {
              // .innerText is better than .textContent here because it
              // respects the line breaks generated by the editor's divs/blocks
              codeText = cmContent.innerText;
            }
          }

          // 3. UNIVERSAL FALLBACK (Claude, Copilot, and standard markdown)
          const codeElement = node.querySelector("code");

          // Only extract from <code> if platform-specific logic (ChatGPT/Gemini) didn't already find code
          if (!codeText && codeElement) {
            codeText = codeElement.textContent;
          }

          // If no code text was found via any method, return the original content
          if (!codeText && !codeElement) return content;

          // Standard language detection from <code> class if not already set by header logic
          if (!lang && codeElement && codeElement.className) {
            const match = codeElement.className.match(/language-(\w+)/);
            if (match) lang = match[1];
          }

          // Final cleanup and fence construction
          const cleanCode = (codeText || "").trim();
          const safeLang = (lang || "").toLowerCase();

          let prefix = "\n";
          let prevSibling = node.previousElementSibling;
          if (prevSibling && prevSibling.nodeName === "P") {
            let parentLi = prevSibling.closest("li");
            if (parentLi && parentLi.contains(node)) {
              prefix = "\n\n";
            }
          }

          return `${prefix}\`\`\`${safeLang}\n${cleanCode}\n\`\`\`\n`;
        },
      });

      turndownServiceInstance.addRule("strong", {
        filter: ["strong", "b"],
        replacement: (content) => `**${content}**`,
      });

      turndownServiceInstance.addRule("em", {
        filter: ["em", "i"],
        replacement: (content) => `_${content}_`,
      });

      turndownServiceInstance.addRule("blockQuote", {
        filter: "blockquote",
        replacement: (content) =>
          content
            .trim()
            .split("\n")
            .map((l) => `> ${l}`)
            .join("\n"),
      });

      turndownServiceInstance.addRule("link", {
        filter: "a",
        replacement: (content, node) =>
          `[${content}](${node.getAttribute("href")})`,
      });

      turndownServiceInstance.addRule("strikethrough", {
        filter: (node) => node.nodeName === "DEL",
        replacement: (content) => `~~${content}~~`,
      });

      // Rule for HTML tables to Markdown table format
      turndownServiceInstance.addRule("table", {
        filter: "table",
        replacement: function (content, node) {
          const headerRows = Array.from(node.querySelectorAll("thead tr"));
          const bodyRows = Array.from(node.querySelectorAll("tbody tr"));
          const footerRows = Array.from(node.querySelectorAll("tfoot tr"));

          let allRowsContent = [];

          const getRowCellsContent = (rowElement) => {
            const cells = Array.from(rowElement.querySelectorAll("th, td"));
            return cells.map((cell) =>
              cell.textContent.replace(/\s+/g, " ").trim()
            );
          };

          if (headerRows.length > 0) {
            allRowsContent.push(getRowCellsContent(headerRows[0]));
          }

          bodyRows.forEach((row) => {
            allRowsContent.push(getRowCellsContent(row));
          });

          footerRows.forEach((row) => {
            allRowsContent.push(getRowCellsContent(row));
          });

          if (allRowsContent.length === 0) {
            return "";
          }

          const isFirstRowAHeader = headerRows.length > 0;
          const maxCols = Math.max(...allRowsContent.map((row) => row.length));

          const paddedRows = allRowsContent.map((row) => {
            const paddedRow = [...row];
            while (paddedRow.length < maxCols) {
              paddedRow.push("");
            }
            return paddedRow;
          });

          let markdownTable = "";

          if (isFirstRowAHeader) {
            markdownTable += "| " + paddedRows[0].join(" | ") + " |\n";
            markdownTable += "|" + Array(maxCols).fill("---").join("|") + "|\n";
            for (let i = 1; i < paddedRows.length; i++) {
              markdownTable += "| " + paddedRows[i].join(" | ") + " |\n";
            }
          } else {
            for (let i = 0; i < paddedRows.length; i++) {
              markdownTable += "| " + paddedRows[i].join(" | ") + " |\n";
              if (i === 0) {
                markdownTable +=
                  "|" + Array(maxCols).fill("---").join("|") + "|\n";
              }
            }
          }

          return markdownTable.trim();
        },
      });

      // Universal rule for paragraph tags with a fix for list item newlines
      turndownServiceInstance.addRule("paragraph", {
        filter: "p",
        replacement: (content, node) => {
          if (!content.trim()) return ""; // Ignore empty paragraphs

          let currentNode = node.parentNode;
          while (currentNode) {
            // If inside TH or TR (table headers/rows), suppress newlines.
            if (PARAGRAPH_FILTER_PARENT_NODES.includes(currentNode.nodeName)) {
              return content;
            }
            // If inside an LI (list item), add a single newline for proper separation.
            if (currentNode.nodeName === "LI") {
              return content + "\n";
            }
            currentNode = currentNode.parentNode;
          }
          // For all other cases, add double newlines for standard paragraph separation.
          return `\n\n${content}\n\n`;
        },
      });

      // ChatGPT-specific rules for handling unique elements/classes
      if (CURRENT_PLATFORM === CHATGPT) {
        turndownServiceInstance.addRule("popup-div", {
          filter: (node) =>
            node.nodeName === "DIV" &&
            node.classList.contains(CHATGPT_POPUP_DIV_CLASS),
          replacement: (content) => {
            // Convert HTML content of popups to a code block
            const textWithLineBreaks = content
              .replace(/<br\s*\/?>/gi, "\n")
              .replace(/<\/(p|div|h[1-6]|ul|ol|li)>/gi, "\n")
              .replace(/<(?:p|div|h[1-6]|ul|ol|li)[^>]*>/gi, "\n")
              .replace(/<\/?[^>]+(>|$)/g, "")
              .replace(/\n+/g, "\n");
            return "\n```\n" + textWithLineBreaks + "\n```\n";
          },
        });
        turndownServiceInstance.addRule("buttonWithSpecificClass", {
          filter: (node) =>
            node.nodeName === "BUTTON" &&
            node.classList.contains(CHATGPT_BUTTON_SPECIFIC_CLASS),
          replacement: (content) =>
            content.trim() ? `__${content}__\n\n` : "",
        });
        // turndownServiceInstance.addRule("remove-img", {
        //   filter: "img",
        //   replacement: () => "", // Remove image tags
        // });
      }

      // Gemini specific rule to remove language labels from being processed as content
      if (CURRENT_PLATFORM === GEMINI) {
        turndownServiceInstance.addRule("geminiCodeLanguageLabel", {
          filter: (node) =>
            node.nodeName === "SPAN" &&
            node.closest(".code-block-decoration") &&
            node.textContent.trim().length > 0, // Ensure it's not an an empty span
          replacement: () => "", // Replace with empty string
        });
      }

      turndownServiceInstance.addRule("images", {
        filter: (node) => node.nodeName === "IMG",
        replacement: (content, node) => {
          const src = node.getAttribute("src") || "";
          const alt = node.alt || "";
          return src ? `![${alt}](${src})` : "";
        },
      });

      // Generic rule for subscript
      turndownServiceInstance.addRule("sub", {
        filter: ["sub"],
        replacement: (content) => {
          return content.trim() ? `<sub>${content}</sub>` : "";
        },
      });

      // Generic rule for superscript
      turndownServiceInstance.addRule("sup", {
        filter: ["sup"],
        replacement: (content) => {
          return content.trim() ? `<sup>${content}</sup>` : "";
        },
      });
    },

    conversationKey(url) {
      const text = String(url || "");
      const privateId = text.match(/\/(?:c|chat)\/([0-9a-f-]{36})/i);
      if (privateId) return privateId[1].toLowerCase();
      const share = text.match(/\/share\/([^/?#]+)/i);
      if (share) return "share:" + share[1];
      return "";
    },

    grokModelCatalog() {
      if (this._modelCatalog && this._modelCatalogAt && Date.now() - this._modelCatalogAt < 60000) {
        return this._modelCatalog;
      }
      const catalog = new Map();
      const text = document.documentElement ? document.documentElement.innerHTML : "";
      const pattern = /\{"id":"(auto|fast|expert|heavy|build)","title":"([^"]*)","description":"([^"]*)","badgeText":"([^"]*)"/g;
      let match = pattern.exec(text);
      while (match) {
        if (!catalog.has(match[1])) {
          const description = match[3].replace(/\\u0026/g, "&").trim();
          const versionMatch = description.match(/Grok\s+\d+(?:\.\d+)?(?:\s+\w+)?/);
          catalog.set(match[1], {
            id: match[1],
            name: match[2],
            description: description,
            badge: match[4].trim(),
            version: versionMatch ? versionMatch[0].trim() : "",
          });
        }
        match = pattern.exec(text);
      }
      this._modelCatalog = catalog;
      this._modelCatalogAt = Date.now();
      return catalog;
    },

    grokModelLabel(entry) {
      if (!entry) return "";
      const name = entry.badge ? entry.name + " " + entry.badge : entry.name;
      return entry.version ? name + " · " + entry.version : name;
    },

    grokModelsUsed(chatData) {
      const catalog = this.grokModelCatalog();
      const found = [];
      ((chatData && chatData.messages) || []).forEach((msg) => {
        const id = msg && (msg.modelMode || msg.modelName);
        if (!id || found.some((entry) => entry.id === id)) return;
        const known = msg.modelMode ? catalog.get(msg.modelMode) : null;
        found.push(known || {
          id: id,
          name: (msg && msg.modelName) || id,
          version: (msg && msg.modelVersion) || "",
          badge: "",
          description: "",
        });
      });
      if (found.length) return found;
      const ids = [];
      const trigger = document.getElementById("model-select-trigger");
      const label = trigger ? trigger.getAttribute("aria-label") || "" : "";
      const selected = (label.match(/Model:\s*(.+)/) || [])[1];
      if (selected) {
        catalog.forEach((entry) => {
          if (entry.name === selected.trim()) ids.push(entry.id);
        });
      }
      return ids.map((id) => catalog.get(id) || { id: id, name: id, version: "", badge: "", description: "" });
    },

    priorMessageText(msg) {
      let text = String((msg && (msg.contentText || msg.content || msg.contentMarkdown)) || "");
      const fileAt = text.search(/\n+\[file /);
      if (fileAt >= 0) text = text.slice(0, fileAt);
      return text.replace(/\s+/g, " ").trim();
    },

    priorTurns(messages) {
      const turns = [];
      let current = null;
      (messages || []).forEach((msg) => {
        const role = msg.role || (msg.author === "user" ? "user" : "assistant");
        if (role === "user" || !current) {
          if (role !== "user" && current) {
            current.assistants.push(msg);
            return;
          }
          if (current) turns.push(current);
          current = { users: role === "user" ? [msg] : [], assistants: role === "user" ? [] : [msg] };
          return;
        }
        current.assistants.push(msg);
      });
      if (current) turns.push(current);
      return turns;
    },

    priorTurnKey(turn) {
      return (turn.users || []).map((msg) => ChatExporter.priorMessageText(msg)).join("\n");
    },

    priorResponseId(msg) {
      const value = msg && (msg.responseId || msg.id) || "";
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
        ? value.toLowerCase()
        : "";
    },

    liveFromPrior(record, index) {
      const role = record.role || (record.author === "user" ? "user" : "assistant");
      const author = role === "user" ? "user" : "ai";
      const text = record.content || record.contentText || record.contentMarkdown || "";
      return {
        id: "prior-" + index + "-" + (ChatExporter.priorResponseId(record) || "row"),
        responseId: ChatExporter.priorResponseId(record),
        author: author,
        contentHtml: null,
        contentMarkdown: text,
        contentText: text,
        thinking: record.thinking || "",
        uploads: Array.isArray(record.files)
          ? record.files.filter((file) => file && file.name).map((file) => ({
              name: file.name,
              size: Number(file.bytes) || 0,
              mediaType: file.mediaType || "",
            }))
          : [],
        _prior: true,
        timestamp: new Date(0),
      };
    },

    // Line a prior export up in front of this chat. Questions are the key.
    // A regenerated answer has different text and a different id, so it is
    // not what decides the seam. The prior only extends the head.
    lineUpPrior(currentMessages, priorMessages, currentUrl, priorUrl) {
      const current = currentMessages || [];
      const prior = priorMessages || [];
      const none = { earlier: [], earlierCount: 0, shared: 0, status: "no shared questions", use: false };
      if (!current.length || !prior.length) return none;
      const currentIds = current.map((msg) => ChatExporter.priorResponseId(msg)).filter(Boolean);
      const priorIds = prior.map((msg) => ChatExporter.priorResponseId(msg));
      const priorIdAt = new Map();
      priorIds.forEach((id, index) => {
        if (id && !priorIdAt.has(id)) priorIdAt.set(id, index);
      });
      if (currentIds.length && priorIdAt.size) {
        let shared = 0;
        for (let index = 0; index < current.length; index++) {
          const id = ChatExporter.priorResponseId(current[index]);
          if (id && priorIdAt.has(id)) shared += 1;
        }
        const firstCurrent = ChatExporter.priorResponseId(current[0]);
        if (shared >= 1 && firstCurrent && priorIdAt.has(firstCurrent)) {
          const head = prior.slice(0, priorIdAt.get(firstCurrent)).map(ChatExporter.liveFromPrior);
          return {
            earlier: head,
            earlierCount: head.length,
            shared: shared,
            status: head.length ? head.length + " earlier messages, matched on turn id" : "already in this chat",
            use: head.length > 0,
          };
        }
      }
      const currentTurns = ChatExporter.priorTurns(current);
      const priorTurns = ChatExporter.priorTurns(prior);
      const currentKeys = currentTurns.map(ChatExporter.priorTurnKey);
      const priorKeys = priorTurns.map(ChatExporter.priorTurnKey);
      let best = null;
      for (let i = 0; i < priorKeys.length; i++) {
        for (let j = 0; j < currentKeys.length; j++) {
          if (!priorKeys[i] || priorKeys[i] !== currentKeys[j]) continue;
          let len = 0;
          while (
            i + len < priorKeys.length &&
            j + len < currentKeys.length &&
            priorKeys[i + len] &&
            priorKeys[i + len] === currentKeys[j + len]
          ) len += 1;
          if (!best || len > best.len || (len === best.len && j < best.j)) best = { i: i, j: j, len: len };
        }
      }
      const keysDiffer = ChatExporter.conversationKey(currentUrl) && ChatExporter.conversationKey(priorUrl)
        && ChatExporter.conversationKey(currentUrl) !== ChatExporter.conversationKey(priorUrl);
      const longEnough = best && best.len === 1 && priorKeys[best.i] && priorKeys[best.i].length >= 120;
      const strong = best && (best.len >= 2 || (longEnough && !keysDiffer));
      if (!strong || best.j !== 0) {
        return best && best.j !== 0
          ? { earlier: [], earlierCount: 0, shared: best.len, status: "overlap is not the start of this chat", use: false }
          : none;
      }
      if (best.i === 0) {
        return { earlier: [], earlierCount: 0, shared: best.len, status: "already in this chat", use: false };
      }
      const head = [];
      priorTurns.slice(0, best.i).forEach((turn) => {
        turn.users.concat(turn.assistants).forEach((msg) => head.push(ChatExporter.liveFromPrior(msg, head.length)));
      });
      const note = keysDiffer ? " (different link)" : "";
      return {
        earlier: head,
        earlierCount: head.length,
        shared: best.len,
        status: head.length + " earlier messages, matched on " + best.len + " questions" + note,
        use: head.length > 0,
      };
    },

    chatForPriorMatch() {
      const usable = (chat) => chat && chat.messages && chat.messages.length;
      if (CURRENT_PLATFORM === GROK && usable(this._grokFullChat)) return this._grokFullChat;
      if (CURRENT_PLATFORM === CHATGPT && usable(this._chatgptFullChat)) return this._chatgptFullChat;
      if (CURRENT_PLATFORM === CLAUDE && usable(this._claudeFullChat)) return this._claudeFullChat;
      if (CURRENT_PLATFORM === OPEN_WEBUI && usable(this._openWebUIChat)) return this._openWebUIChat;
      if (usable(this._currentChatData)) return this._currentChatData;
      return null;
    },

    priorHeldRecords() {
      const records = [];
      (this._priorExports || []).forEach((prior) => {
        (prior.fileRecords || []).forEach((record) => records.push(record));
      });
      return records;
    },

    applyPriorExports(chatData) {
      const priors = ChatExporter._priorExports || [];
      let messages = (chatData.messages || []).slice();
      const notes = [];
      const ordered = priors.slice().sort((left, right) => String(left.exportedAt || "").localeCompare(String(right.exportedAt || "")));
      ordered.forEach((prior) => {
        if (!prior.messages || !prior.messages.length) return;
        const lined = ChatExporter.lineUpPrior(messages, prior.messages, chatData.threadUrl, prior.url);
        prior.status = lined.status;
        if (!lined.use) return;
        messages = lined.earlier.concat(messages);
        notes.push(prior.name + ": " + lined.status);
      });
      return { messages: messages, notes: notes };
    },

    /**
     * Main export orchestrator. Extracts data, configures Turndown, and formats.
     * This function now filters messages based on _selectedMessageIds and visibility.
     * @param {string} format - The desired output format ('markdown' or 'json').
     */
    async reviewFiles() {
      UIManager.beginExportStatus("Loading the thread");
      try {
        let chat = this.chatForPriorMatch();
        if (!chat) {
          if (CURRENT_PLATFORM === GROK) chat = await this.ensureGrokFullChat({ force: false });
          else if (CURRENT_PLATFORM === CLAUDE) chat = await this.ensureClaudeChat({ force: false });
          else if (CURRENT_PLATFORM === CHATGPT) chat = await this.ensureChatGPTChat({ force: false });
        }
        if (!chat || !chat.messages) {
          UIManager.finishExportStatus("No chat loaded", false);
          return;
        }
        const wants = chatUploadWants(chat);
        if (!wants.length) {
          UIManager.finishExportStatus("No files in this chat", true);
          return;
        }
        UIManager.finishExportStatus("Choose the files", true);
        await promptForMissingUploads(wants);
      } catch (error) {
        UIManager.finishExportStatus("Could not open the files", false);
      }
    },

    async initiateExport(format) {
      let settled = false;
      const settle = (message, ok) => {
        if (settled) return;
        settled = true;
        UIManager.finishExportStatus(message, ok);
      };
      UIManager.beginExportStatus("Loading the thread");
      try {
      if (CURRENT_PLATFORM === GROK) {
        const buttons = [
          document.getElementById("export-markdown-btn"),
          document.getElementById("export-json-btn"),
          document.getElementById("export-menu-btn"),
        ].filter(Boolean);
        const previousLabels = buttons.map((button) => button.textContent);
        buttons.forEach((button) => {
          button.disabled = true;
        });
        if (buttons[0]) buttons[0].textContent = "Loading…";
        let loaded = null;
        try {
          loaded = await ChatExporter.ensureGrokFullChat({ force: true });
        } catch (error) {
          console.error("Could not load the full Grok thread.", error);
        } finally {
          buttons.forEach((button, index) => {
            button.disabled = false;
            button.textContent = previousLabels[index];
          });
        }
        if (!loaded || loaded._source !== "api") {
          alert(
            "Grok didn't return the full thread, so this file may be missing messages. Scroll the chat once from top to bottom, then export again."
          );
        } else if (loaded._pairBreak) {
          alert(
            "A reply could not be kept with the message that triggered it. Nothing was dropped from the middle, but this file is marked incomplete. Wait for the chat to finish, then export again."
          );
        } else if (loaded._incomplete) {
          alert(
            "A reply was still generating. Every finished turn is in the file. Export again after that reply finishes if you need it whole."
          );
        }
      }

      if (CURRENT_PLATFORM === KIMI) {
        const buttons = [
          document.getElementById("export-markdown-btn"),
          document.getElementById("export-json-btn"),
          document.getElementById("export-menu-btn"),
        ].filter(Boolean);
        const previousLabels = buttons.map((button) => button.textContent);
        buttons.forEach((button) => {
          button.disabled = true;
        });
        if (buttons[0]) buttons[0].textContent = "Loading…";
        let loaded = null;
        try {
          loaded = await ChatExporter.ensureKimiChat();
        } catch (error) {
          console.error("Could not load the Kimi share.", error);
        } finally {
          buttons.forEach((button, index) => {
            button.disabled = false;
            button.textContent = previousLabels[index];
          });
        }
        if (!loaded || !loaded.messages || !loaded.messages.length) {
          settle("The thread did not load", false);
          alert(
            "Kimi did not return this chat. Use Debug to save a 7z of this page and the network calls, then send that 7z back."
          );
          return;
        }
      }

      if (CURRENT_PLATFORM === OPEN_WEBUI) {
        const buttons = [
          document.getElementById("export-markdown-btn"),
          document.getElementById("export-json-btn"),
          document.getElementById("export-menu-btn"),
        ].filter(Boolean);
        const previousLabels = buttons.map((button) => button.textContent);
        buttons.forEach((button) => {
          button.disabled = true;
        });
        if (buttons[0]) buttons[0].textContent = "Loading…";
        let loaded = null;
        try {
          loaded = await ChatExporter.ensureOpenWebUIChat({ force: true });
        } catch (error) {
          console.error("Could not load the Open WebUI chat.", error);
        } finally {
          buttons.forEach((button, index) => {
            button.disabled = false;
            button.textContent = previousLabels[index];
          });
        }
        if (!loaded || !loaded.messages || !loaded.messages.length) {
          if (!ChatExporter.openWebUIChatId()) {
            alert(
              "Open WebUI has not saved this chat yet, so there is no JSON download to read. Leave temporary chat off, send the message, and export again once the address contains /c/."
            );
          } else {
            alert(
              "Open WebUI did not return this chat. The exporter reads the same JSON as Download → Export chat (.json). Sign in if you are not, then export again."
            );
          }
          settle("The thread did not load", false);
          return;
        }
        ChatExporter._currentChatData = loaded;
        if (loaded._incomplete) {
          alert(
            "A reply was still generating. The file has what is saved so far. Export again after that reply finishes if you need it whole."
          );
        }
      }

      if (CURRENT_PLATFORM === CLAUDE) {
        let loaded = null;
        try {
          loaded = await ChatExporter.ensureClaudeChat({ force: true });
        } catch (error) {
          console.error("Could not load the Claude chat.", error);
        }
        if (loaded && loaded.messages && loaded.messages.length) {
          ChatExporter._currentChatData = loaded;
        }
        if (!loaded || loaded._source !== "api") {
          alert(
            "Claude didn't return the full thread, so this file only has the messages that scrolled onto the screen. Scroll the chat once from top to bottom, then export again."
          );
        }
      }

      if (CURRENT_PLATFORM === CHATGPT) {
        let loaded = null;
        try {
          loaded = await ChatExporter.ensureChatGPTChat({ force: true });
        } catch (error) {
          console.error("Could not load the ChatGPT chat.", error);
        }
        if (loaded && loaded.messages && loaded.messages.length) {
          ChatExporter._currentChatData = loaded;
        }
        if (!loaded || loaded._source !== "api") {
          alert(
            "ChatGPT didn't return the full thread, so this file only has the messages that scrolled onto the screen. Scroll the chat once from top to bottom, then export again."
          );
        }
      }

      // Use the _currentChatData that matches the outline's IDs
      UIManager.setExportStatus("Choosing messages", 0.45);
      const rawChatData = ChatExporter._currentChatData;
      let turndownServiceInstance = null;

      if (!rawChatData || rawChatData.messages.length === 0) {
        settle("No messages to export", false);
        alert("No messages found to export.");
        return;
      }

      // --- Refresh ChatExporter._selectedMessageIds from current UI state and visibility ---
      ChatExporter._selectedMessageIds.clear(); // Clear previous state
      const outlineContainer = document.querySelector(
        `#${OUTLINE_CONTAINER_ID}`
      );
      if (outlineContainer) {
        // Only consider checkboxes that are checked AND visible
        const checkedVisibleCheckboxes = outlineContainer.querySelectorAll(
          ".outline-item-checkbox:checked"
        ); // This will only return visible ones if their parent `itemDiv` is hidden with `display:none` as `querySelectorAll` won't find them

        checkedVisibleCheckboxes.forEach((cb) => {
          // Ensure the parent element is actually visible before adding to selected
          const parentItemDiv = cb.closest("div");
          if (
            parentItemDiv &&
            window.getComputedStyle(parentItemDiv).display !== "none" &&
            cb.dataset.messageId
          ) {
            ChatExporter._selectedMessageIds.add(cb.dataset.messageId);
          }
        });

        // Also, manually add AI responses that follow selected *and visible* user messages.
        const visibleUserMessageIds = new Set();
        checkedVisibleCheckboxes.forEach((cb) => {
          const parentItemDiv = cb.closest("div");
          if (
            parentItemDiv &&
            window.getComputedStyle(parentItemDiv).display !== "none" &&
            cb.dataset.messageId
          ) {
            visibleUserMessageIds.add(cb.dataset.messageId);
          }
        });

        rawChatData.messages.forEach((msg, index) => {
          if (msg.author === "ai") {
            let prevUserMessageId = null;
            for (let i = index - 1; i >= 0; i--) {
              if (rawChatData.messages[i].author === "user") {
                prevUserMessageId = rawChatData.messages[i].id;
                break;
              }
            }
            if (
              prevUserMessageId &&
              visibleUserMessageIds.has(prevUserMessageId)
            ) {
              ChatExporter._selectedMessageIds.add(msg.id);
            }
          }
        });
      }
      // --- End Refresh ---

      // The outline has not painted yet. Keep every loaded turn.
      const outlineHasQuestions = document.querySelector(
        `#${OUTLINE_CONTAINER_ID} .outline-item-checkbox`
      );
      if (!outlineHasQuestions && ChatExporter._selectedMessageIds.size === 0) {
        rawChatData.messages.forEach((msg) => {
          ChatExporter._selectedMessageIds.add(msg.id);
        });
      }

      // --- Filter messages based on selection ---
      const filteredMessages = rawChatData.messages.filter((msg) =>
        ChatExporter._selectedMessageIds.has(msg.id)
      );

      if (filteredMessages.length === 0) {
        settle("No messages selected", false);
        alert(
          "No messages selected or visible for export. Please check at least one question in the outline or clear your search filter."
        );
        return;
      }

      // Create a new chatData object for the filtered export
      // Also, re-calculate messageCount for the filtered set
      const chatDataForExport = {
        ...rawChatData,
        // Match the starlight-tags plugin requirements:
        // 1. Lowercase everything
        // 2. Remove any character that isn't a-z, 0-9, -, or _
        // 3. Remove all spaces
        tags: (rawChatData.tags || [])
          .map((tag) =>
            tag
              .toLowerCase()
              .replace(/\s+/g, "")
              .replace(/[^a-z0-9_-]/g, "")
          )
          .filter((tag) => tag.length > 0),
        messages: filteredMessages,
        messageCount: filteredMessages.filter((m) => m.author === "user")
          .length,
        exportedAt: new Date(), // Set current timestamp just before export
      };
      const lined = ChatExporter.applyPriorExports(chatDataForExport);
      if (lined.messages.length !== chatDataForExport.messages.length) {
        chatDataForExport.messages = lined.messages;
        chatDataForExport.messageCount = lined.messages.filter((msg) => msg.author === "user").length;
        UIManager.setExportStatus("Added " + (lined.messages.length - filteredMessages.length) + " earlier messages", 0.45);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      UIManager.renderPriorExports();

      let fileOutput = null;
      let fileName = null;
      let mimeType = "";

      turndownServiceInstance = new TurndownService();
      ChatExporter.setupTurndownRules(turndownServiceInstance);

      if (format === "markdown") {
        UIManager.setExportStatus("Writing the markdown", 0.7);
        await new Promise((resolve) => setTimeout(resolve, 0));
        const plain = ChatExporter.formatToMarkdown(
          chatDataForExport,
          turndownServiceInstance,
          false
        );
        const withThoughts = ChatExporter.formatToMarkdown(
          chatDataForExport,
          turndownServiceInstance,
          true
        );
        Utils.downloadFile(plain.fileName, plain.output, "text/markdown;charset=utf-8");
        Utils.downloadFile(withThoughts.fileName, withThoughts.output, "text/markdown;charset=utf-8");
        settle("Saved " + plain.fileName + " and " + withThoughts.fileName, true);
        return;
      } else if (format === "markdown-plain") {
        UIManager.setExportStatus("Writing the markdown", 0.7);
        await new Promise((resolve) => setTimeout(resolve, 0));
        const plain = ChatExporter.formatToMarkdown(
          chatDataForExport,
          turndownServiceInstance,
          false
        );
        Utils.downloadFile(plain.fileName, plain.output, "text/markdown;charset=utf-8");
        settle("Saved " + plain.fileName, true);
        return;
      } else if (format === "json") {
        UIManager.setExportStatus("Writing the JSON", 0.7);
        await new Promise((resolve) => setTimeout(resolve, 0));
        const jsonResult = ChatExporter.formatToJSON(
          chatDataForExport,
          turndownServiceInstance
        );
        fileOutput = jsonResult.output;
        fileName = jsonResult.fileName;
        mimeType = "application/json;charset=utf-8";
      } else if (format === "train") {
        const train = await ChatExporter.formatToTrain(chatDataForExport, turndownServiceInstance);
        if (!train) {
          settle("Stopped", false);
          return;
        }
        UIManager.setExportStatus("Packing the 7z · " + train.files.length + " files", 0.92);
        await new Promise((resolve) => setTimeout(resolve, 0));
        fileOutput = await exporterBuild7z(train.files);
        fileName = train.zipName;
        mimeType = "application/x-7z-compressed";
      } else {
        settle("Unknown export", false);
        alert("Invalid export format selected.");
        return;
      }

      UIManager.setExportStatus("Saving the file", 0.95);
      if (fileOutput && fileName) {
        Utils.downloadFile(fileName, fileOutput, mimeType);
        settle("Saved " + fileName, true);
      } else {
        settle("Nothing to save", false);
      }
      } catch (error) {
        console.error("Export failed.", error);
        settle("Stopped: " + error, false);
      } finally {
        if (!settled) settle("Stopped", false);
      }
    },
  };

  // --- Injected CSS for Theme Overrides ---
  function injectThemeOverrideStyles() {
    const styleElement = document.createElement("style");
    styleElement.id = "ai-chat-exporter-theme-overrides";
    styleElement.textContent = `
      /* Always ensure the outline container and its children have a light theme */
      #${OUTLINE_CONTAINER_ID} {
        background-color: #fff !important;
        color: #333 !important;
      }

      @keyframes export-status-slide {
        from { transform: translateX(-120%); }
        to { transform: translateX(320%); }
      }

      /* Force the search input to have a light background and text color */
      #${OUTLINE_CONTAINER_ID} #outline-search-input {
        background-color: #fff !important;
        color: #333 !important;
        border: 1px solid #ddd !important;
      }

      /* --- Special rule for Gemini's search box on dark theme --- */
      /* Gemini's dark theme selector is very specific, so we need to match or exceed it. */
      .dark-theme #${OUTLINE_CONTAINER_ID} #outline-search-input {
        background-color: #fff !important;
        color: #333 !important;
      }

      /* Force scrollbar to be light for all browsers */
      /* For WebKit (Chrome, Safari, Gemini, ChatGPT) */
      #${OUTLINE_CONTAINER_ID} ::-webkit-scrollbar {
        width: 8px;
        background-color: #f1f1f1; /* Light track color */
      }

      #${OUTLINE_CONTAINER_ID} ::-webkit-scrollbar-thumb {
        background-color: #c1c1c1; /* Light thumb color */
        border-radius: 4px;
      }

      /* For Firefox */
      #${OUTLINE_CONTAINER_ID} {
        scrollbar-color: #c1c1c1 #f1f1f1 !important; /* Light thumb and track */
        scrollbar-width: thin !important;
      }
    `;
    document.head.appendChild(styleElement);
  }

  // --- UI Management ---
  const UIManager = {
    /**
     * Stores the timeout ID for the alert's auto-hide.
     * @type {number|null}
     */
    alertTimeoutId: null,
    _outlineIsCollapsed: false, // State for the outline collapse
    _lastProcessedChatUrl: null, // Track the last processed chat URL for Gemini
    _initialListenersAttached: false, // Track if the URL change handlers are initialized
    autoScrollEnabled: GM_getValue("gm_auto_scroll_enabled", true),

    pinExporterChrome(chrome) {
      if (!chrome) return;
      const right = chrome.style.right || savedHorizontalPos;
      const bottom = chrome.style.bottom || savedVerticalPos;
      chrome.style.setProperty("position", "fixed", "important");
      chrome.style.setProperty("right", right, "important");
      chrome.style.setProperty("bottom", bottom, "important");
      chrome.style.setProperty("left", "auto", "important");
      chrome.style.setProperty("top", "auto", "important");
      chrome.style.setProperty("z-index", "2147483646", "important");
      chrome.style.setProperty("display", "flex", "important");
      chrome.style.setProperty("visibility", "visible", "important");
      chrome.style.setProperty("opacity", "1", "important");
      chrome.style.setProperty("pointer-events", "auto", "important");
    },

    exporterChrome() {
      let chrome = document.getElementById("export-chrome");
      if (chrome) {
        UIManager.pinExporterChrome(chrome);
        return chrome;
      }
      chrome = document.createElement("div");
      chrome.id = "export-chrome";
      Utils.applyStyles(chrome, {
        position: "fixed",
        bottom: savedVerticalPos,
        right: savedHorizontalPos,
        zIndex: "2147483646",
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-end",
        gap: "8px",
      });
      try {
        const saved = sessionStorage.getItem("exporter-chrome-pos");
        if (saved) {
          const position = JSON.parse(saved);
          if (typeof position.right === "number" && typeof position.bottom === "number") {
            chrome.style.right = position.right + "px";
            chrome.style.bottom = position.bottom + "px";
          }
        }
      } catch (error) {
        // A bad saved position just leaves the default corner.
      }
      UIManager.pinExporterChrome(chrome);
      (document.body || document.documentElement).appendChild(chrome);
      return chrome;
    },

    dockExporterPiece(element) {
      const chrome = UIManager.exporterChrome();
      element.style.setProperty("position", "static", "important");
      element.style.setProperty("bottom", "auto", "important");
      element.style.setProperty("right", "auto", "important");
      element.style.setProperty("left", "auto", "important");
      element.style.setProperty("top", "auto", "important");
      if (element.parentElement === chrome) return;
      if (element.id === OUTLINE_CONTAINER_ID) {
        chrome.insertBefore(element, chrome.firstChild);
      } else if (element.id === "export-priors") {
        const outline = document.getElementById(OUTLINE_CONTAINER_ID);
        const status = document.getElementById("export-status");
        if (outline && outline.parentElement === chrome) chrome.insertBefore(element, outline.nextSibling);
        else if (status && status.parentElement === chrome) chrome.insertBefore(element, status);
        else chrome.insertBefore(element, chrome.firstChild);
      } else if (element.id === "export-status") {
        const outline = document.getElementById(OUTLINE_CONTAINER_ID);
        const priors = document.getElementById("export-priors");
        const anchor = (priors && priors.parentElement === chrome && priors.nextSibling)
          || (outline && outline.parentElement === chrome && outline.nextSibling)
          || chrome.firstChild;
        chrome.insertBefore(element, anchor);
      } else {
        chrome.appendChild(element);
      }
    },

    rememberChromePosition(chrome) {
      const right = parseFloat(chrome.style.right);
      const bottom = parseFloat(chrome.style.bottom);
      if (!Number.isFinite(right) || !Number.isFinite(bottom)) return;
      try {
        sessionStorage.setItem(
          "exporter-chrome-pos",
          JSON.stringify({ right: right, bottom: bottom })
        );
      } catch (error) {
        // Moving still works for this page if storage is blocked.
      }
    },

    attachChromeDrag(handle) {
      if (handle.dataset.dragReady === "yes") return;
      handle.dataset.dragReady = "yes";
      let drag = null;
      handle.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        const chrome = document.getElementById("export-chrome");
        if (!chrome) return;
        event.preventDefault();
        const rect = chrome.getBoundingClientRect();
        drag = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          right: window.innerWidth - rect.right,
          bottom: window.innerHeight - rect.bottom,
        };
        handle.setPointerCapture(event.pointerId);
      });
      handle.addEventListener("pointermove", (event) => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        const chrome = document.getElementById("export-chrome");
        if (!chrome) return;
        const nextRight = drag.right - (event.clientX - drag.startX);
        const nextBottom = drag.bottom - (event.clientY - drag.startY);
        const maxRight = Math.max(0, window.innerWidth - chrome.offsetWidth);
        const maxBottom = Math.max(0, window.innerHeight - chrome.offsetHeight);
        chrome.style.right = Math.max(0, Math.min(maxRight, nextRight)) + "px";
        chrome.style.bottom = Math.max(0, Math.min(maxBottom, nextBottom)) + "px";
      });
      const finish = (event) => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        const chrome = document.getElementById("export-chrome");
        drag = null;
        if (chrome) UIManager.rememberChromePosition(chrome);
      };
      handle.addEventListener("pointerup", finish);
      handle.addEventListener("pointercancel", finish);
    },

    ensureExportStatus() {
      let strip = document.getElementById("export-status");
      if (!strip) {
        strip = document.createElement("div");
        strip.id = "export-status";
        strip.style.cssText = "width:300px;box-sizing:border-box;background:#fff;color:#333;border:1px solid #ddd;border-radius:8px;padding:6px 8px;";
        const label = document.createElement("div");
        label.id = "export-status-text";
        label.textContent = "Idle";
        label.style.cssText = "font:11px sans-serif;color:#333;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0;";
        const exclude = document.createElement("button");
        exclude.id = "export-status-exclude";
        exclude.type = "button";
        exclude.textContent = "Exclude";
        exclude.hidden = true;
        exclude.title = "Leave the file being read out of the export and keep going.";
        exclude.style.cssText = "border:none;background:#eee;color:#222;border-radius:4px;font:11px sans-serif;font-weight:700;padding:2px 6px;cursor:pointer;";
        exclude.onclick = (event) => {
          event.stopPropagation();
          excludeCurrentUpload();
        };
        const row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;gap:8px;margin-bottom:4px;";
        row.appendChild(label);
        row.appendChild(exclude);
        const track = document.createElement("div");
        track.style.cssText = "height:6px;background:#eee;border-radius:99px;overflow:hidden;";
        const fill = document.createElement("div");
        fill.id = "export-status-fill";
        fill.style.cssText = "height:100%;width:0;background:#5b3f87;border-radius:99px;";
        track.appendChild(fill);
        strip.appendChild(row);
        strip.appendChild(track);
      }
      UIManager.dockExporterPiece(strip);
      return strip;
    },

    renderExportStatus() {
      const strip = UIManager.ensureExportStatus();
      const label = strip.querySelector("#export-status-text");
      const fill = strip.querySelector("#export-status-fill");
      if (!label || !fill) return;
      const live = UIManager._exportStatusLive;
      const started = UIManager._exportStatusStarted || 0;
      const seconds = started ? Math.max(0, Math.floor((Date.now() - started) / 1000)) : 0;
      const text = UIManager._exportStatusText || "Idle";
      label.textContent = live && seconds > 0 ? text + " · " + seconds + "s" : text;
      label.title = label.textContent;
      if (live && UIManager._exportStatusRatio == null) {
        fill.style.width = "40%";
        fill.style.animation = "export-status-slide 1.1s linear infinite";
        return;
      }
      fill.style.animation = "none";
      fill.style.transform = "none";
      const ratio = UIManager._exportStatusRatio == null ? 0 : UIManager._exportStatusRatio;
      fill.style.width = Math.round(Math.max(0, Math.min(1, ratio)) * 100) + "%";
    },

    beginExportStatus(message) {
      UIManager._exportStatusText = message;
      UIManager._exportStatusRatio = null;
      UIManager._exportStatusStarted = Date.now();
      UIManager._exportStatusLive = true;
      if (UIManager._exportStatusTimer) clearInterval(UIManager._exportStatusTimer);
      UIManager._exportStatusTimer = setInterval(() => {
        if (UIManager._exportStatusLive) UIManager.renderExportStatus();
      }, 1000);
      UIManager.renderExportStatus();
    },

    setExportStatus(message, ratio) {
      UIManager._exportStatusText = message;
      UIManager._exportStatusRatio = ratio;
      if (!UIManager._exportStatusStarted) UIManager._exportStatusStarted = Date.now();
      UIManager._exportStatusLive = true;
      UIManager.renderExportStatus();
    },

    finishExportStatus(message, ok) {
      UIManager._exportStatusLive = false;
      if (UIManager._exportStatusTimer) {
        clearInterval(UIManager._exportStatusTimer);
        UIManager._exportStatusTimer = null;
      }
      UIManager._exportStatusText = message;
      UIManager._exportStatusRatio = 1;
      UIManager.renderExportStatus();
      const fill = document.getElementById("export-status-fill");
      if (fill) fill.style.background = ok ? "#1e7e34" : "#bd2130";
      const started = UIManager._exportStatusStarted;
      if (!ok) return;
      setTimeout(() => {
        if (UIManager._exportStatusLive || UIManager._exportStatusStarted !== started) return;
        UIManager._exportStatusText = "Idle";
        UIManager._exportStatusRatio = 0;
        UIManager._exportStatusStarted = 0;
        UIManager.renderExportStatus();
        const bar = document.getElementById("export-status-fill");
        if (bar) bar.style.background = "#5b3f87";
      }, 4000);
    },

    /**
     * Adds the export buttons and auto-scroll status to the current page.
     */
    readStoredZip(bytes) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const decoder = new TextDecoder();
      const entries = [];
      let offset = 0;
      while (offset + 30 <= bytes.length) {
        if (view.getUint32(offset, true) !== 0x04034b50) break;
        const method = view.getUint16(offset + 8, true);
        const size = view.getUint32(offset + 18, true);
        const nameLen = view.getUint16(offset + 26, true);
        const extraLen = view.getUint16(offset + 28, true);
        const nameStart = offset + 30;
        const name = decoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
        const dataStart = nameStart + nameLen + extraLen;
        if (method === 0 && dataStart + size <= bytes.length) {
          entries.push({ name: name, bytes: bytes.subarray(dataStart, dataStart + size) });
        }
        offset = dataStart + size;
      }
      return entries;
    },

    priorFileRecords(data, entries) {
      const byPath = new Map();
      entries.forEach((entry) => {
        if (entry.name.indexOf("files/") === 0 && entry.name.length > 6) byPath.set(entry.name, entry.bytes);
      });
      const records = [];
      const seen = new Set();
      const add = (name, path, raw, mediaType) => {
        if (!name || !raw) return;
        const key = path + "\n" + raw.byteLength;
        if (seen.has(key)) return;
        seen.add(key);
        records.push({
          key: "prior:" + key,
          name: name,
          size: raw.byteLength,
          bytes: raw,
          mediaType: mediaType || "",
        });
      };
      (data.messages || []).forEach((msg) => {
        (msg.files || []).forEach((file) => {
          if (!file || !file.name) return;
          const named = "files/" + file.name;
          const path = file.path && byPath.has(file.path) ? file.path : named;
          add(file.name, path, byPath.get(path), file.mediaType);
        });
      });
      byPath.forEach((raw, path) => {
        add(path.slice(path.lastIndexOf("/") + 1), path, raw, "");
      });
      return records;
    },

    async datasetTextFromZip(bytes) {
      const entries = UIManager.readStoredZip(bytes);
      const dataset = entries.find((entry) => entry.name.endsWith(".dataset.json"));
      return dataset ? new TextDecoder().decode(dataset.bytes) : "";
    },

    async ingestPriorExport(file) {
      ChatExporter._priorExports = ChatExporter._priorExports || [];
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const is7z = /\.7z$/i.test(file.name) || (bytes[0] === 0x37 && bytes[1] === 0x7a);
        const zipped = !is7z && /\.zip$/i.test(file.name);
        const entries = is7z ? await exporterRead7z(bytes) : (zipped ? UIManager.readStoredZip(bytes) : []);
        const datasetEntry = entries.find((entry) => String(entry.name || "").endsWith(".dataset.json"));
        const text = datasetEntry
          ? new TextDecoder().decode(datasetEntry.bytes)
          : (zipped || is7z ? "" : new TextDecoder().decode(bytes));
        if (!text) throw new Error(is7z ? "no dataset.json in that 7z" : "no dataset.json in that zip");
        const data = JSON.parse(text);
        if (!data || !Array.isArray(data.messages)) throw new Error("not a dataset");
        ChatExporter._priorExports.push({
          name: file.name,
          messages: data.messages,
          url: (data.source && data.source.url) || "",
          exportedAt: (data.source && data.source.exportedAt) || "",
          fileRecords: zipped || is7z ? UIManager.priorFileRecords(data, entries) : [],
          status: "",
        });
      } catch (error) {
        ChatExporter._priorExports.push({
          name: file.name,
          messages: [],
          url: "",
          exportedAt: "",
          status: "Could not read: " + (error && error.message ? error.message : error),
        });
      }
      UIManager.renderPriorExports();
    },

    ensurePriorExports() {
      let panel = document.getElementById("export-priors");
      if (panel) {
        UIManager.dockExporterPiece(panel);
        return panel;
      }
      panel = document.createElement("div");
      panel.id = "export-priors";
      panel.style.cssText = "width:300px;box-sizing:border-box;background:#fff;color:#333;border:1px solid #ddd;border-radius:8px;padding:6px 8px;";
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Add prior exports";
      button.title = "An older dataset.json, training zip, or training 7z of this same chat. Questions are the match, not the answers.";
      button.style.cssText = "width:100%;border:none;background:#5b3f87;color:#fff;border-radius:4px;font:11px sans-serif;font-weight:700;padding:4px 8px;cursor:pointer;";
      const input = document.createElement("input");
      input.type = "file";
      input.multiple = true;
      input.accept = ".json,.zip,.7z,application/json,application/zip,application/x-7z-compressed";
      input.hidden = true;
      button.onclick = () => input.click();
      input.onchange = () => {
        const files = Array.from(input.files || []);
        input.value = "";
        files.forEach((file) => UIManager.ingestPriorExport(file));
      };
      const list = document.createElement("div");
      list.id = "export-prior-list";
      panel.appendChild(button);
      panel.appendChild(input);
      panel.appendChild(list);
      UIManager.dockExporterPiece(panel);
      return panel;
    },

    renderPriorExports() {
      UIManager.ensurePriorExports();
      const list = document.getElementById("export-prior-list");
      if (!list) return;
      list.textContent = "";
      const priors = ChatExporter._priorExports || [];
      const chat = ChatExporter.chatForPriorMatch();
      const current = chat && chat.messages || [];
      const currentUrl = chat && chat.threadUrl || "";
      priors.forEach((prior, index) => {
        if (!prior.status || prior.status.indexOf("Could not read") !== 0) {
          prior.status = current.length
            ? ChatExporter.lineUpPrior(current, prior.messages, currentUrl, prior.url).status
            : "Waiting for this chat";
          const kept = (prior.fileRecords || []).length;
          if (kept) prior.status += " · " + kept + " files kept";
        }
        const row = document.createElement("div");
        row.style.cssText = "display:flex;gap:6px;align-items:flex-start;margin-top:6px;";
        const text = document.createElement("div");
        text.style.cssText = "flex:1;min-width:0;font:11px sans-serif;";
        const name = document.createElement("div");
        name.textContent = prior.name;
        name.title = prior.name;
        name.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
        const status = document.createElement("div");
        status.textContent = prior.status;
        status.style.cssText = "color:#555;";
        text.appendChild(name);
        text.appendChild(status);
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "Remove";
        remove.style.cssText = "border:none;background:#eee;color:#222;border-radius:4px;font:11px sans-serif;padding:2px 6px;cursor:pointer;";
        remove.onclick = () => {
          ChatExporter._priorExports.splice(index, 1);
          UIManager.renderPriorExports();
        };
        row.appendChild(text);
        row.appendChild(remove);
        list.appendChild(row);
      });
    },

    addExportControls() {
      if (!document.body) return;
      if (document.querySelector(`#${EXPORT_CONTAINER_ID}`)) {
        return;
      }

      const container = document.createElement("div");
      container.id = EXPORT_CONTAINER_ID;
      Utils.applyStyles(container, {
        ...COMMON_CONTROL_PROPS,
        backgroundColor: "#ffffff",
        padding: "6px 10px",
        border: "1px solid #ddd",
        flexDirection: "column",
        alignItems: "stretch",
        gap: "6px",
        width: "max-content",
        cursor: "default",
      });

      const statusRow = document.createElement("div");
      statusRow.style.cssText = "display:flex;align-items:center;gap:8px;";
      const actionRow = document.createElement("div");
      actionRow.style.cssText = "display:flex;align-items:center;gap:6px;";

      // --- 1. Auto Scroll Status Badge (Only for Gemini) ---
      if (CURRENT_PLATFORM === GEMINI) {
        const scrollStatus = document.createElement("span");
        scrollStatus.id = "ai-exporter-scroll-status";
        // Check state; default to true if undefined
        const isEnabled = UIManager.autoScrollEnabled !== false;
        scrollStatus.textContent = isEnabled ? "⬆️ ON" : "⬆️ OFF";
        scrollStatus.title = `Auto-scroll is ${
          isEnabled ? "ON" : "OFF"
        } (Press ALT+A to toggle)`;

        Utils.applyStyles(scrollStatus, {
          marginRight: "10px",
          padding: "4px 6px",
          fontSize: "10px",
          fontWeight: "800",
          color: isEnabled ? "#1e7e34" : "#bd2130",
          backgroundColor: isEnabled ? "#e8f5e9" : "#fbe9e7",
          border: `1px solid ${isEnabled ? "#c3e6cb" : "#ffcdd2"}`,
          borderRadius: "4px",
          alignSelf: "center",
          cursor: "pointer",
          userSelect: "none",
          whiteSpace: "nowrap",
        });
        statusRow.appendChild(scrollStatus);
      }

      if (CURRENT_PLATFORM === GROK) {
        const matchStatus = document.createElement("span");
        matchStatus.id = "ai-exporter-match-status";
        matchStatus.textContent = "scroll to match";
        matchStatus.title =
          "Scroll the chat yourself. A reply is kept when its bubble matches. This page will not jump.";
        Utils.applyStyles(matchStatus, {
          marginRight: "10px",
          padding: "4px 6px",
          fontSize: "10px",
          fontWeight: "800",
          color: "#8a5a00",
          backgroundColor: "#fff6e0",
          border: "1px solid #f0d9a0",
          borderRadius: "4px",
          alignSelf: "center",
          userSelect: "none",
          whiteSpace: "nowrap",
        });
        statusRow.appendChild(matchStatus);
      }

      // --- 2. Drag handle. The outline is in the same frame, so it moves too. ---
      const dragHandle = document.createElement("button");
      dragHandle.id = "export-drag-handle";
      dragHandle.type = "button";
      dragHandle.textContent = "⋮⋮";
      dragHandle.title = "Drag to move the exporter. The outline moves with it.";
      Utils.applyStyles(dragHandle, {
        ...BUTTON_BASE_PROPS,
        padding: "0 8px",
        cursor: "grab",
        touchAction: "none",
      });
      dragHandle.addEventListener("click", (event) => event.preventDefault());
      UIManager.attachChromeDrag(dragHandle);
      statusRow.insertBefore(dragHandle, statusRow.firstChild);

      // --- 3. Markdown Button ---
      const exportWrap = document.createElement("span");
      exportWrap.id = "export-md-wrap";
      Utils.applyStyles(exportWrap, {
        position: "relative",
        display: "inline-flex",
        alignItems: "stretch",
      });

      const markdownButton = document.createElement("button");
      markdownButton.id = "export-markdown-btn";
      markdownButton.textContent = "Export";
      markdownButton.title = "Save a 7z with the markdown record and the training files.";
      Utils.applyStyles(markdownButton, {
        ...BUTTON_BASE_PROPS,
        borderRadius: "6px 0 0 6px",
      });
      markdownButton.onclick = () => ChatExporter.initiateExport("train");

      const exportMenuButton = document.createElement("button");
      exportMenuButton.id = "export-menu-btn";
      exportMenuButton.type = "button";
      exportMenuButton.textContent = "▾";
      exportMenuButton.title = "Export markdown only.";
      exportMenuButton.setAttribute("aria-label", "Export markdown");
      exportMenuButton.setAttribute("aria-expanded", "false");
      Utils.applyStyles(exportMenuButton, {
        ...BUTTON_BASE_PROPS,
        padding: "0 8px",
        borderRadius: "0 6px 6px 0",
        borderLeft: "1px solid rgba(255,255,255,0.35)",
      });

      const exportMenu = document.createElement("div");
      exportMenu.id = "export-md-menu";
      exportMenu.hidden = true;
      Utils.applyStyles(exportMenu, {
        position: "absolute",
        left: "0",
        bottom: "100%",
        marginBottom: "4px",
        backgroundColor: "#ffffff",
        border: "1px solid #ddd",
        borderRadius: "6px",
        boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
        zIndex: "10000",
        minWidth: "240px",
      });

      const markdownOnlyButton = document.createElement("button");
      markdownOnlyButton.id = "export-markdown-only-btn";
      markdownOnlyButton.type = "button";
      markdownOnlyButton.textContent = "Export MD";
      markdownOnlyButton.title = "Two markdown files: one with the thought trace, one without.";
      Utils.applyStyles(markdownOnlyButton, {
        ...BUTTON_BASE_PROPS,
        width: "100%",
        borderRadius: "6px",
        backgroundColor: "#ffffff",
        color: "#222222",
        justifyContent: "flex-start",
        padding: "0 12px",
      });
      markdownOnlyButton.onclick = (event) => {
        event.stopPropagation();
        exportMenu.hidden = true;
        exportMenuButton.setAttribute("aria-expanded", "false");
        ChatExporter.initiateExport("markdown");
      };
      exportMenu.appendChild(markdownOnlyButton);

      const markdownPlainButton = document.createElement("button");
      markdownPlainButton.id = "export-markdown-plain-btn";
      markdownPlainButton.type = "button";
      markdownPlainButton.textContent = "Export MD (without thoughts)";
      markdownPlainButton.title = "One markdown file. The thought trace is left out.";
      Utils.applyStyles(markdownPlainButton, {
        ...BUTTON_BASE_PROPS,
        width: "100%",
        borderRadius: "6px",
        backgroundColor: "#ffffff",
        color: "#222222",
        justifyContent: "flex-start",
        padding: "0 12px",
      });
      markdownPlainButton.onclick = (event) => {
        event.stopPropagation();
        exportMenu.hidden = true;
        exportMenuButton.setAttribute("aria-expanded", "false");
        ChatExporter.initiateExport("markdown-plain");
      };
      exportMenu.appendChild(markdownPlainButton);

      exportMenuButton.onclick = (event) => {
        event.stopPropagation();
        exportMenu.hidden = !exportMenu.hidden;
        exportMenuButton.setAttribute("aria-expanded", exportMenu.hidden ? "false" : "true");
      };
      document.addEventListener("click", () => {
        exportMenu.hidden = true;
        exportMenuButton.setAttribute("aria-expanded", "false");
      });

      exportWrap.appendChild(markdownButton);
      exportWrap.appendChild(exportMenuButton);
      exportWrap.appendChild(exportMenu);
      actionRow.appendChild(exportWrap);

      // --- 4. JSON Button ---
      const jsonButton = document.createElement("button");
      jsonButton.id = "export-json-btn";
      jsonButton.textContent = "↓ JSON";
      jsonButton.title = `${EXPORT_BUTTON_TITLE_PREFIX}: Export to JSON`;
      Utils.applyStyles(jsonButton, {
        ...BUTTON_BASE_PROPS,
        marginLeft: "0",
      });
      jsonButton.onclick = () => ChatExporter.initiateExport("json");
      actionRow.appendChild(jsonButton);

      const filesButton = document.createElement("button");
      filesButton.id = "export-files-btn";
      filesButton.textContent = "Files";
      filesButton.title = "Choose which copy of a file is exported, leave one out, or replace it.";
      Utils.applyStyles(filesButton, {
        ...BUTTON_BASE_PROPS,
        marginLeft: "0",
      });
      filesButton.addEventListener("click", () => ChatExporter.reviewFiles());
      actionRow.appendChild(filesButton);

      // --- 5. Settings Button ---
      const settingsButton = document.createElement("button");
      settingsButton.className = "export-button-settings";
      settingsButton.textContent = "⚙️";
      settingsButton.title = `${EXPORT_BUTTON_TITLE_PREFIX}: ⚙️ Settings: Configure Filename Format`;
      Utils.applyStyles(settingsButton, {
        ...BUTTON_BASE_PROPS,
        marginLeft: "0",
      });
      settingsButton.addEventListener("click", () => {
        const currentFormat = GM_getValue(
          GM_OUTPUT_FILE_FORMAT,
          OUTPUT_FILE_FORMAT_DEFAULT
        );
        const newFormat = window.prompt(
          `+++++++  ${EXPORT_BUTTON_TITLE_PREFIX}  +++++++\n\n ` +
            `ENTER NEW FILENAME FORMAT:\n` +
            ` • sample1: {platform}__{tag1}__{title}__{timestampLocal}\n` +
            ` • sample2: {tag1}__{title}-v{exporter}-{timestamp}\n` +
            ` • current: ${currentFormat}\n\n` +
            `valid placeholders: \n  ` +
            `- {platform}              : e.g. chatgpt, gemini\n  ` +
            `- {title}                      : title, with tags removed\n  ` +
            `- {timestamp}          : YYYY-MM-DDTHH-mm-ss.sssZ\n  ` +
            `- {timestampLocal}: YYYY-MM-DDTHH-mm-ss[+/-]HHMM\n  ` +
            `- {tags}                     : all tags, hyphen-separated\n  ` +
            `- {tag1}                     : 1st tag\n  ` +
            `- {tag2}                     : 2nd tag\n  ` +
            `  ...\n  ` +
            `- {tag9}                     : 9th tag\n  ` +
            `- {exporter}             : AI Chat Exporter version\n`,
          currentFormat
        );

        if (newFormat !== null && newFormat !== currentFormat) {
          GM_setValue(GM_OUTPUT_FILE_FORMAT, newFormat);
          alert("Filename format updated successfully!");
        }
      });
      actionRow.appendChild(settingsButton);

      const debugWrap = document.createElement("span");
      debugWrap.id = "export-debug-wrap";
      Utils.applyStyles(debugWrap, {
        position: "relative",
        display: "inline-flex",
        alignItems: "stretch",
        marginLeft: "0",
      });

      const debugButton = document.createElement("button");
      debugButton.id = "export-debug-btn";
      debugButton.textContent = "Debug";
      debugButton.title = "Save a 7z of this page, the console, storage, and capped response bodies. Tokens are masked. Streams are not read.";
      Utils.applyStyles(debugButton, {
        ...BUTTON_BASE_PROPS,
        borderRadius: "6px 0 0 6px",
      });
      debugButton.onclick = () => ChatExporter.downloadDebugArchive(false);

      const debugMenuButton = document.createElement("button");
      debugMenuButton.id = "export-debug-menu-btn";
      debugMenuButton.textContent = "▾";
      debugMenuButton.title = "Raw debug keeps cookies and tokens as they are.";
      debugMenuButton.setAttribute("aria-label", "Raw debug");
      debugMenuButton.setAttribute("aria-expanded", "false");
      Utils.applyStyles(debugMenuButton, {
        ...BUTTON_BASE_PROPS,
        padding: "0 8px",
        borderRadius: "0 6px 6px 0",
        borderLeft: "1px solid rgba(255,255,255,0.35)",
      });

      const debugMenu = document.createElement("div");
      debugMenu.id = "export-debug-menu";
      debugMenu.hidden = true;
      Utils.applyStyles(debugMenu, {
        position: "absolute",
        right: "0",
        bottom: "100%",
        marginBottom: "4px",
        backgroundColor: "#ffffff",
        border: "1px solid #ddd",
        borderRadius: "6px",
        boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
        zIndex: "10000",
        minWidth: "140px",
      });

      const rawDebugButton = document.createElement("button");
      rawDebugButton.id = "export-debug-raw-btn";
      rawDebugButton.type = "button";
      rawDebugButton.textContent = "Raw debug";
      rawDebugButton.title = "Same 7z, with cookies and tokens left as they are.";
      Utils.applyStyles(rawDebugButton, {
        ...BUTTON_BASE_PROPS,
        width: "100%",
        borderRadius: "6px",
        backgroundColor: "#ffffff",
        color: "#222222",
        justifyContent: "flex-start",
        padding: "0 12px",
      });
      rawDebugButton.onclick = (event) => {
        event.stopPropagation();
        debugMenu.hidden = true;
        debugMenuButton.setAttribute("aria-expanded", "false");
        ChatExporter.downloadDebugArchive(true);
      };
      debugMenu.appendChild(rawDebugButton);

      debugMenuButton.onclick = (event) => {
        event.stopPropagation();
        debugMenu.hidden = !debugMenu.hidden;
        debugMenuButton.setAttribute("aria-expanded", debugMenu.hidden ? "false" : "true");
      };
      document.addEventListener("click", () => {
        debugMenu.hidden = true;
        debugMenuButton.setAttribute("aria-expanded", "false");
      });

      debugWrap.appendChild(debugButton);
      debugWrap.appendChild(debugMenuButton);
      debugWrap.appendChild(debugMenu);
      actionRow.appendChild(debugWrap);
      if (statusRow.childElementCount > 1) {
        container.appendChild(statusRow);
      } else if (dragHandle.parentElement === statusRow) {
        actionRow.insertBefore(dragHandle, actionRow.firstChild);
      }
      container.appendChild(actionRow);

      if (CURRENT_PLATFORM === KIMI) {
        container.querySelectorAll("button").forEach((button) => {
          button.style.setProperty("position", "static", "important");
          button.style.setProperty("margin-top", "0", "important");
          button.style.setProperty("top", "auto", "important");
          button.style.setProperty("bottom", "auto", "important");
          button.style.setProperty("left", "auto", "important");
          button.style.setProperty("right", "auto", "important");
        });
      }

      document.body.appendChild(container);
      UIManager.dockExporterPiece(container);
      UIManager.ensureExportStatus();
      UIManager.ensurePriorExports();
      if (CURRENT_PLATFORM === GROK && ChatExporter._grokFullChat) {
        ChatExporter.keepVisibleGrokMatches(ChatExporter._grokFullChat);
      }
    },

    /**
     * Adds and manages the collapsible outline div.
     */
    addOutlineControls() {
      let outlineContainer = document.querySelector(`#${OUTLINE_CONTAINER_ID}`);
      if (!outlineContainer) {
        if (!document.body) return;
        outlineContainer = document.createElement("div");
        outlineContainer.id = OUTLINE_CONTAINER_ID;
        document.body.appendChild(outlineContainer);
      }

      // Apply base styles
      Utils.applyStyles(outlineContainer, OUTLINE_CONTAINER_PROPS);

      // Apply collapsed styles if state is collapsed
      if (UIManager._outlineIsCollapsed) {
        Utils.applyStyles(outlineContainer, OUTLINE_CONTAINER_COLLAPSED_PROPS);
      }

      UIManager.dockExporterPiece(outlineContainer);
      UIManager.generateOutlineContent();
    },

    /**
     * Generates and updates the content of the outline div.
     * This function should be called whenever the chat data changes.
     */
    pinKimiOutline(outlineContainer) {
      if (CURRENT_PLATFORM !== KIMI || !outlineContainer) return;
      const collapsed = UIManager._outlineIsCollapsed;
      const rules = {
        display: outlineContainer.style.display === "none" ? "none" : "flex",
        "flex-direction": "column",
        position: "static",
        width: "300px",
        "min-height": "0",
        "max-height": collapsed ? "30px" : "350px",
        height: "auto",
        overflow: collapsed ? "hidden" : "auto",
        "background-color": "#ffffff",
        color: "#333333",
        opacity: "1",
        "font-size": "12px",
        "line-height": "1.3",
        "box-sizing": "border-box",
        "z-index": "9998",
      };
      for (const name of Object.keys(rules)) {
        outlineContainer.style.setProperty(name, rules[name], "important");
      }
      outlineContainer.querySelectorAll("*").forEach((node) => {
        node.style.setProperty("position", "static", "important");
        node.style.setProperty("color", "#333333", "important");
        node.style.setProperty("opacity", "1", "important");
        node.style.setProperty("visibility", "visible", "important");
      });
      UIManager.dockExporterPiece(outlineContainer);
    },

    generateOutlineContent() {
      const outlineContainer = document.querySelector(
        `#${OUTLINE_CONTAINER_ID}`
      );
      if (!outlineContainer) return;

      if (CURRENT_PLATFORM === KIMI) {
        setTimeout(() => UIManager.pinKimiOutline(outlineContainer), 0);
      }

      // Extract fresh chat data
      let freshChatData = null;
      switch (CURRENT_PLATFORM) {
        case CHATGPT:
          freshChatData = ChatExporter.extractChatGPTChatData(document);
          break;
        case CLAUDE:
          freshChatData = ChatExporter.extractClaudeChatData(document);
          break;
        case COPILOT:
          freshChatData = ChatExporter.extractCopilotChatData(document);
          break;
        case GEMINI:
          freshChatData = ChatExporter.extractGeminiChatData(document);
          break;
        case GROK:
          freshChatData = ChatExporter.extractGrokChatData(document);
          ChatExporter.scheduleGrokFullLoad();
          break;
        case KIMI:
          freshChatData = ChatExporter.extractKimiChatData();
          ChatExporter.scheduleKimiLoad();
          break;
        case OPEN_WEBUI:
          freshChatData = ChatExporter.extractOpenWebUIChatData();
          ChatExporter.scheduleOpenWebUILoad();
          break;
        case BRAVE:
          freshChatData = ChatExporter.extractBraveAskChatData(document);
          break;
        default:
          outlineContainer.style.display = "none"; // Hide if not supported
          return;
      }

      // Check if chat data has changed significantly to warrant a re-render
      // Compare message count and content of the last few messages as a heuristic
      // This is to avoid regenerating the outline on every minor DOM change.
      const hasDataChanged =
        !ChatExporter._currentChatData || // No previous data
        !freshChatData || // No new data
        freshChatData._raw_title !== ChatExporter._currentChatData._raw_title ||
        freshChatData.messages.length !==
          ChatExporter._currentChatData.messages.length ||
        ((CURRENT_PLATFORM === GROK ||
          CURRENT_PLATFORM === OPEN_WEBUI ||
          CURRENT_PLATFORM === KIMI ||
          CURRENT_PLATFORM === CLAUDE ||
          CURRENT_PLATFORM === CHATGPT) &&
          !ChatExporter.sameMessageBodies(
            freshChatData,
            ChatExporter._currentChatData
          )) ||
        (freshChatData.messages.length > 0 &&
          ChatExporter._currentChatData.messages.length > 0 &&
          freshChatData.messages[freshChatData.messages.length - 1]
            .contentText !==
            ChatExporter._currentChatData.messages[
              ChatExporter._currentChatData.messages.length - 1
            ].contentText);

      if (!hasDataChanged) {
        const outlineHasRows = outlineContainer.querySelector(".outline-item-checkbox");
        if (outlineHasRows || !freshChatData || !freshChatData.messages.length) {
          outlineContainer.style.display =
            freshChatData && freshChatData.messages.length > 0 ? "flex" : "none";
          UIManager.renderPriorExports();
          return;
        }
      }

      // Update stored chat data
      ChatExporter._currentChatData = freshChatData;
      UIManager.renderPriorExports();

      // Hide if no messages after update
      if (
        !ChatExporter._currentChatData ||
        ChatExporter._currentChatData.messages.length === 0
      ) {
        outlineContainer.style.display = "none";
        return;
      } else {
        outlineContainer.style.display = "flex";
      }

      // Clear existing content safely to avoid TrustedHTML error
      const previousBoxes = [
        ...outlineContainer.querySelectorAll(".outline-item-checkbox"),
      ];
      const hadPreviousOutline = previousBoxes.length > 0;
      const seenSelectionKeys = new Set(
        previousBoxes.map(
          (box) => box.dataset.responseId || box.dataset.messageId
        )
      );
      const checkedSelectionKeys = new Set(
        previousBoxes
          .filter((box) => box.checked)
          .map((box) => box.dataset.responseId || box.dataset.messageId)
      );
      const preservedSearch =
        (outlineContainer.querySelector("#outline-search-input") || {}).value ||
        "";
      while (outlineContainer.firstChild) {
        outlineContainer.removeChild(outlineContainer.firstChild);
      }

      // Reset selections and check all by default (only on fresh rebuild)
      ChatExporter._selectedMessageIds.clear();

      // Header for Chat Outline (always visible)
      const headerDiv = document.createElement("div");
      Utils.applyStyles(headerDiv, OUTLINE_HEADER_PROPS);
      headerDiv.title = `AI Chat Exporter v${EXPORTER_VERSION}`;
      headerDiv.onclick = UIManager.toggleOutlineCollapse; // Only this div handles collapse

      const headerSpan = document.createElement("span");
      headerSpan.textContent = "AI Chat Exporter: Chat Outline";
      headerDiv.appendChild(headerSpan);

      const toggleButton = document.createElement("button");
      toggleButton.id = "outline-toggle-btn";
      toggleButton.textContent = UIManager._outlineIsCollapsed ? "▲" : "▼"; // Up/Down arrow
      Utils.applyStyles(toggleButton, OUTLINE_TOGGLE_BUTTON_PROPS);
      headerDiv.appendChild(toggleButton);

      outlineContainer.appendChild(headerDiv);

      const titleDiv = document.createElement("div");
      Utils.applyStyles(titleDiv, OUTLINE_TITLE_PROPS);
      titleDiv.textContent = freshChatData.title || DEFAULT_CHAT_TITLE;
      titleDiv.title = "tags: " + freshChatData.tags.join(", ");
      titleDiv.id = OUTLINE_TITLE_ID;
      outlineContainer.appendChild(titleDiv);

      // New: Select All checkbox and label section (below header)
      const selectAllContainer = document.createElement("div");
      Utils.applyStyles(selectAllContainer, SELECT_ALL_CONTAINER_PROPS);
      selectAllContainer.id = "outline-select-all-container"; // For easier hiding/showing

      const masterCheckbox = document.createElement("input");
      masterCheckbox.type = "checkbox";
      masterCheckbox.id = "outline-select-all";
      masterCheckbox.checked = true; // Default to checked
      Utils.applyStyles(masterCheckbox, OUTLINE_CHECKBOX_PROPS);
      // masterCheckbox.onchange will be set later after updateSelectedCountDisplay is defined and elements exist
      selectAllContainer.appendChild(masterCheckbox);

      const selectAllLabel = document.createElement("span");
      selectAllContainer.appendChild(selectAllLabel); // Append label here, content set later
      outlineContainer.appendChild(selectAllContainer);

      // Search Bar
      const searchInput = document.createElement("input");
      searchInput.type = "text";
      searchInput.id = "outline-search-input";
      searchInput.placeholder =
        "Search text or regex in user queries & AI responses.";
      Utils.applyStyles(searchInput, SEARCH_INPUT_PROPS);
      outlineContainer.appendChild(searchInput);

      const noMatchMessage = document.createElement("div");
      noMatchMessage.id = "outline-no-match-message";
      noMatchMessage.textContent = "Your search text didn't match any items";
      Utils.applyStyles(noMatchMessage, NO_MATCH_MESSAGE_PROPS);
      noMatchMessage.style.display = "none"; // Hidden by default
      outlineContainer.appendChild(noMatchMessage);

      const hr = document.createElement("hr"); // Horizontal rule
      hr.style.cssText =
        "border: none; border-top: 1px solid #eee; margin: 5px 0;";
      outlineContainer.appendChild(hr);

      // List of messages
      const messageListDiv = document.createElement("div");
      messageListDiv.id = "outline-message-list";
      Utils.applyStyles(messageListDiv, MESSAGE_LIST_PROPS);

      let userQuestionCount = 0; // This will be 'y' (total items)

      const updateSelectedCountDisplay = () => {
        const totalUserMessages = userQuestionCount; // 'y'
        let selectedAndVisibleMessages = 0;

        // Only count if the outline is not collapsed
        if (!UIManager._outlineIsCollapsed) {
          const allCheckboxes = outlineContainer.querySelectorAll(
            ".outline-item-checkbox"
          );
          allCheckboxes.forEach((checkbox) => {
            // Check if the checkbox is checked AND its parent div is visible due to search filter
            const parentItemDiv = checkbox.closest("div");
            if (
              checkbox.checked &&
              parentItemDiv &&
              window.getComputedStyle(parentItemDiv).display !== "none"
            ) {
              selectedAndVisibleMessages++;
            }
          });
        }

        // Clear existing content safely
        while (selectAllLabel.firstChild) {
          selectAllLabel.removeChild(selectAllLabel.firstChild);
        }

        // Create a strong element for bold text
        const strongElement = document.createElement("strong");
        strongElement.appendChild(
          document.createTextNode("Items to export:  ")
        );
        strongElement.appendChild(
          document.createTextNode(selectedAndVisibleMessages.toString())
        );
        strongElement.appendChild(document.createTextNode(" out of "));
        strongElement.appendChild(
          document.createTextNode(totalUserMessages.toString())
        );

        selectAllLabel.appendChild(strongElement);
      };

      // Store references to the actual itemDiv elements for easy access during search
      const outlineItemElements = new Map(); // Map<messageId, itemDiv>

      ChatExporter._currentChatData.messages.forEach((msg, index) => {
        if (msg.author === "user") {
          userQuestionCount++; // Increment 'y'
          const itemDiv = document.createElement("div");
          Utils.applyStyles(itemDiv, OUTLINE_ITEM_PROPS);
          itemDiv.dataset.userMessageId = msg.id; // Store user message ID for search lookup

          const checkbox = document.createElement("input");
          checkbox.type = "checkbox";
          checkbox.checked = true; // Default to checked
          checkbox.className = "outline-item-checkbox"; // Add class for easy selection
          checkbox.dataset.messageId = msg.id; // Store message ID on checkbox
          checkbox.dataset.responseId = msg.responseId || "";
          checkbox.dataset.preview = (msg.contentText || "").slice(0, 180);
          const selectionKey = msg.responseId || msg.id;
          checkbox.checked =
            !hadPreviousOutline ||
            !seenSelectionKeys.has(selectionKey) ||
            checkedSelectionKeys.has(selectionKey);
          Utils.applyStyles(checkbox, OUTLINE_CHECKBOX_PROPS);
          checkbox.onchange = (e) => {
            // Update master checkbox state based on individual checkboxes
            const allVisibleCheckboxes = Array.from(
              outlineContainer.querySelectorAll(
                ".outline-item-checkbox:not([style*='display: none'])"
              )
            );
            const allVisibleChecked = allVisibleCheckboxes.every(
              (cb) => cb.checked
            );
            masterCheckbox.checked = allVisibleChecked;
            updateSelectedCountDisplay(); // Update count on individual checkbox change
          };
          itemDiv.appendChild(checkbox);

          const itemText = document.createElement("span");
          itemText.textContent = `${userQuestionCount}: ${Utils.truncate(
            msg.contentText,
            40
          )}`; // Truncate to 40
          itemText.style.cursor = "pointer"; // Set cursor to hand
          itemText.style.textDecoration = "none"; // Remove underline
          itemText.title = `${userQuestionCount}: ${Utils.truncate(
            msg.contentText.replace(/\n+/g, "\n"),
            140
          )}`; // Truncate to 140 // Add tooltip

          // Add hover effect
          itemText.onmouseover = () => {
            itemText.style.backgroundColor = "#f0f0f0"; // Light gray background on hover
            itemText.style.color = "#5b3f87"; // Change text color on hover
          };
          itemText.onmouseout = () => {
            itemText.style.backgroundColor = "transparent"; // Revert background on mouse out
            itemText.style.color = "#333"; // Revert text color on mouse out (assuming default is #333, adjust if needed)
          };

          itemText.onclick = () => {
            const message = ChatExporter._currentChatData.messages.find(
              (m) => m.id === msg.id
            );
            if (message && message.responseId) {
              ChatExporter.scrollGrokToResponse(message.responseId);
              return;
            }
            if (message && message.contentHtml && message.contentHtml.scrollIntoView) {
              message.contentHtml.scrollIntoView({
                behavior: "smooth",
                block: "start",
              });
            }
          };
          itemDiv.appendChild(itemText);

          messageListDiv.appendChild(itemDiv);
          outlineItemElements.set(msg.id, itemDiv);

          // Add to selected IDs by default (will be refreshed on export anyway)
          ChatExporter._selectedMessageIds.add(msg.id);
        } else {
          // For AI responses, if they follow a selected user message, also add them to selected IDs
          // This is a pre-population, actual selection is determined on export.
          let prevUserMessage = null;
          const msgIndex = ChatExporter._currentChatData.messages.indexOf(msg);
          for (let i = msgIndex - 1; i >= 0; i--) {
            if (ChatExporter._currentChatData.messages[i].author === "user") {
              prevUserMessage = ChatExporter._currentChatData.messages[i];
              break;
            }
          }
          if (
            prevUserMessage &&
            ChatExporter._selectedMessageIds.has(prevUserMessage.id)
          ) {
            ChatExporter._selectedMessageIds.add(msg.id);
          }
        }
      });

      // Now set the master checkbox onchange after userQuestionCount is final
      masterCheckbox.onchange = (e) => {
        const isChecked = e.target.checked;
        // Only toggle visible checkboxes
        const visibleCheckboxes = outlineContainer.querySelectorAll(
          ".outline-item-checkbox:not([style*='display: none'])"
        );
        visibleCheckboxes.forEach((cb) => {
          cb.checked = isChecked;
        });
        updateSelectedCountDisplay(); // Update count on master checkbox change
      };

      outlineContainer.appendChild(messageListDiv);

      // Initial call to set the display text once all checkboxes are rendered and userQuestionCount is final
      // This call is now placed AFTER messageListDiv (containing all checkboxes) is appended to outlineContainer.
      updateSelectedCountDisplay();

      // --- Search Bar Logic ---
      searchInput.oninput = () => {
        const searchText = searchInput.value.trim(); // Get the raw input text
        let anyMatchFound = false;
        let searchRegex;
        let regexError = false;

        // Reset previous error message and style
        noMatchMessage.textContent = "Your search text didn't match any items";
        noMatchMessage.style.color = "#7e7e7e"; // Default color

        if (searchText === "") {
          // If search text is empty, no regex is needed, all items will be shown
        } else {
          try {
            // Create a RegExp object from the search input.
            // The 'i' flag is added by default for case-insensitive search.
            // Users can still specify other flags (e.g., /pattern/gi) directly in the input.
            searchRegex = new RegExp(searchText, "i");
          } catch (e) {
            regexError = true;
            // Display an error message for invalid regex
            noMatchMessage.textContent = `Invalid regex: ${e.message}`;
            noMatchMessage.style.color = "red"; // Make error message red
            noMatchMessage.style.display = "block";
            messageListDiv.style.display = "none";

            // Hide all outline items if there's a regex error
            outlineItemElements.forEach((itemDiv) => {
              itemDiv.style.display = "none";
            });
            masterCheckbox.checked = false; // No valid visible items
            updateSelectedCountDisplay(); // Update the count display
            return; // Exit the function early if regex is invalid
          }
        }

        const messages = ChatExporter._currentChatData.messages;
        const userMessageMap = new Map();

        // Group user messages with their immediate AI responses
        for (let i = 0; i < messages.length; i++) {
          const msg = messages[i];
          if (msg.author === "user") {
            const userMsg = msg;
            let aiMsg = null;
            if (i + 1 < messages.length && messages[i + 1].author === "ai") {
              aiMsg = messages[i + 1];
            }
            userMessageMap.set(userMsg.id, { user: userMsg, ai: aiMsg });
          }
        }

        outlineItemElements.forEach((itemDiv, userMsgId) => {
          const userAiPair = userMessageMap.get(userMsgId);
          let match = false;

          if (userAiPair) {
            const userContent = userAiPair.user.contentText;
            const aiContent = userAiPair.ai ? userAiPair.ai.contentText : "";

            if (searchText === "") {
              match = true; // If search box is empty, consider it a match (show all)
            } else if (searchRegex) {
              // Use regex.test() for matching against content
              if (
                searchRegex.test(userContent) ||
                searchRegex.test(aiContent)
              ) {
                match = true;
              }
            }
          }

          if (match) {
            itemDiv.style.display = "flex";
            anyMatchFound = true;
          } else {
            itemDiv.style.display = "none";
          }
        });

        // Show/hide no match message and adjust message list visibility
        if (searchText !== "" && !anyMatchFound && !regexError) {
          noMatchMessage.style.display = "block";
          messageListDiv.style.display = "none";
        } else if (searchText === "" || anyMatchFound) {
          noMatchMessage.style.display = "none";
          if (!UIManager._outlineIsCollapsed) {
            // Only show message list if outline is expanded
            // Keep this as a fallback if messageListDiv display is not primarily controlled by flexGrow
            messageListDiv.style.display = "block";
          }
        }

        // After filtering, update master checkbox and count display based on visible items
        const visibleCheckboxes = outlineContainer.querySelectorAll(
          ".outline-item-checkbox:not([style*='display: none'])"
        );
        const allVisibleChecked =
          visibleCheckboxes.length > 0 &&
          Array.from(visibleCheckboxes).every((cb) => cb.checked);
        masterCheckbox.checked = allVisibleChecked;
        updateSelectedCountDisplay();
      };
      // --- End Search Bar Logic ---
      if (preservedSearch) {
        searchInput.value = preservedSearch;
        searchInput.dispatchEvent(new Event("input"));
      }

      // Ensure visibility based on collapse state
      if (UIManager._outlineIsCollapsed) {
        titleDiv.style.display = "none";
        selectAllContainer.style.display = "none";
        searchInput.style.display = "none";
        noMatchMessage.style.display = "none";
        hr.style.display = "none";
        messageListDiv.style.display = "none";
      } else {
        titleDiv.style.display = "flex";
        selectAllContainer.style.display = "flex";
        searchInput.style.display = "block";
        // noMatchMessage and messageListDiv display will be handled by searchInput.oninput
        hr.style.display = "block";
      }
    },

    /**
     * Toggles the collapse state of the outline div.
     */
    toggleOutlineCollapse() {
      UIManager._outlineIsCollapsed = !UIManager._outlineIsCollapsed;
      // New: Save the new state to localStorage
      localStorage.setItem(
        OUTLINE_COLLAPSED_STATE_KEY,
        UIManager._outlineIsCollapsed.toString()
      );

      const outlineContainer = document.querySelector(
        `#${OUTLINE_CONTAINER_ID}`
      );
      const titleDiv = document.querySelector(`#${OUTLINE_TITLE_ID}`);
      const selectAllContainer = document.querySelector(
        "#outline-select-all-container"
      );
      const searchInput = document.querySelector("#outline-search-input");
      const noMatchMessage = document.querySelector(
        "#outline-no-match-message"
      );
      const hr = outlineContainer.querySelector("hr");
      const messageListDiv = document.querySelector("#outline-message-list");
      const toggleButton = document.querySelector("#outline-toggle-btn");

      if (UIManager._outlineIsCollapsed) {
        Utils.applyStyles(outlineContainer, {
          ...OUTLINE_CONTAINER_PROPS,
          ...OUTLINE_CONTAINER_COLLAPSED_PROPS,
        });
        if (titleDiv) titleDiv.style.display = "none";
        if (selectAllContainer) selectAllContainer.style.display = "none";
        if (searchInput) searchInput.style.display = "none";
        if (noMatchMessage) noMatchMessage.style.display = "none";
        if (hr) hr.style.display = "none";
        if (messageListDiv) messageListDiv.style.display = "none";
        if (toggleButton) toggleButton.textContent = "▲";
      } else {
        Utils.applyStyles(outlineContainer, OUTLINE_CONTAINER_PROPS);
        if (titleDiv) titleDiv.style.display = "flex";
        if (selectAllContainer) selectAllContainer.style.display = "flex";
        if (searchInput) searchInput.style.display = "block";
        // noMatchMessage and messageListDiv display depend on search state, not just collapse
        if (hr) hr.style.display = "block";
        // Trigger a re-evaluation of search filter if it was active
        const currentSearchText = searchInput
          ? searchInput.value.toLowerCase().trim()
          : "";
        if (currentSearchText !== "") {
          searchInput.dispatchEvent(new Event("input")); // Re-run search filter
        } else {
          // If no search text, ensure all messages are visible
          if (messageListDiv) messageListDiv.style.display = "block";
          const allItems = outlineContainer.querySelectorAll(
            ".outline-item-checkbox"
          );
          allItems.forEach((cb) => {
            const parentDiv = cb.closest("div");
            if (parentDiv) parentDiv.style.display = "flex";
          });
          if (noMatchMessage) noMatchMessage.style.display = "none";
        }
        if (toggleButton) toggleButton.textContent = "▼";
      }
    },

    /**
     * Attempts to auto-scroll the Gemini chat to the top to load all messages.
     * This function uses an iterative approach to handle dynamic loading.
     */
    autoScrollToTop: async function () {
      if (UIManager.autoScrollEnabled === false) return; // Exit early if disabled

      if (CURRENT_PLATFORM !== GEMINI) {
        // console.log("autoScrollToTop: Not on a Gemini hostname. Returning early.");
        return;
      }

      // Track the current URL to avoid re-scrolling the same chat repeatedly
      const currentUrl = Utils.getCleanUrl();

      // New: Check if we have already effectively started auto-scrolling for this URL.
      // UIManager._lastProcessedChatUrl will be null initially, or explicitly reset by handleUrlChange for new URLs.
      // It will be set to currentUrl *after* the initial message element is found.
      if (UIManager._lastProcessedChatUrl === currentUrl) {
        console.log(
          "Auto-scroll already initiated or completed for this URL. Skipping."
        );
        return;
      }

      // console.log(`Auto-scroll triggered for new URL: ${currentUrl}`);

      let scrollableElement =
        document.querySelector('[data-test-id="chat-history-container"]') || // **PRIMARY TARGET (CONFIRMED BY LOGS)**
        document.querySelector("#chat-history") || // Fallback to chat history div by ID
        document.querySelector("main") || // Fallback to main element
        document.documentElement; // Final fallback to the document's root element

      if (!scrollableElement) {
        return;
      }

      const AUTOSCROLL_MAT_PROGRESS_BAR_POLL_INTERVAL = 50;
      const AUTOSCROLL_MAT_PROGRESS_BAR_APPEAR_TIMEOUT = 3000;
      const AUTOSCROLL_MAT_PROGRESS_BAR_DISAPPEAR_TIMEOUT = 5000;
      const AUTOSCROLL_REPEAT_DELAY = 500;
      const AUTOSCROLL_MAX_RETRY = 3;
      const MESSAGE_ELEMENT_APPEAR_TIMEOUT = 5000;

      let previousMessageCount = -1;
      let retriesForProgressBar = 0;

      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

      const waitForElementToAppear = async (
        selector,
        timeoutMs,
        checkInterval = AUTOSCROLL_MAT_PROGRESS_BAR_POLL_INTERVAL
      ) => {
        const startTime = Date.now();
        return new Promise((resolve) => {
          const interval = setInterval(() => {
            const element = document.querySelector(selector);
            if (element) {
              clearInterval(interval);
              resolve(element);
            } else if (Date.now() - startTime > timeoutMs) {
              clearInterval(interval);
              resolve(null);
            }
          }, checkInterval);
        });
      };

      const waitForElementToDisappear = async (
        selector,
        timeoutMs,
        checkInterval = AUTOSCROLL_MAT_PROGRESS_BAR_POLL_INTERVAL
      ) => {
        const startTime = Date.now();
        return new Promise((resolve) => {
          const interval = setInterval(() => {
            const element = document.querySelector(selector);
            if (
              !element ||
              (element.offsetWidth === 0 && element.offsetHeight === 0)
            ) {
              clearInterval(interval);
              resolve(true);
            } else if (Date.now() - startTime > timeoutMs) {
              clearInterval(interval);
              console.warn(
                `waitForElementToDisappear: Timeout waiting for '${selector}' to disappear.`
              );
              resolve(false);
            }
          }, checkInterval);
        });
      };

      // --- Wait for initial chat messages to appear ---
      // This is crucial for new chat loads from sidebar clicks.
      // console.log("Waiting for initial chat message elements...");
      const initialMessageElement = await waitForElementToAppear(
        GEMINI_MESSAGE_ITEM_SELECTOR,
        MESSAGE_ELEMENT_APPEAR_TIMEOUT
      );

      if (!initialMessageElement) {
        //   "Timeout waiting for chat messages to appear. Auto-scroll cannot proceed."
        console.error(
          "Initial chat message elements did not appear within timeout."
        );
        // If initial messages don't appear, this URL was not successfully processed for auto-scroll.
        // So, reset _lastProcessedChatUrl to null to allow a retry or a different trigger for this URL.
        UIManager._lastProcessedChatUrl = null; // Add this line
        return;
      }
      // console.log("Initial chat message elements found. Starting scroll loop.");

      // Mark this URL as processed *only after* initial messages are found.
      // This ensures that autoScrollToTop will proceed if called for a new URL,
      // and will block subsequent calls for the *same* URL until _lastProcessedChatUrl is reset by handleUrlChange.
      UIManager._lastProcessedChatUrl = currentUrl; // Move this line from the beginning to here.

      // --- IMPORTANT: Attach URL change listeners here after initial chat message elements appears ---
      if (!UIManager._initialListenersAttached) {
        // Only attach them once
        UIManager.initUrlChangeObserver();
        UIManager._initialListenersAttached = true; // Mark that they are attached
      }

      while (true) {
        scrollableElement.scrollTop = 0;
        await delay(50); // Small delay after scroll

        // console.log("Scrolling to top, checking for progress bar...");
        const progressBarElement = await waitForElementToAppear(
          "mat-progress-bar.mdc-linear-progress--indeterminate",
          AUTOSCROLL_MAT_PROGRESS_BAR_APPEAR_TIMEOUT
        );

        if (progressBarElement) {
          retriesForProgressBar = 0; // Reset retries if progress bar appeared
          // console.log("Progress bar appeared. Waiting for it to disappear...");
          const disappeared = await waitForElementToDisappear(
            "mat-progress-bar.mdc-linear-progress--indeterminate",
            AUTOSCROLL_MAT_PROGRESS_BAR_DISAPPEAR_TIMEOUT
          );
          if (!disappeared) {
            console.warn(
              "autoScrollToTop: mat-progress-bar did not disappear within expected time."
            );
          }
        } else {
          // If progress bar doesn't appear, increment retry count
          retriesForProgressBar++;

          if (retriesForProgressBar > AUTOSCROLL_MAX_RETRY) {
            break;
          }
          await delay(AUTOSCROLL_REPEAT_DELAY);
          continue; // Continue loop to try scrolling again
        }

        const currentChatData = ChatExporter.extractGeminiChatData(document);
        const currentMessageCount = currentChatData
          ? currentChatData.messages.length
          : 0;

        if (currentMessageCount > previousMessageCount) {
          previousMessageCount = currentMessageCount;
          retriesForProgressBar = 0; // Reset retries if new messages found
        } else {
          // No new messages detected after a scroll attempt (and progress bar check)
          // If we had messages before, and now no new ones, it means we reached the top.
          // console.log("autoScrollToTop: No NEW messages detected after this load cycle. Checking for termination conditions.");
          if (previousMessageCount !== -1) {
            // console.log("autoScrollToTop: Assuming end of chat due to no new messages after loading.");
            break;
          }
        }

        await delay(AUTOSCROLL_REPEAT_DELAY);
      }

      // console.log("autoScrollToTop: Auto-scroll process complete. Final message count:", previousMessageCount);
      UIManager.addOutlineControls();
    },

    /**
     * Handles URL changes to trigger auto-scroll for new Gemini chats.
     * This will only be attached AFTER the initial page load auto-scroll finishes.
     */
    handleUrlChange: function () {
      const newUrl = Utils.getCleanUrl();
      // console.log(
      //   "URL Change Detected (popstate or customHistoryChange):",
      //   newUrl
      // );

      const isGeminiChatUrl =
        GEMINI_HOSTNAMES.some((host) => newUrl.includes(host)) &&
        newUrl.includes("/app");

      if (isGeminiChatUrl) {
        // Trigger auto-scroll for valid Gemini chat URLs.
        setTimeout(() => {
          UIManager.autoScrollToTop();
        }, 100); // Small delay to allow DOM to update before triggering
      } else {
        console.log(
          "URL is not a Gemini chat URL. Skipping auto-scroll for:",
          newUrl
        );
      }
    },

    /**
     * Initializes a MutationObserver to ensure the controls are always present
     * and to regenerate the outline on DOM changes.
     */
    initObserver() {
      let outlineTimer = null;
      const restoreControls = () => {
        try {
          const existing = document.getElementById(EXPORT_CONTAINER_ID);
          if (existing && !existing.isConnected) existing.remove();
          if (!document.getElementById("export-debug-btn")) {
            if (existing) existing.remove();
            UIManager.addExportControls();
          }
          UIManager.pinExporterChrome(document.getElementById("export-chrome"));
          UIManager.ensureExportStatus();
          UIManager.ensurePriorExports();
        } catch (error) {
          ChatExporter._lastError = String(error);
        }
      };
      const observer = new MutationObserver(() => {
        restoreControls();
        clearTimeout(outlineTimer);
        outlineTimer = setTimeout(() => {
          try {
            UIManager.addOutlineControls();
          } catch (error) {
            ChatExporter._lastError = String(error);
          }
        }, 400);
      });

      const watch = () => {
        const target = document.documentElement || document.body;
        if (!target || UIManager._exportObserverTarget === target) return;
        if (UIManager._exportObserverTarget) observer.disconnect();
        try {
          observer.observe(target, {
            childList: true,
            subtree: true,
            attributes: false,
          });
        } catch (error) {
          ChatExporter._lastError = String(error);
          return;
        }
        UIManager._exportObserverTarget = target;
      };
      watch();
      setInterval(() => {
        watch();
        restoreControls();
      }, 1000);

      // Additionally, for Gemini, listen for scroll events on the window or a specific scrollable div
      // if MutationObserver isn't sufficient for detecting all content loads.
      if (CURRENT_PLATFORM === GEMINI) {
        let scrollTimeout;
        window.addEventListener(
          "scroll",
          () => {
            clearTimeout(scrollTimeout);
            scrollTimeout = setTimeout(() => {
              // Only regenerate if title or tags are different or current data count is less than actual count (implies more loaded)
              const newChatData = ChatExporter.extractGeminiChatData(document);
              if (
                newChatData &&
                ChatExporter._currentChatData &&
                (newChatData._raw_title !==
                  ChatExporter._currentChatData._raw_title ||
                  newChatData.messages.length >
                    ChatExporter._currentChatData.messages.length)
              ) {
                UIManager.addOutlineControls(); // Regenerate outline
              }
            }, 500); // Debounce scroll events
          },
          true
        ); // Use capture phase to ensure it works
      }
    },

    /**
     * Sets up the event listeners for URL changes (popstate and customHistoryChange).
     * This function will be called *after* the initial page load auto-scroll.
     */
    initUrlChangeObserver: function () {
      // console.log("Attaching URL change listeners.");
      window.addEventListener("popstate", UIManager.handleUrlChange);

      // Overwrite history.pushState and history.replaceState to dispatch custom event
      (function (history) {
        const pushState = history.pushState;
        history.pushState = function (state) {
          if (typeof history.onpushstate == "function") {
            history.onpushstate({ state: state });
          }
          const customEvent = new Event("customHistoryChange");
          window.dispatchEvent(customEvent);
          return pushState.apply(history, arguments);
        };

        const replaceState = history.replaceState;
        history.replaceState = function (state) {
          if (typeof history.onreplacestate == "function") {
            history.onreplacestate({ state: state });
          }
          const customEvent = new Event("customHistoryChange");
          window.dispatchEvent(customEvent);
          return replaceState.apply(history, arguments);
        };
      })(window.history);

      window.addEventListener("customHistoryChange", UIManager.handleUrlChange);
    },

    /**
     * Sets up keyboard shortcuts for exporting.
     * Alt + M for Markdown, Alt + J for JSON.
     */
    setupShortcuts() {
      document.addEventListener("keydown", (e) => {
        // Check if the user is typing in an input field
        const isInput =
          e.target.tagName === "INPUT" ||
          e.target.tagName === "TEXTAREA" ||
          e.target.isContentEditable;

        if (isInput) return;

        // Alt + M -> Export the training zip
        if (e.altKey && e.code === "KeyM") {
          e.preventDefault();
          ChatExporter.initiateExport("train");
        }

        // Alt + J -> Export JSON
        if (e.altKey && e.code === "KeyJ") {
          e.preventDefault();
          ChatExporter.initiateExport("json");
        }

        if (CURRENT_PLATFORM === GEMINI && e.altKey && e.code === "KeyA") {
          e.preventDefault();
          UIManager.autoScrollEnabled = !UIManager.autoScrollEnabled;
          GM_setValue("gm_auto_scroll_enabled", UIManager.autoScrollEnabled);
          const label = document.getElementById("ai-exporter-scroll-status");
          if (label) {
            const isEnabled = UIManager.autoScrollEnabled;
            const statusText = isEnabled ? "ON" : "OFF";

            label.textContent = `⬆️ ${statusText}`;
            label.title = `Auto-scroll is ${statusText} (Press ALT+A to toggle)`;

            label.style.color = isEnabled ? "#1e7e34" : "#bd2130";
            label.style.backgroundColor = isEnabled ? "#e8f5e9" : "#fbe9e7";
            label.style.borderColor = isEnabled ? "#c3e6cb" : "#ffcdd2";
          }
        }
      });
    },

    /**
     * Initializes the UI components by adding controls and setting up the observer.
     */
    init() {
      if (CURRENT_PLATFORM === OPEN_WEBUI && !ChatExporter._openWebUIConfirmed) {
        ChatExporter.confirmOpenWebUI()
          .then((isOpenWebUI) => {
            if (!isOpenWebUI) {
              return;
            }
            ChatExporter._openWebUIConfirmed = true;
            UIManager.init();
          })
          .catch((error) => {
            console.error("Open WebUI was not detected.", error);
          });
        return;
      }

      UIManager.setupShortcuts();

      try {
        const storedCollapsedState = localStorage.getItem(
          OUTLINE_COLLAPSED_STATE_KEY
        );
        UIManager._outlineIsCollapsed = storedCollapsedState === "true";
      } catch (error) {
        UIManager._outlineIsCollapsed = false;
        ChatExporter._lastError = String(error);
      }

      // Add controls after DOM is ready
      if (
        document.readyState === "complete" ||
        document.readyState === "interactive"
      ) {
        // console.log("DOM is ready (complete or interactive). Setting timeout for UI controls.");
        setTimeout(() => {
          try {
            UIManager.addExportControls();
            UIManager.addOutlineControls();
          } catch (error) {
            ChatExporter._lastError = String(error);
          }
          // New: Initiate auto-scroll for Gemini after controls are set up
          // console.log("Checking if current host is a Gemini hostname...");
          if (CURRENT_PLATFORM === GEMINI) {
            setTimeout(() => {
              // console.log("Delayed auto-scroll initiated."); // Debug log
              UIManager.autoScrollToTop(); // This call will now use the async logic below
            }, AUTOSCROLL_INITIAL_DELAY);
          }
        }, DOM_READY_TIMEOUT); // DOM_READY_TIMEOUT is assumed to be defined elsewhere, e.g., 1000ms
      } else {
        // console.log("DOM not yet ready. Adding DOMContentLoaded listener.");
        window.addEventListener("DOMContentLoaded", () =>
          setTimeout(() => {
            try {
              UIManager.addExportControls();
              UIManager.addOutlineControls();
            } catch (error) {
              ChatExporter._lastError = String(error);
            }
            // New: Initiate auto-scroll for Gemini after controls are set up
            // console.log("Checking if current host is a Gemini hostname (from DOMContentLoaded).");
            if (CURRENT_PLATFORM === GEMINI) {
              setTimeout(() => {
                // console.log("Delayed auto-scroll initiated (from DOMContentLoaded)."); // Debug log
                UIManager.autoScrollToTop(); // This call will now use the async logic below
              }, AUTOSCROLL_INITIAL_DELAY);
            }
          }, DOM_READY_TIMEOUT)
        );
      }

      UIManager.initObserver();

      if (CURRENT_PLATFORM === GROK) {
        let lastGrokKey = ChatExporter.grokLocationKey();
        setInterval(() => {
          const nextKey = ChatExporter.grokLocationKey();
          if (nextKey === lastGrokKey) return;
          lastGrokKey = nextKey;
          ChatExporter._grokFullChat = null;
          ChatExporter._grokFullChatKey = null;
          ChatExporter._grokCacheAt = 0;
          ChatExporter._grokKeptBubbles = new Map();
          ChatExporter.ensureGrokFullChat({ force: true });
        }, 1000);
      }

      if (CURRENT_PLATFORM === GROK) {
        ChatExporter.watchGrokMatches();
      }

      if (CURRENT_PLATFORM === CLAUDE) {
        let lastClaudeKey = ChatExporter.claudeLocationKey();
        setInterval(() => {
          const nextKey = ChatExporter.claudeLocationKey();
          if (nextKey === lastClaudeKey) return;
          lastClaudeKey = nextKey;
          ChatExporter._claudeFullChat = null;
          ChatExporter._claudeFullChatKey = null;
          ChatExporter.ensureClaudeChat({ force: true });
        }, 1000);
      }

      if (CURRENT_PLATFORM === CHATGPT) {
        let lastChatGPTKey = ChatExporter.chatgptLocationKey();
        setInterval(() => {
          const nextKey = ChatExporter.chatgptLocationKey();
          if (nextKey === lastChatGPTKey) return;
          lastChatGPTKey = nextKey;
          ChatExporter._chatgptFullChat = null;
          ChatExporter._chatgptFullChatKey = null;
          ChatExporter._chatgptSeenModel = new Map();
          ChatExporter.ensureChatGPTChat({ force: true });
        }, 1000);
      }

      if (CURRENT_PLATFORM === OPEN_WEBUI) {
        let lastOpenWebUIKey = ChatExporter.openWebUILocationKey();
        setInterval(() => {
          const nextKey = ChatExporter.openWebUILocationKey();
          if (nextKey === lastOpenWebUIKey) {
            return;
          }
          lastOpenWebUIKey = nextKey;
          ChatExporter._openWebUIChat = null;
          ChatExporter._openWebUIChatKey = null;
          ChatExporter._openWebUICacheAt = 0;
          if (ChatExporter._openWebUIRefreshTimer) {
            clearTimeout(ChatExporter._openWebUIRefreshTimer);
            ChatExporter._openWebUIRefreshTimer = null;
          }
          ChatExporter.ensureOpenWebUIChat({ force: true });
        }, 1000);
      }

      // To have a uniform look regardless if light or dark theme is used
      injectThemeOverrideStyles();
    },
  };

  // --- Script Initialization ---
  const onBraveSearch =
    HOSTNAME === "search.brave.com" || HOSTNAME.endsWith(".search.brave.com");

  function braveAskPath() {
    return location.pathname === "/ask" || location.pathname.startsWith("/ask/");
  }

  let braveAskUiStarted = false;

  function startBraveAskUi() {
    if (braveAskUiStarted || !onBraveSearch || !braveAskPath()) return;
    braveAskUiStarted = true;
    CURRENT_PLATFORM = BRAVE;
    UIManager.init();
  }

  function watchBraveAskArrival() {
    if (!onBraveSearch || braveAskPath()) return;
    const notify = () => startBraveAskUi();
    window.addEventListener("popstate", notify);
    window.addEventListener("hashchange", notify);
    const wrapHistory = (name) => {
      const original = history[name];
      if (typeof original !== "function" || original.__exporterBraveWrapped) return;
      const wrapped = function () {
        const result = original.apply(this, arguments);
        notify();
        return result;
      };
      wrapped.__exporterBraveWrapped = true;
      history[name] = wrapped;
    };
    wrapHistory("pushState");
    wrapHistory("replaceState");
    const timer = setInterval(() => {
      if (!braveAskPath()) return;
      clearInterval(timer);
      startBraveAskUi();
    }, 400);
  }

  if (window.__EXPORTER_TEST_HOOK__) {
    window.__chatExporter = ChatExporter;
    window.__exporterBuild7z = exporterBuild7z;
    window.__exporterRead7z = exporterRead7z;
  } else if (onBraveSearch && CURRENT_PLATFORM !== BRAVE) {
    // Search results load first. Ask is a new address with no reload, so wait for it.
    watchBraveAskArrival();
  } else {
    if (CURRENT_PLATFORM === BRAVE) braveAskUiStarted = true;
    UIManager.init();
  }
})();
