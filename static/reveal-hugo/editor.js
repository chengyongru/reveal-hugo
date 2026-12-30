/* Reveal-Hugo Split-Pane Live Markdown Editor (dev mode only) */
(function () {
  "use strict";

  const meta = window.__REVEAL_HUGO_EDITOR__;
  if (!meta || typeof meta.source !== "string") return;

  const SAVE_ENDPOINT = "http://127.0.0.1:4322/__reveal_hugo_save";
  const PING_ENDPOINT = "http://127.0.0.1:4322/__reveal_hugo_ping";
  const STORAGE_WIDTH_KEY = "rh_editor_width_v1";
  const STORAGE_AUTOSAVE_KEY = "rh_editor_autosave_v1";
  const IDB_NAME = "reveal_hugo_editor_handles_v1";
  const IDB_STORE = "handles";

  const originalEol = meta.source.includes("\r\n") ? "\r\n" : "\n";

  // ---------------------------------------------------------------------------
  // 1. Lossless Reveal-Hugo Markdown Parser & Serializer
  // ---------------------------------------------------------------------------

  function normalizeLf(str) {
    return String(str || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  }

  function restoreEol(str) {
    const lf = normalizeLf(str);
    return originalEol === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
  }

  function extractFrontMatter(text) {
    const lf = normalizeLf(text);
    let m = lf.match(/^(\+\+\+\n[\s\S]*?\n\+\+\+\n?)/);
    if (m) return { frontMatter: m[1].trimEnd(), body: lf.slice(m[1].length) };
    m = lf.match(/^(---\n[\s\S]*?\n---\n?)/);
    if (m) return { frontMatter: m[1].trimEnd(), body: lf.slice(m[1].length) };
    return { frontMatter: "", body: lf };
  }

  function parseDoc(rawText) {
    const { frontMatter, body } = extractFrontMatter(rawText);
    const lines = body.split("\n");
    const columns = [];

    let inFence = false;
    let fenceChar = "";
    let fenceLen = 0;
    let inNote = false;
    let activeSection = null;
    let buf = [];

    const flushBuf = (targetSlides, allowEmpty) => {
      const joined = buf.join("\n").trim();
      buf = [];
      if (joined || allowEmpty) {
        targetSlides.push(joined);
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
      if (fenceMatch) {
        const ticks = fenceMatch[1];
        const rest = fenceMatch[2].trim();
        if (!inFence) {
          inFence = true;
          fenceChar = ticks[0];
          fenceLen = ticks.length;
          buf.push(line);
          continue;
        } else if (ticks[0] === fenceChar && ticks.length >= fenceLen && rest === "") {
          inFence = false;
          fenceChar = "";
          fenceLen = 0;
          buf.push(line);
          continue;
        }
      }

      if (!inFence) {
        if (/\{\{%\s*note\s*%\}\}/.test(line)) inNote = true;
        if (inNote) {
          buf.push(line);
          if (/\{\{%\s*\/note\s*%\}\}/.test(line)) inNote = false;
          continue;
        }

        if (/^\{\{[<%]\s*section\s*[%>]\}\}$/.test(trimmed)) {
          const prev = buf.join("\n").trim();
          buf = [];
          if (prev) columns.push({ isSection: false, slides: [prev] });
          activeSection = {
            isSection: true,
            openTag: trimmed,
            closeTag: trimmed.replace("section", "/section"),
            slides: [],
          };
          continue;
        }

        if (/^\{\{[<%]\s*\/section\s*[%>]\}\}$/.test(trimmed) && activeSection) {
          flushBuf(activeSection.slides, activeSection.slides.length === 0);
          activeSection.closeTag = trimmed;
          columns.push(activeSection);
          activeSection = null;
          continue;
        }

        if (/^[ \t]*---[ \t]*$/.test(line)) {
          if (activeSection) {
            flushBuf(activeSection.slides, true);
          } else {
            const prev = buf.join("\n").trim();
            buf = [];
            if (prev) columns.push({ isSection: false, slides: [prev] });
          }
          continue;
        }
      }

      buf.push(line);
    }

    if (activeSection) {
      flushBuf(activeSection.slides, activeSection.slides.length === 0);
      columns.push(activeSection);
    } else {
      const rest = buf.join("\n").trim();
      if (rest) columns.push({ isSection: false, slides: [rest] });
    }

    if (columns.length === 0) {
      columns.push({ isSection: false, slides: [""] });
    }

    return { frontMatter, columns };
  }

  function serializeDoc(doc) {
    const colStrings = doc.columns.map((col) => {
      if (col.isSection) {
        const inner = col.slides.map((s) => s.trim()).join("\n\n---\n\n");
        return `${col.openTag || "{{% section %}}"}\n\n${inner}\n\n${col.closeTag || "{{% /section %}}"}`;
      }
      return (col.slides[0] || "").trim();
    });
    const body = colStrings.join("\n\n---\n\n");
    const prefix = doc.frontMatter ? `${doc.frontMatter.trimEnd()}\n\n` : "";
    return `${prefix}${body}\n`;
  }

  function splitSlideAndNote(slideMd) {
    const lf = normalizeLf(slideMd);
    const re = /\{\{%\s*note\s*%\}\}([\s\S]*?)\{\{%\s*\/note\s*%\}\}/g;
    const matches = [...lf.matchAll(re)];
    if (matches.length === 0) {
      return { body: lf.trim(), note: "", multiNote: false };
    }
    if (matches.length === 1) {
      const m = matches[0];
      const before = lf.slice(0, m.index).trimEnd();
      const after = lf.slice(m.index + m[0].length).trimStart();
      const body = after ? `${before}\n\n${after}` : before;
      return { body: body.trim(), note: m[1].trim(), multiNote: false };
    }
    return { body: lf.trim(), note: "", multiNote: true };
  }

  function joinSlideAndNote(body, note, multiNote) {
    if (multiNote) return normalizeLf(body).trim();
    const cleanBody = normalizeLf(body).trim();
    const cleanNote = normalizeLf(note).trim();
    if (!cleanNote) return cleanBody;
    return `${cleanBody}\n\n{{% note %}}\n${cleanNote}\n{{% /note %}}`;
  }

  function extractSlideTitle(slideMd, h, v) {
    const { body } = splitSlideAndNote(slideMd);
    const lines = body.split("\n");
    for (const l of lines) {
      const m = l.match(/^\s*#{1,6}\s+(.+?)\s*$/);
      if (m) return m[1].replace(/[*_`]/g, "").trim();
    }
    for (const l of lines) {
      const t = l.trim();
      if (t && !t.startsWith("```") && !t.startsWith("|")) {
        return t.replace(/^[-+*]\s+/, "").replace(/[*_`]/g, "").slice(0, 28);
      }
    }
    return `Slide ${h + 1}.${v + 1}`;
  }

  // Locate character ranges of each (h, v) slide inside full raw text for cursor sync
  function computeSlideOffsets(rawText) {
    const lf = normalizeLf(rawText);
    const { frontMatter, body } = extractFrontMatter(lf);
    const bodyStart = frontMatter ? lf.indexOf(body, frontMatter.length) : 0;
    const lines = body.split("\n");
    const ranges = [];

    let inFence = false;
    let fenceChar = "";
    let fenceLen = 0;
    let inNote = false;
    let inSection = false;
    let h = 0;
    let v = 0;
    let slideStart = bodyStart;
    let hasContent = false;
    let offset = bodyStart;

    const pushRange = (endPos, curH, curV) => {
      ranges.push({ h: curH, v: curV, start: slideStart, end: endPos });
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineEnd = offset + line.length + (i < lines.length - 1 ? 1 : 0);
      const trimmed = line.trim();

      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
      if (fenceMatch) {
        const ticks = fenceMatch[1];
        const rest = fenceMatch[2].trim();
        if (!inFence) {
          inFence = true;
          fenceChar = ticks[0];
          fenceLen = ticks.length;
          hasContent = true;
          offset = lineEnd;
          continue;
        } else if (ticks[0] === fenceChar && ticks.length >= fenceLen && rest === "") {
          inFence = false;
          fenceChar = "";
          fenceLen = 0;
          offset = lineEnd;
          continue;
        }
      }

      if (!inFence) {
        if (/\{\{%\s*note\s*%\}\}/.test(line)) inNote = true;
        if (inNote) {
          hasContent = true;
          if (/\{\{%\s*\/note\s*%\}\}/.test(line)) inNote = false;
          offset = lineEnd;
          continue;
        }

        if (/^\{\{[<%]\s*section\s*[%>]\}\}$/.test(trimmed)) {
          if (hasContent) {
            pushRange(offset, h, 0);
            h += 1;
          }
          inSection = true;
          v = 0;
          slideStart = lineEnd;
          hasContent = false;
          offset = lineEnd;
          continue;
        }

        if (/^\{\{[<%]\s*\/section\s*[%>]\}\}$/.test(trimmed) && inSection) {
          pushRange(offset, h, v);
          inSection = false;
          h += 1;
          v = 0;
          slideStart = lineEnd;
          hasContent = false;
          offset = lineEnd;
          continue;
        }

        if (/^[ \t]*---[ \t]*$/.test(line)) {
          if (inSection) {
            pushRange(offset, h, v);
            v += 1;
            slideStart = lineEnd;
            hasContent = false;
          } else if (hasContent) {
            pushRange(offset, h, 0);
            h += 1;
            slideStart = lineEnd;
            hasContent = false;
          } else {
            slideStart = lineEnd;
          }
          offset = lineEnd;
          continue;
        }
      }

      if (trimmed) hasContent = true;
      offset = lineEnd;
    }

    if (inSection || hasContent) {
      pushRange(lf.length, h, inSection ? v : 0);
    }

    return ranges;
  }

  // ---------------------------------------------------------------------------
  // 2. Client-Side Slide HTML Renderer (matches Hugo + Chroma + Native SVG Mermaid)
  // ---------------------------------------------------------------------------

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderDiffBlock(code) {
    const lines = normalizeLf(code).split("\n");
    const htmlLines = lines.map((line) => {
      const esc = escapeHtml(line) + "\n";
      if (line.startsWith("@@")) {
        return `<span class="line"><span class="cl"><span class="gu">${esc}</span></span></span>`;
      }
      if (line.startsWith("+") && !line.startsWith("+++")) {
        return `<span class="line"><span class="cl"><span class="gi">${esc}</span></span></span>`;
      }
      if (line.startsWith("-") && !line.startsWith("---")) {
        return `<span class="line"><span class="cl"><span class="gd">${esc}</span></span></span>`;
      }
      return `<span class="line"><span class="cl">${esc}</span></span>`;
    });
    return `<div class="highlight"><pre tabindex="0" class="chroma"><code class="nohighlight" data-noescape>${htmlLines.join("")}</code></pre></div>`;
  }

  function getMarked() {
    const plugin = window.Reveal && typeof Reveal.getPlugin === "function" ? Reveal.getPlugin("markdown") : null;
    if (plugin && plugin.marked) return plugin.marked;
    if (window.marked) return window.marked;
    return null;
  }

  function createMarkedRenderer(markedApi) {
    const renderer = new markedApi.Renderer();
    renderer.code = function (codeArg, langArg) {
      let code = codeArg;
      let lang = langArg || "";
      if (codeArg && typeof codeArg === "object") {
        code = codeArg.text || "";
        lang = codeArg.lang || "";
      }
      const cleanLang = String(lang).trim().split(/\s+/)[0].toLowerCase();
      if (cleanLang === "mermaid") {
        return `<div class="mermaid">${escapeHtml(code)}</div>`;
      }
      if (cleanLang === "diff") {
        return renderDiffBlock(code);
      }
      const cls = cleanLang ? `language-${escapeHtml(cleanLang)}` : "nohighlight";
      return `<div class="highlight"><pre tabindex="0" class="chroma"><code class="${cls}" data-rh-hl="1">${escapeHtml(code)}</code></pre></div>`;
    };
    return renderer;
  }

  function mdToHtml(md, markedApi, renderer) {
    if (!markedApi) return `<pre>${escapeHtml(md)}</pre>`;
    const opts = { renderer, gfm: true, breaks: false };
    if (typeof markedApi.parse === "function") return markedApi.parse(md, opts);
    return markedApi(md, opts);
  }

  function renderSlideHtml(slideMd) {
    const markedApi = getMarked();
    const renderer = markedApi ? createMarkedRenderer(markedApi) : null;
    const lf = normalizeLf(slideMd);
    const notes = [];

    // Extract {{% note %}}...{{% /note %}} blocks cleanly
    let body = lf.replace(/\{\{%\s*note\s*%\}\}([\s\S]*?)\{\{%\s*\/note\s*%\}\}/g, (_, inner) => {
      notes.push(inner.trim());
      return "";
    });

    // Basic fragment shortcode support
    body = body.replace(/\{\{<\s*frag\b([^>]*?)\/?\s*>\}\}/g, (_, attrs) => {
      const cMatch = attrs.match(/\bc=(?:"([^"]*)"|'([^']*)')/);
      const clsMatch = attrs.match(/\bclass=(?:"([^"]*)"|'([^']*)')/);
      const content = cMatch ? (cMatch[1] ?? cMatch[2] ?? "") : "";
      const cls = clsMatch ? (clsMatch[1] ?? clsMatch[2] ?? "") : "";
      return `<span class="fragment ${escapeHtml(cls)}">${escapeHtml(content)}</span>`;
    });
    body = body.replace(/\{\{%\s*fragment([^%]*?)%\}\}([\s\S]*?)\{\{%\s*\/fragment\s*%\}\}/g, (_, attrs, inner) => {
      const clsMatch = attrs.match(/\bclass=(?:"([^"]*)"|'([^']*)')/);
      const cls = clsMatch ? (clsMatch[1] ?? clsMatch[2] ?? "") : "";
      return `<span class="fragment ${escapeHtml(cls)}">${mdToHtml(inner.trim(), markedApi, renderer)}</span>`;
    });

    let html = mdToHtml(body.trim(), markedApi, renderer);
    for (const noteMd of notes) {
      html += `\n<aside class="notes">${mdToHtml(noteMd, markedApi, renderer)}</aside>`;
    }
    return html;
  }

  async function hydrateSlideSection(sectionEl, onMermaidStatus) {
    if (!sectionEl) return;

    // 1. Highlight non-diff code blocks via RevealHighlight's hljs
    const hlPlugin = window.Reveal && typeof Reveal.getPlugin === "function" ? Reveal.getPlugin("highlight") : null;
    const hljs = hlPlugin && hlPlugin.hljs ? hlPlugin.hljs : window.hljs;
    if (hljs && typeof hljs.highlightElement === "function") {
      sectionEl.querySelectorAll('code[data-rh-hl="1"]').forEach((codeEl) => {
        if (!codeEl.classList.contains("nohighlight")) {
          try {
            hljs.highlightElement(codeEl);
          } catch (_) {
            // Keep unhighlighted cleanly if language is unknown
          }
        }
      });
    }

    // 2. Render Mermaid diagrams via native SVG config already initialized in javascript.html
    const mermaidNodes = Array.from(sectionEl.querySelectorAll(".mermaid"));
    if (mermaidNodes.length && window.mermaid) {
      mermaidNodes.forEach((el) => el.removeAttribute("data-processed"));
      try {
        if (typeof window.mermaid.run === "function") {
          await window.mermaid.run({ nodes: mermaidNodes });
        } else if (typeof window.mermaid.init === "function") {
          window.mermaid.init(undefined, mermaidNodes);
        }
        if (onMermaidStatus) onMermaidStatus(null);
      } catch (err) {
        if (onMermaidStatus) onMermaidStatus(String(err && err.message ? err.message : err));
      }
    } else if (onMermaidStatus) {
      onMermaidStatus(null);
    }
  }

  // ---------------------------------------------------------------------------
  // 3. IndexedDB FileSystemFileHandle Persistence (Tier-2 Fallback)
  // ---------------------------------------------------------------------------

  function openHandleDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return resolve(null);
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function loadCachedHandle(key) {
    try {
      const db = await openHandleDb();
      if (!db) return null;
      return await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, "readonly");
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (_) {
      return null;
    }
  }

  async function storeCachedHandle(key, handle) {
    try {
      const db = await openHandleDb();
      if (!db) return;
      await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).put(handle, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {
      // Ignore storage errors
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Editor UI Construction & Controller
  // ---------------------------------------------------------------------------

  function initEditor() {
    if (document.getElementById("rh-editor-panel")) return;

    let doc = parseDoc(meta.source);
    let lastSavedRaw = normalizeLf(meta.source);
    let isDirty = false;
    let isOpen = false;
    let mode = "single"; // "single" | "full"
    let curH = 0;
    let curV = 0;
    let curMultiNote = false;
    let isComposing = false;
    let renderTimer = null;
    let autoSaveTimer = null;
    let cursorSyncTimer = null;
    let lastMermaidError = null;
    let localHelperAvailable = null; // null | true | false
    let cachedFileHandle = null;
    let suppressSlideChanged = false;
    let suppressNextLiveReload = false;

    const savedWidth = localStorage.getItem(STORAGE_WIDTH_KEY);
    if (savedWidth) {
      document.documentElement.style.setProperty("--rh-editor-w", savedWidth);
    }

    // Floating toggle button (clean SVG icon, aligned with presentation theme)
    const toggleBtn = document.createElement("button");
    toggleBtn.id = "rh-edit-toggle";
    toggleBtn.type = "button";
    toggleBtn.title = "切换左右分栏编辑模式 (Ctrl+E)";
    toggleBtn.innerHTML = `<span class="rh-toggle-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg></span><span>编辑</span><kbd>Ctrl+E</kbd>`;
    document.body.appendChild(toggleBtn);

    // Editor panel (clean 2-bar minimalist studio)
    const panel = document.createElement("aside");
    panel.id = "rh-editor-panel";
    panel.setAttribute("aria-label", "Markdown 实时编辑器");
    panel.innerHTML = `
      <div class="rh-header">
        <div class="rh-header-left">
          <div class="rh-tabs" role="tablist">
            <button type="button" class="rh-tab rh-active" data-mode="single" role="tab">单页</button>
            <button type="button" class="rh-tab" data-mode="full" role="tab">全文</button>
          </div>
          <select class="rh-slide-select" id="rh-slide-select" aria-label="跳转页面"></select>
        </div>
        <div class="rh-header-right">
          <span class="rh-save-state" id="rh-save-state">已同步</span>
          <label class="rh-autosave-label" title="停顿 1.2 秒后自动保存到本地文件">
            <input type="checkbox" id="rh-autosave-chk">自动
          </label>
          <button type="button" class="rh-btn rh-btn-primary" id="rh-save-btn" title="保存到磁盘 (Ctrl+S)">保存</button>
          <button type="button" class="rh-btn rh-btn-icon" id="rh-download-btn" title="下载 Markdown 文件" aria-label="下载"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg></button>
          <button type="button" class="rh-btn rh-btn-icon" id="rh-close-btn" title="退出编辑模式 (Ctrl+E)" aria-label="关闭"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
        </div>
      </div>
      <div class="rh-toolbar">
        <button type="button" class="rh-tool-btn" data-insert="h3">标题</button>
        <button type="button" class="rh-tool-btn" data-insert="bullet">要点</button>
        <button type="button" class="rh-tool-btn" data-insert="bold">加粗</button>
        <button type="button" class="rh-tool-btn" data-insert="table">表格</button>
        <button type="button" class="rh-tool-btn" data-insert="code">代码</button>
        <button type="button" class="rh-tool-btn" data-insert="mermaid">流程图</button>
        <button type="button" class="rh-tool-btn" data-insert="wrap" id="rh-softwrap-btn" title="切换自动换行">折行</button>
        <span class="rh-toolbar-spacer"></span>
        <button type="button" class="rh-tool-btn" id="rh-add-slide-btn" title="在当前页后插入新幻灯片">+ 新建页</button>
        <span class="rh-toolbar-sep" aria-hidden="true"></span>
        <button type="button" class="rh-tool-btn rh-btn-danger" id="rh-del-slide-btn" title="删除当前幻灯片">删除</button>
      </div>
      <div class="rh-workspace">
        <div class="rh-code-wrap" id="rh-code-wrap">
          <div class="rh-gutter" id="rh-gutter" aria-hidden="true">1</div>
          <textarea class="rh-textarea" id="rh-main-editor" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off"></textarea>
        </div>
        <div class="rh-notes-pane" id="rh-notes-pane">
          <div class="rh-notes-header" id="rh-notes-header">
            <span>演讲备注（{{% note %}}）</span>
            <span id="rh-notes-toggle-icon">▾</span>
          </div>
          <textarea class="rh-notes-textarea" id="rh-notes-editor" spellcheck="false" placeholder="填写本页演讲备注（不会显示在幻灯片正文，按 S 打开演讲者视图可见）..."></textarea>
        </div>
      </div>
      <div class="rh-footer">
        <span class="rh-telemetry" id="rh-telemetry">准备就绪</span>
        <span class="rh-file-hint" id="rh-file-hint" title="${escapeHtml(meta.absPath || meta.relPath || "")}">${escapeHtml(meta.relPath || meta.fileName || "")}</span>
      </div>
    `;
    document.body.appendChild(panel);

    // Drag splitter
    const splitter = document.createElement("div");
    splitter.id = "rh-editor-splitter";
    splitter.title = "拖动调整编辑区宽度（双击重置）";
    document.body.appendChild(splitter);

    // Toast
    const toast = document.createElement("div");
    toast.id = "rh-toast";
    document.body.appendChild(toast);

    // DOM refs
    const tabBtns = Array.from(panel.querySelectorAll(".rh-tab"));
    const slideSelect = panel.querySelector("#rh-slide-select");
    const addSlideBtn = panel.querySelector("#rh-add-slide-btn");
    const delSlideBtn = panel.querySelector("#rh-del-slide-btn");
    const saveBtn = panel.querySelector("#rh-save-btn");
    const downloadBtn = panel.querySelector("#rh-download-btn");
    const closeBtn = panel.querySelector("#rh-close-btn");
    const autoSaveChk = panel.querySelector("#rh-autosave-chk");
    const saveStateEl = panel.querySelector("#rh-save-state");
    const gutterEl = panel.querySelector("#rh-gutter");
    const mainEditor = panel.querySelector("#rh-main-editor");
    const notesPane = panel.querySelector("#rh-notes-pane");
    const notesHeader = panel.querySelector("#rh-notes-header");
    const notesToggleIcon = panel.querySelector("#rh-notes-toggle-icon");
    const notesEditor = panel.querySelector("#rh-notes-editor");
    const telemetryEl = panel.querySelector("#rh-telemetry");

    autoSaveChk.checked = localStorage.getItem(STORAGE_AUTOSAVE_KEY) === "1";

    let toastTimer = null;
    function showToast(msg, actionLabel, onAction) {
      clearTimeout(toastTimer);
      toast.innerHTML = "";
      const span = document.createElement("span");
      span.textContent = msg;
      toast.appendChild(span);
      if (actionLabel && onAction) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "rh-btn rh-btn-primary";
        btn.textContent = actionLabel;
        btn.addEventListener("click", () => {
          toast.classList.remove("rh-show");
          onAction();
        });
        toast.appendChild(btn);
      }
      toast.classList.add("rh-show");
      if (!actionLabel) {
        toastTimer = setTimeout(() => toast.classList.remove("rh-show"), 2600);
      }
    }

    function setSaveState(text, kind) {
      saveStateEl.textContent = text;
      saveStateEl.className = "rh-save-state" + (kind ? ` rh-${kind}` : "");
    }

    function updateGutter() {
      const count = (mainEditor.value.match(/\n/g) || []).length + 1;
      const lines = new Array(count);
      for (let i = 0; i < count; i++) lines[i] = String(i + 1);
      gutterEl.textContent = lines.join("\n");
      gutterEl.scrollTop = mainEditor.scrollTop;
    }

    function clampIndices(h, v) {
      const ch = Math.max(0, Math.min(doc.columns.length - 1, h || 0));
      const col = doc.columns[ch];
      const cv = Math.max(0, Math.min(col.slides.length - 1, v || 0));
      return { h: ch, v: cv };
    }

    function totalSlideCount() {
      return doc.columns.reduce((acc, col) => acc + col.slides.length, 0);
    }

    function flatSlideIndex(h, v) {
      let idx = 1;
      for (let i = 0; i < h; i++) idx += doc.columns[i].slides.length;
      return idx + v;
    }

    function rebuildSlideSelect() {
      const prevVal = `${curH}:${curV}`;
      slideSelect.innerHTML = "";
      for (let h = 0; h < doc.columns.length; h++) {
        const col = doc.columns[h];
        for (let v = 0; v < col.slides.length; v++) {
          const opt = document.createElement("option");
          opt.value = `${h}:${v}`;
          const title = extractSlideTitle(col.slides[v], h, v);
          const coord = col.isSection ? `${h + 1}.${v + 1}` : `${h + 1}`;
          const indent = col.isSection && v > 0 ? "  └ " : "";
          opt.textContent = `[${coord}] ${indent}${title}`;
          slideSelect.appendChild(opt);
        }
      }
      slideSelect.value = prevVal;
    }

    function loadCurrentSlideIntoEditor() {
      const clamped = clampIndices(curH, curV);
      curH = clamped.h;
      curV = clamped.v;

      if (mode === "single") {
        const rawSlide = doc.columns[curH].slides[curV] || "";
        const { body, note, multiNote } = splitSlideAndNote(rawSlide);
        curMultiNote = multiNote;
        mainEditor.value = body;
        notesEditor.value = note;
        notesPane.classList.toggle("rh-hidden", multiNote);
        updateGutter();
      } else {
        const fullText = serializeDoc(doc);
        if (mainEditor.value !== fullText) {
          mainEditor.value = fullText;
          updateGutter();
        }
        notesPane.classList.add("rh-hidden");
        scrollFullEditorToSlide(curH, curV);
      }
      slideSelect.value = `${curH}:${curV}`;
      measureTelemetry();
    }

    function scrollFullEditorToSlide(h, v) {
      if (document.activeElement === mainEditor) return;
      const ranges = computeSlideOffsets(mainEditor.value);
      const target = ranges.find((r) => r.h === h && r.v === v);
      if (!target) return;
      const lineBefore = (mainEditor.value.slice(0, target.start).match(/\n/g) || []).length;
      const lh = parseFloat(getComputedStyle(mainEditor).lineHeight) || 23;
      mainEditor.scrollTop = Math.max(0, (lineBefore - 2) * lh);
      gutterEl.scrollTop = mainEditor.scrollTop;
    }

    // -------------------------------------------------------------------------
    // 5. Real-Time Preview DOM Patching & Telemetry
    // -------------------------------------------------------------------------

    function getSlideSectionElement(h, v) {
      const slidesRoot = document.querySelector(".reveal .slides");
      if (!slidesRoot) return null;
      const topSections = Array.from(slidesRoot.children).filter((el) => el.tagName === "SECTION");
      const colEl = topSections[h];
      if (!colEl) return null;
      const innerSections = Array.from(colEl.children).filter((el) => el.tagName === "SECTION");
      if (innerSections.length > 0) return innerSections[v] || null;
      return v === 0 ? colEl : null;
    }

    function structureMatchesDom() {
      const slidesRoot = document.querySelector(".reveal .slides");
      if (!slidesRoot) return false;
      const topSections = Array.from(slidesRoot.children).filter((el) => el.tagName === "SECTION");
      if (topSections.length !== doc.columns.length) return false;
      for (let h = 0; h < doc.columns.length; h++) {
        const col = doc.columns[h];
        const inner = Array.from(topSections[h].children).filter((el) => el.tagName === "SECTION");
        if (col.isSection) {
          if (inner.length !== col.slides.length) return false;
        } else {
          if (inner.length !== 0) return false;
        }
      }
      return true;
    }

    async function patchSingleSlideDom(h, v) {
      const sec = getSlideSectionElement(h, v);
      if (!sec) {
        await rebuildAllSlidesDom();
        return;
      }
      sec.innerHTML = renderSlideHtml(doc.columns[h].slides[v] || "");
      await hydrateSlideSection(sec, (err) => {
        lastMermaidError = err;
      });
      if (window.Reveal && typeof Reveal.layout === "function") {
        Reveal.layout();
      }
      measureTelemetry();
    }

    async function rebuildAllSlidesDom() {
      const slidesRoot = document.querySelector(".reveal .slides");
      if (!slidesRoot) return;
      const frag = document.createDocumentFragment();
      for (let h = 0; h < doc.columns.length; h++) {
        const col = doc.columns[h];
        if (col.isSection) {
          const outer = document.createElement("section");
          outer.setAttribute("data-shortcode-section", "");
          for (let v = 0; v < col.slides.length; v++) {
            const inner = document.createElement("section");
            inner.innerHTML = renderSlideHtml(col.slides[v] || "");
            outer.appendChild(inner);
          }
          frag.appendChild(outer);
        } else {
          const sec = document.createElement("section");
          sec.innerHTML = renderSlideHtml(col.slides[0] || "");
          frag.appendChild(sec);
        }
      }
      slidesRoot.innerHTML = "";
      slidesRoot.appendChild(frag);

      const clamped = clampIndices(curH, curV);
      curH = clamped.h;
      curV = clamped.v;

      if (window.Reveal) {
        suppressSlideChanged = true;
        Reveal.sync();
        Reveal.slide(curH, curV);
        Reveal.layout();
        suppressSlideChanged = false;
      }

      const activeSec = getSlideSectionElement(curH, curV);
      await hydrateSlideSection(activeSec, (err) => {
        lastMermaidError = err;
      });
      if (window.Reveal && typeof Reveal.layout === "function") {
        Reveal.layout();
      }
      measureTelemetry();
    }

    function measureTelemetry() {
      if (!window.Reveal) return;
      const sec = Reveal.getCurrentSlide();
      const idx = flatSlideIndex(curH, curV);
      const total = totalSlideCount();
      const coord = doc.columns[curH] && doc.columns[curH].isSection ? `${curH + 1}.${curV + 1}` : `${curH + 1}`;
      if (!sec) {
        telemetryEl.textContent = `第 ${idx}/${total} 页 (${coord})`;
        telemetryEl.className = "rh-telemetry";
        return;
      }

      const scale = Reveal.getScale() || 1;
      const slideH = Math.round(sec.scrollHeight);
      const wraps = [];

      const els = sec.querySelectorAll("h1,h2,h3,h4,li,p,th,td");
      for (const el of els) {
        if (el.closest("aside.notes") || el.closest(".mermaid")) continue;
        if (el.tagName === "P" && el.parentElement && el.parentElement.tagName === "LI") continue;
        const rect = el.getBoundingClientRect();
        if (rect.height === 0 || rect.width === 0) continue;
        const st = getComputedStyle(el);
        const padV =
          (parseFloat(st.paddingTop) || 0) +
          (parseFloat(st.paddingBottom) || 0) +
          (parseFloat(st.borderTopWidth) || 0) +
          (parseFloat(st.borderBottomWidth) || 0);
        const lh = parseFloat(st.lineHeight) || parseFloat(st.fontSize) * 1.3;
        const lines = (rect.height / scale - padV) / lh;
        if (lines > 1.35) {
          wraps.push((el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 18));
        }
      }

      if (lastMermaidError) {
        telemetryEl.textContent = `第 ${idx}/${total} 页 · ⚠ Mermaid 语法未完成`;
        telemetryEl.className = "rh-telemetry rh-warn";
      } else if (slideH > 500) {
        telemetryEl.textContent = `第 ${idx}/${total} 页 · ⚠ 高度 ${slideH}/500px 偏高`;
        telemetryEl.className = "rh-telemetry rh-warn";
      } else if (wraps.length > 0) {
        telemetryEl.textContent = `第 ${idx}/${total} 页 · ⚠ 换行(${wraps.length}处): "${wraps[0]}"`;
        telemetryEl.className = "rh-telemetry rh-warn";
      } else {
        telemetryEl.textContent = `第 ${idx}/${total} 页 (${coord}) · 高度 ${slideH}/500px · 无换行 ✓`;
        telemetryEl.className = "rh-telemetry rh-ok";
      }
    }

    // -------------------------------------------------------------------------
    // 6. Editor Input Handlers
    // -------------------------------------------------------------------------

    function markDirty() {
      const currentFull = serializeDoc(doc);
      isDirty = normalizeLf(currentFull) !== lastSavedRaw;
      if (isDirty) {
        setSaveState("● 未保存", "dirty");
        if (autoSaveChk.checked) {
          clearTimeout(autoSaveTimer);
          autoSaveTimer = setTimeout(() => saveToDisk(true), 1200);
        }
      } else {
        setSaveState("已同步", "saved");
      }
    }

    function onEditorChange() {
      if (isComposing) return;
      updateGutter();

      clearTimeout(renderTimer);
      renderTimer = setTimeout(async () => {
        if (mode === "single") {
          const combined = joinSlideAndNote(mainEditor.value, notesEditor.value, curMultiNote);
          doc.columns[curH].slides[curV] = combined;
          rebuildSlideSelect();
          markDirty();
          if (structureMatchesDom()) {
            await patchSingleSlideDom(curH, curV);
          } else {
            await rebuildAllSlidesDom();
          }
        } else {
          const newDoc = parseDoc(mainEditor.value);
          const sameShape =
            newDoc.columns.length === doc.columns.length &&
            newDoc.columns.every(
              (c, i) => c.isSection === doc.columns[i].isSection && c.slides.length === doc.columns[i].slides.length
            );
          const changedSlides = [];
          if (sameShape) {
            for (let h = 0; h < newDoc.columns.length; h++) {
              for (let v = 0; v < newDoc.columns[h].slides.length; v++) {
                if (newDoc.columns[h].slides[v] !== doc.columns[h].slides[v]) {
                  changedSlides.push({ h, v });
                }
              }
            }
          }
          doc = newDoc;
          rebuildSlideSelect();
          markDirty();
          if (sameShape && structureMatchesDom()) {
            for (const pos of changedSlides) {
              await patchSingleSlideDom(pos.h, pos.v);
            }
          } else {
            await rebuildAllSlidesDom();
          }
        }
      }, 60);
    }

    function syncPreviewFromFullCursor() {
      if (mode !== "full" || !isOpen) return;
      clearTimeout(cursorSyncTimer);
      cursorSyncTimer = setTimeout(() => {
        const pos = mainEditor.selectionStart || 0;
        const ranges = computeSlideOffsets(mainEditor.value);
        let hit = ranges[0];
        for (const r of ranges) {
          if (pos >= r.start) hit = r;
          else break;
        }
        if (hit && (hit.h !== curH || hit.v !== curV)) {
          const clamped = clampIndices(hit.h, hit.v);
          curH = clamped.h;
          curV = clamped.v;
          slideSelect.value = `${curH}:${curV}`;
          if (window.Reveal) {
            suppressSlideChanged = true;
            Reveal.slide(curH, curV);
            suppressSlideChanged = false;
            setTimeout(measureTelemetry, 80);
          }
        }
      }, 80);
    }

    mainEditor.addEventListener("compositionstart", () => {
      isComposing = true;
    });
    mainEditor.addEventListener("compositionend", () => {
      isComposing = false;
      onEditorChange();
    });
    mainEditor.addEventListener("input", onEditorChange);
    mainEditor.addEventListener("scroll", () => {
      gutterEl.scrollTop = mainEditor.scrollTop;
    });
    mainEditor.addEventListener("click", syncPreviewFromFullCursor);
    mainEditor.addEventListener("keyup", syncPreviewFromFullCursor);

    notesEditor.addEventListener("compositionstart", () => {
      isComposing = true;
    });
    notesEditor.addEventListener("compositionend", () => {
      isComposing = false;
      onEditorChange();
    });
    notesEditor.addEventListener("input", onEditorChange);

    // Tab indentation & formatting shortcuts inside mainEditor
    mainEditor.addEventListener("keydown", (e) => {
      if (e.key === "Tab") {
        e.preventDefault();
        const start = mainEditor.selectionStart;
        const end = mainEditor.selectionEnd;
        const val = mainEditor.value;
        if (e.shiftKey) {
          const lineStart = val.lastIndexOf("\n", start - 1) + 1;
          if (val.slice(lineStart, lineStart + 2) === "  ") {
            mainEditor.value = val.slice(0, lineStart) + val.slice(lineStart + 2);
            mainEditor.selectionStart = Math.max(lineStart, start - 2);
            mainEditor.selectionEnd = Math.max(lineStart, end - 2);
            onEditorChange();
          }
        } else {
          mainEditor.value = val.slice(0, start) + "  " + val.slice(end);
          mainEditor.selectionStart = mainEditor.selectionEnd = start + 2;
          onEditorChange();
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        wrapSelection("**", "**", "重点文字");
      } else if ((e.ctrlKey || e.metaKey) && e.key === "`") {
        e.preventDefault();
        wrapSelection("`", "`", "code");
      }
    });

    function wrapSelection(prefix, suffix, placeholder) {
      const start = mainEditor.selectionStart;
      const end = mainEditor.selectionEnd;
      const val = mainEditor.value;
      const selected = val.slice(start, end) || placeholder;
      const inserted = prefix + selected + suffix;
      mainEditor.value = val.slice(0, start) + inserted + val.slice(end);
      mainEditor.focus();
      mainEditor.selectionStart = start + prefix.length;
      mainEditor.selectionEnd = start + prefix.length + selected.length;
      onEditorChange();
    }

    function insertAtCursor(snippet) {
      const start = mainEditor.selectionStart;
      const end = mainEditor.selectionEnd;
      const val = mainEditor.value;
      const needsLeadingNl = start > 0 && val[start - 1] !== "\n" ? "\n" : "";
      const inserted = needsLeadingNl + snippet;
      mainEditor.value = val.slice(0, start) + inserted + val.slice(end);
      mainEditor.focus();
      mainEditor.selectionStart = mainEditor.selectionEnd = start + inserted.length;
      onEditorChange();
    }

    panel.querySelectorAll(".rh-tool-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const kind = btn.getAttribute("data-insert");
        if (kind === "h3") insertAtCursor("### 标题文字\n");
        else if (kind === "bullet") insertAtCursor("+ **要点**：简要说明\n");
        else if (kind === "bold") wrapSelection("**", "**", "重点文字");
        else if (kind === "table") {
          insertAtCursor("| 列一 | 列二 | 列三 |\n|------|------|------|\n| 内容 | 内容 | 内容 |\n");
        } else if (kind === "code") {
          insertAtCursor("```python\n# 示例代码\n```\n");
        } else if (kind === "mermaid") {
          insertAtCursor('```mermaid\nflowchart LR\n    A["步骤一"] --> B["步骤二"]\n```\n');
        } else if (kind === "wrap") {
          const wrapped = mainEditor.classList.toggle("rh-wrap-soft");
          const wrapEl = panel.querySelector("#rh-code-wrap");
          if (wrapEl) wrapEl.classList.toggle("rh-soft-mode", wrapped);
          btn.classList.toggle("rh-tool-active", wrapped);
        }
      });
    });

    // Mode tabs
    tabBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextMode = btn.getAttribute("data-mode");
        if (nextMode === mode) return;
        // Flush pending edits from previous mode
        if (mode === "single") {
          doc.columns[curH].slides[curV] = joinSlideAndNote(mainEditor.value, notesEditor.value, curMultiNote);
        } else {
          doc = parseDoc(mainEditor.value);
        }
        mode = nextMode;
        tabBtns.forEach((b) => b.classList.toggle("rh-active", b.getAttribute("data-mode") === mode));
        loadCurrentSlideIntoEditor();
      });
    });

    // Slide jump dropdown
    slideSelect.addEventListener("change", () => {
      const [hStr, vStr] = slideSelect.value.split(":");
      const h = parseInt(hStr, 10) || 0;
      const v = parseInt(vStr, 10) || 0;
      curH = h;
      curV = v;
      if (window.Reveal) {
        suppressSlideChanged = true;
        Reveal.slide(curH, curV);
        suppressSlideChanged = false;
      }
      loadCurrentSlideIntoEditor();
    });

    // Add / delete slide
    addSlideBtn.addEventListener("click", async () => {
      const col = doc.columns[curH];
      const newSlide = "### 新幻灯片\n\n+ **要点一**：填写内容\n+ **要点二**：填写内容\n\n{{% note %}}\n这里写本页演讲者备注。\n{{% /note %}}";
      if (col.isSection) {
        col.slides.splice(curV + 1, 0, newSlide);
        curV += 1;
      } else {
        doc.columns.splice(curH + 1, 0, { isSection: false, slides: [newSlide] });
        curH += 1;
        curV = 0;
      }
      rebuildSlideSelect();
      markDirty();
      await rebuildAllSlidesDom();
      loadCurrentSlideIntoEditor();
      mainEditor.focus();
    });

    delSlideBtn.addEventListener("click", async () => {
      if (totalSlideCount() <= 1) {
        showToast("至少保留一页幻灯片");
        return;
      }
      const title = extractSlideTitle(doc.columns[curH].slides[curV] || "", curH, curV);
      if (!window.confirm(`确定删除当前页「${title}」吗？（删除后未保存前刷新页面可恢复）`)) return;
      const col = doc.columns[curH];
      if (col.isSection && col.slides.length > 1) {
        col.slides.splice(curV, 1);
        curV = Math.max(0, Math.min(curV, col.slides.length - 1));
      } else {
        doc.columns.splice(curH, 1);
        curH = Math.max(0, Math.min(curH, doc.columns.length - 1));
        curV = 0;
      }
      rebuildSlideSelect();
      markDirty();
      await rebuildAllSlidesDom();
      loadCurrentSlideIntoEditor();
    });

    // Notes collapse toggle
    notesHeader.addEventListener("click", () => {
      const collapsed = notesPane.classList.toggle("rh-collapsed");
      notesToggleIcon.textContent = collapsed ? "▸" : "▾";
    });

    autoSaveChk.addEventListener("change", () => {
      localStorage.setItem(STORAGE_AUTOSAVE_KEY, autoSaveChk.checked ? "1" : "0");
    });

    // -------------------------------------------------------------------------
    // 7. Save Pipeline (Tier 1: Local Save Server -> Tier 2: File System Access API -> Download)
    // -------------------------------------------------------------------------

    async function probeLocalHelper() {
      try {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 500);
        const res = await fetch(PING_ENDPOINT, { signal: ctrl.signal });
        clearTimeout(tid);
        localHelperAvailable = res.ok;
      } catch (_) {
        localHelperAvailable = false;
      }
      return localHelperAvailable;
    }

    async function saveViaLocalHelper(content) {
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 2000);
      try {
        const res = await fetch(SAVE_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ relPath: meta.relPath, content }),
          signal: ctrl.signal,
        });
        clearTimeout(tid);
        if (!res.ok) {
          const errBody = await res.text().catch(() => "");
          throw new Error(`HTTP ${res.status} ${errBody}`);
        }
        return true;
      } catch (err) {
        clearTimeout(tid);
        localHelperAvailable = false;
        throw err;
      }
    }

    async function saveViaFileSystemAccess(content, silentOnly) {
      if (!window.showOpenFilePicker && !window.showSaveFilePicker) return false;
      const cacheKey = meta.absPath || meta.relPath || location.pathname;
      if (!cachedFileHandle) {
        cachedFileHandle = await loadCachedHandle(cacheKey);
      }

      if (cachedFileHandle) {
        let perm = await cachedFileHandle.queryPermission({ mode: "readwrite" });
        if (perm !== "granted" && !silentOnly) {
          perm = await cachedFileHandle.requestPermission({ mode: "readwrite" });
        }
        if (perm !== "granted") {
          if (silentOnly) return false;
          cachedFileHandle = null;
        }
      }

      if (!cachedFileHandle) {
        if (silentOnly) return false;
        if (navigator.clipboard && meta.absPath) {
          navigator.clipboard.writeText(meta.absPath).catch(() => {});
        }
        showToast(`请选择本地文件：${meta.relPath || "_index.md"}（路径已复制）`);
        try {
          const [picked] = await window.showOpenFilePicker({
            multiple: false,
            types: [{ description: "Markdown", accept: { "text/markdown": [".md"] } }],
          });
          cachedFileHandle = picked;
          await storeCachedHandle(cacheKey, picked);
        } catch (err) {
          if (err && err.name === "AbortError") return "aborted";
          throw err;
        }
      }

      const writable = await cachedFileHandle.createWritable();
      await writable.write(content);
      await writable.close();
      return true;
    }

    function downloadMarkdown(content) {
      const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = meta.fileName || "_index.md";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async function saveToDisk(isAuto) {
      // Ensure latest editor buffer is synced into doc
      if (mode === "single") {
        doc.columns[curH].slides[curV] = joinSlideAndNote(mainEditor.value, notesEditor.value, curMultiNote);
      } else {
        doc = parseDoc(mainEditor.value);
      }

      const normalized = serializeDoc(doc);
      const diskPayload = restoreEol(normalized);
      setSaveState("保存中...", "dirty");

      if (localHelperAvailable === null) {
        await probeLocalHelper();
      }

      suppressNextLiveReload = true;
      setTimeout(() => {
        suppressNextLiveReload = false;
      }, 2500);

      let saved = false;
      if (localHelperAvailable) {
        try {
          saved = await saveViaLocalHelper(diskPayload);
        } catch (_) {
          saved = false;
        }
      }

      if (!saved) {
        try {
          const fsRes = await saveViaFileSystemAccess(diskPayload, isAuto);
          if (fsRes === "aborted") {
            setSaveState(isDirty ? "● 未保存" : "已同步", isDirty ? "dirty" : "saved");
            return;
          }
          saved = fsRes === true;
        } catch (err) {
          setSaveState("保存失败", "error");
          showToast(`写入失败: ${err.message || err}`);
          return;
        }
      }

      if (!saved) {
        if (!isAuto) {
          downloadMarkdown(diskPayload);
          showToast("当前环境未连接保存服务，已下载 _index.md");
          setSaveState("已下载", "saved");
        }
        return;
      }

      lastSavedRaw = normalizeLf(normalized);
      isDirty = false;
      const now = new Date();
      const ts = now.toTimeString().slice(0, 8);
      setSaveState(`✓ 已保存 ${ts}`, "saved");
      if (!isAuto) showToast(`已保存到 ${meta.relPath || "_index.md"}`);
    }

    saveBtn.addEventListener("click", () => saveToDisk(false));
    downloadBtn.addEventListener("click", () => {
      if (mode === "single") {
        doc.columns[curH].slides[curV] = joinSlideAndNote(mainEditor.value, notesEditor.value, curMultiNote);
      } else {
        doc = parseDoc(mainEditor.value);
      }
      downloadMarkdown(restoreEol(serializeDoc(doc)));
    });

    // -------------------------------------------------------------------------
    // 8. LiveReload Interception (Keep Cursor & Undo Intact While Editing)
    // -------------------------------------------------------------------------

    function hookLiveReload() {
      const lr = window.LiveReload;
      if (!lr || lr.__rhPatched) return;
      lr.__rhPatched = true;
      const origPerform = lr.performReload.bind(lr);
      lr.performReload = function (msg) {
        if (!isOpen) return origPerform(msg);
        if (suppressNextLiveReload) {
          // Own save triggered Hugo rebuild — skip disruptive page reload
          return;
        }
        // External file update on disk while Edit Mode is open
        fetch(window.location.pathname, { cache: "no-store" })
          .then((r) => r.text())
          .then((html) => {
            const m = html.match(/window\.__REVEAL_HUGO_EDITOR__\s*=\s*(\{[\s\S]*?\});/);
            if (!m) return;
            const latest = JSON.parse(m[1]);
            const latestLf = normalizeLf(latest.source || "");
            if (latestLf === lastSavedRaw) return;
            if (!isDirty) {
              lastSavedRaw = latestLf;
              doc = parseDoc(latestLf);
              rebuildSlideSelect();
              loadCurrentSlideIntoEditor();
              rebuildAllSlidesDom();
              showToast("已自动同步磁盘上的外部修改");
            } else {
              showToast("检测到磁盘文件已更新", "重新加载", () => {
                lastSavedRaw = latestLf;
                isDirty = false;
                doc = parseDoc(latestLf);
                rebuildSlideSelect();
                loadCurrentSlideIntoEditor();
                rebuildAllSlidesDom();
                setSaveState("已同步", "saved");
              });
            }
          })
          .catch(() => {});
      };
    }

    // -------------------------------------------------------------------------
    // 9. Theme Palette Alignment, Open / Close Edit Mode & Drag Splitter
    // -------------------------------------------------------------------------

    function parseRgb(str) {
      const m = String(str || "").match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/);
      return m ? [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)] : null;
    }

    function syncThemePalette() {
      const revealEl = document.querySelector(".reveal");
      const controlsEl = document.querySelector(".reveal .controls") || document.querySelector(".reveal .progress");
      let isDark = !!(revealEl && revealEl.classList.contains("has-dark-background"));
      if (!isDark) {
        const bgRgb = parseRgb(getComputedStyle(document.body).backgroundColor);
        if (bgRgb) {
          const lum = (0.299 * bgRgb[0] + 0.587 * bgRgb[1] + 0.114 * bgRgb[2]) / 255;
          isDark = lum < 0.35;
        }
      }
      [panel, toggleBtn, splitter, toast].forEach((el) => el.classList.toggle("rh-theme-dark", isDark));

      if (controlsEl) {
        const accentColor = getComputedStyle(controlsEl).color;
        const rgb = parseRgb(accentColor);
        // Ignore pure black/white fallback colors; inherit vivid theme accent (e.g. #FF4081)
        if (rgb) {
          const spread = Math.max(rgb[0], rgb[1], rgb[2]) - Math.min(rgb[0], rgb[1], rgb[2]);
          if (spread > 24) {
            document.documentElement.style.setProperty("--rh-accent", accentColor);
            document.documentElement.style.setProperty(
              "--rh-accent-soft",
              `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${isDark ? 0.18 : 0.1})`
            );
          }
        }
      }
    }

    function setOpen(nextOpen) {
      isOpen = !!nextOpen;
      syncThemePalette();
      document.body.classList.toggle("rh-edit-open", isOpen);
      hookLiveReload();

      if (isOpen) {
        if (window.Reveal) {
          const idx = Reveal.getIndices();
          const clamped = clampIndices(idx.h, idx.v);
          curH = clamped.h;
          curV = clamped.v;
        }
        rebuildSlideSelect();
        loadCurrentSlideIntoEditor();
        probeLocalHelper();
        requestAnimationFrame(() => mainEditor.focus({ preventScroll: true }));
      }

      if (window.Reveal && typeof Reveal.layout === "function") {
        requestAnimationFrame(() => {
          Reveal.layout();
          setTimeout(() => {
            Reveal.layout();
            if (isOpen) measureTelemetry();
          }, 120);
        });
      }
    }

    toggleBtn.addEventListener("click", () => setOpen(true));
    closeBtn.addEventListener("click", () => setOpen(false));

    // Splitter drag
    let dragging = false;
    splitter.addEventListener("pointerdown", (e) => {
      dragging = true;
      splitter.classList.add("rh-dragging");
      document.body.classList.add("rh-resizing");
      splitter.setPointerCapture(e.pointerId);
    });

    splitter.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const minW = 320;
      const maxW = Math.round(window.innerWidth * 0.68);
      const nextPx = Math.max(minW, Math.min(maxW, e.clientX));
      const nextVal = `${nextPx}px`;
      document.documentElement.style.setProperty("--rh-editor-w", nextVal);
      if (window.Reveal && typeof Reveal.layout === "function") {
        requestAnimationFrame(() => Reveal.layout());
      }
    });

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      splitter.classList.remove("rh-dragging");
      document.body.classList.remove("rh-resizing");
      const curW = getComputedStyle(document.documentElement).getPropertyValue("--rh-editor-w").trim();
      if (curW) localStorage.setItem(STORAGE_WIDTH_KEY, curW);
      if (window.Reveal && typeof Reveal.layout === "function") {
        Reveal.layout();
        measureTelemetry();
      }
    };
    splitter.addEventListener("pointerup", endDrag);
    splitter.addEventListener("pointercancel", endDrag);
    splitter.addEventListener("dblclick", () => {
      document.documentElement.style.setProperty("--rh-editor-w", "44vw");
      localStorage.setItem(STORAGE_WIDTH_KEY, "44vw");
      if (window.Reveal) Reveal.layout();
    });

    // Global keyboard shortcuts (Ctrl/Cmd+E or Alt+E toggle, Ctrl/Cmd+S save)
    window.addEventListener(
      "keydown",
      (e) => {
        const key = e.key ? e.key.toLowerCase() : "";
        const isToggle =
          ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && key === "e") ||
          (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && key === "e");
        if (isToggle) {
          e.preventDefault();
          e.stopPropagation();
          setOpen(!isOpen);
          return;
        }
        if (isOpen && (e.ctrlKey || e.metaKey) && !e.altKey && key === "s") {
          e.preventDefault();
          e.stopPropagation();
          saveToDisk(false);
        }
      },
      true
    );

    // Block Escape / Reveal keys while typing inside #rh-editor-panel
    panel.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
      }
    });

    // Hook into Reveal.js lifecycle
    function bindReveal() {
      if (!window.Reveal) return;
      Reveal.configure({
        keyboardCondition: (ev) => !(ev && ev.target && ev.target.closest && ev.target.closest("#rh-editor-panel")),
      });
      Reveal.on("slidechanged", (ev) => {
        syncThemePalette();
        if (suppressSlideChanged || !isOpen) return;
        const clamped = clampIndices(ev.indexh, ev.indexv);
        curH = clamped.h;
        curV = clamped.v;
        loadCurrentSlideIntoEditor();
      });
      syncThemePalette();
      hookLiveReload();

      if (new URLSearchParams(window.location.search).get("edit") === "1") {
        setOpen(true);
      }
    }

    if (window.Reveal && Reveal.isReady && Reveal.isReady()) {
      bindReveal();
    } else if (window.Reveal && typeof Reveal.on === "function") {
      Reveal.on("ready", bindReveal);
    } else {
      window.addEventListener("load", bindReveal);
    }

    // Hook LiveReload if it loads asynchronously after editor.js
    document.addEventListener("LiveReloadConnect", hookLiveReload);

    // Expose tiny test/debug handle
    window.__rhEditor = {
      open: () => setOpen(true),
      close: () => setOpen(false),
      isOpen: () => isOpen,
      getDoc: () => doc,
      serialize: () => serializeDoc(doc),
      save: () => saveToDisk(false),
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initEditor);
  } else {
    initEditor();
  }
})();
