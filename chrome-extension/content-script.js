/**
 * Companion-Link Content Script
 *
 * 支持平台：
 * 1. 小红书 (Xiaohongshu)
 * 2. 哔哩哔哩 (Bilibili)
 */

(() => {
  "use strict";
  console.log("🚀 Companion-Link Script Injecting...");

  const LOG_PREFIX = "[CL]";
  const PLATFORM = window.location.hostname.includes("bilibili.com") ? "BILIBILI" : "XHS";

  const DEFAULT_CONFIG = {
    enabled: true,
    debounceMs: 1500,
    readThresholdSec: 5,
    backendUrl: "http://localhost:8765",
  };

  const audit = globalThis.__companionLinkAudit = {
    run_id: Date.now(),
    platform: PLATFORM,
    content_script_loaded: { status: "success", error: null },
    config_loaded: { status: "pending", error: null },
    observer_started: { status: "pending", error: null },
    enabled: true,
    current_note_id: null,
    like_detected: { status: "pending", note_id: null, source: null },
    last_signal: { action: null, status: null, error: null },
    last_error: null,
  };

  // ============================================================
  // Platform Adapter Interface
  // ============================================================
  
  class PlatformAdapter {
    constructor() {}
    parseCurrentId() { return null; }
    extractData(id) { return null; }
    isLikeActivated(element) { return false; }
    getClickSelectors() { return { like: [], collect: [], share: [], commentSubmit: [] }; }
  }

  // ============================================================
  // Xiaohongshu Adapter
  // ============================================================

  class XiaohongshuAdapter extends PlatformAdapter {
    constructor() {
      super();
      this.NOTE_URL_PATTERNS = [
        /xiaohongshu\.com\/explore\/([a-f0-9]+)/,
        /xiaohongshu\.com\/discovery\/item\/([a-f0-9]+)/,
      ];
      this.LIKE_SELECTORS = {
        wrappers: [
          ".like-wrapper",
          '[data-type="like"]',
          ".like-container",
          ".engage-bar .like",
          ".like-icon",
          ".like-lottie",
          "svg.reds-icon.like-icon",
          "span.like-lottie",
        ],
        activeClasses: ["active", "liked", "is-liked", "like-active", "is-active"],
      };
    }

    parseCurrentId() {
      const url = window.location.href;
      for (const pattern of this.NOTE_URL_PATTERNS) {
        const match = url.match(pattern);
        if (match) return match[1];
      }
      return null;
    }

    extractData(noteId) {
      // 优先尝试 __INITIAL_STATE__
      try {
        const scripts = document.querySelectorAll("script");
        for (const script of scripts) {
          if (script.textContent.includes("__INITIAL_STATE__")) {
            const match = script.textContent.match(/window\.__INITIAL_STATE__\s*=\s*({.+?})\s*;?\s*$/ms);
            if (match) {
              const data = JSON.parse(match[1].replace(/undefined/g, "null"));
              const noteEntry = data?.note?.noteDetailMap?.[noteId];
              if (noteEntry?.note) {
                const n = noteEntry.note;
                return {
                  note_id: noteId,
                  title: n.title || "",
                  content: n.desc || "",
                  platform: "xiaohongshu",
                  author: {
                    nickname: n.user?.nickname || "",
                    user_id: n.user?.userId || "",
                    avatar: n.user?.imageb || ""
                  },
                  interaction: {
                    like_count: n.interactInfo?.likedCount || 0,
                    collect_count: n.interactInfo?.collectedCount || 0,
                    comment_count: n.interactInfo?.commentCount || 0,
                  },
                  tags: (n.tagList || []).map(t => t.name),
                  top_comments: [], 
                  images: (n.imageList || []).map(i => i.urlDefault)
                };
              }
            }
          }
        }
      } catch (e) { console.warn("XHS InitialState parse error", e); }

      // 降级 DOM 提取
      // Fix: Generic .title selector matches recommendations. Prioritize document.title.
      let domTitle = document.title.replace(" - 小红书", "").trim();
      
      // Only generic title? Try DOM.
      if (!domTitle || domTitle === "小红书") {
          const container = document.querySelector('.note-detail-mask, .note-container, .note-content');
          if (container) {
              // Try to find title that is NOT in a recommendation list
              // Usually the main title is h1 or specific class
              const titleEl = container.querySelector("#detail-title, .title, h1");
              if (titleEl) domTitle = titleEl.textContent.trim();
          }
      }

      // Extract tags from DOM or fallback
      let tags = Array.from(document.querySelectorAll("#noteContainer .tag-item, .tag-item")).map(el => el.textContent.replace(/^#/, "").trim());
      
      // Supplement with regex from Title/Content if tags are empty
      if (tags.length === 0) {
           const textToScan = (domTitle + " " + (document.querySelector(".desc")?.textContent || "")).replace(/\n/g, " ");
           const hashMatches = textToScan.match(/#[\u4e00-\u9fa5a-zA-Z0-9_]+/g);
           if (hashMatches) {
               tags = hashMatches.map(t => t.substring(1));
           }
      }

      return {
        note_id: noteId,
        title: domTitle || "小红书笔记",
        platform: "xiaohongshu",
        content: document.querySelector(".desc")?.textContent || "",
        author: { nickname: document.querySelector(".name")?.textContent || "", user_id: "", avatar: "" },
        interaction: {},
        tags: [...new Set(tags)], // Deduplicate
        top_comments: [],
        images: []
      };
    }

    isLikeActivated(element) {
      if (!element) return false;

      const wrapper = this.LIKE_SELECTORS.wrappers.reduce(
        (found, sel) => found || element.closest(sel),
        null
      );
      if (!wrapper) return false;

      // The animation span and the icon can be siblings in the same clickable container.
      const scopes = [wrapper];
      if (wrapper.matches?.(".like-icon, .like-lottie") && wrapper.parentElement) {
        scopes.push(wrapper.parentElement);
      }

      for (const scope of scopes) {
        // XHS latest UI stores the state on <use xlink:href="#liked">.
        const use = scope.matches?.("use")
          ? scope
          : scope.querySelector?.("use");
        const symbolHref = use?.getAttribute("xlink:href") || use?.getAttribute("href") || "";
        if (symbolHref === "#liked" || symbolHref.endsWith("#liked")) return true;

        if (this.LIKE_SELECTORS.activeClasses.some(c => scope.classList?.contains(c))) return true;

        if (scope.querySelector?.(".liked, .active, [class*='active']")) return true;

        const svg = scope.matches?.("svg") ? scope : scope.querySelector?.("svg");
        if (svg) {
          const color = (svg.getAttribute("fill") || svg.style.color || "").toLowerCase();
          if (color.includes("red") || color.match(/#f[0-9a-f]{2}/)) return true;
        }
      }
      return false;
    }

    getClickSelectors() {
      return {
        like: this.LIKE_SELECTORS.wrappers,
        collect: ['.collect-wrapper', '[data-type="collect"]'],
        share: ['.share-wrapper', '.share-icon-container', '[data-type="share"]'],
        commentSubmit: [
          'button.btn.submit',
          'button.submit',
          '.engage-bar.active button.submit',
          '.submit-btn',
        ]
      };
    }
  }

  // ============================================================
  // Bilibili Adapter
  // ============================================================

  class BilibiliAdapter extends PlatformAdapter {
    constructor() {
      super();
      this.BV_PATTERN = /\/((BV|bv)[0-9a-zA-Z]+)/i;
    }

    parseCurrentId() {
      const match = window.location.href.match(this.BV_PATTERN);
      return match ? match[1] : null;
    }

    extractData(bvId) {
      // 优先尝试 __INITIAL_STATE__
      try {
        const scripts = document.querySelectorAll("script");
        for (const script of scripts) {
          if (script.textContent.includes("__INITIAL_STATE__") && script.textContent.includes("videoData")) {
            const match = script.textContent.match(/window\.__INITIAL_STATE__\s*=\s*({.+?});/ms);
            if (match) {
              const data = JSON.parse(match[1]);
              const v = data?.videoData;
              const u = data?.upData;
              if (v) {
                log.info("从 __INITIAL_STATE__ 提取成功", v.title);
                return {
                  note_id: bvId,
                  title: v.title || "",
                  content: v.desc || "",
                  platform: "bilibili",
                  author: {
                    nickname: u?.name || v?.owner?.name || "",
                    user_id: u?.mid || v?.owner?.mid || "",
                    avatar: u?.face || v?.owner?.face || ""
                  },
                  interaction: {
                    like_count: v?.stat?.like || 0,
                    collect_count: v?.stat?.favorite || 0,
                    coin_count: v?.stat?.coin || 0,
                    comment_count: v?.stat?.reply || 0,
                    online_count: 0 // Script usually doesn't have real-time online count
                  },
                  tags: (data?.tags || []).map(t => t.tag_name),
                  top_comments: [],
                  images: [v?.pic || ""]
                };
              }
            }
          }
        }
      } catch (e) { log.warn("Bilibili InitialState parse error", e); }

      const meta = (name) => document.querySelector(`meta[name="${name}"], meta[property="${name}"]`)?.content || "";
      
      // 尝试获取标题 (Meta -> DOM fallback)
      let title = meta("title").replace("_哔哩哔哩_bilibili", "").trim();
      if (!title) {
          const h1 = document.querySelector('.video-title, h1.title, .video-info-title-inner');
          if (h1) title = h1.textContent.trim();
          else title = document.title.replace("_哔哩哔哩_bilibili", "").trim();
      }

      const desc = meta("description");
      const cover = meta("og:image");
      
      // 尝试获取作者 (Meta -> DOM fallback)
      let author = meta("author");
      if (!author) {
          const upName = document.querySelector('.up-name, .user-name, .bili-avatar-text');
          if (upName) author = upName.textContent.trim();
      }
      
      const keywords = meta("keywords")?.split(",") || [];

      // 尝试获取硬币数
      const coinEl = document.querySelector('.coin-info, .video-coin');
      const coinCount = coinEl ? parseInt(coinEl.textContent.trim()) || 0 : 0;

      // 尝试获取在线人数 (view-stat)
      // 通常在视频标题下方: "X人正在看"
      let onlineCount = 0;
      try {
          // B站新版 .view-stat 或 .online-count
          const viewStat = document.querySelector('.view-stat, .total-view');
          if (viewStat) {
              const text = viewStat.textContent;
              const match = text.match(/([0-9]+)人正在看/);
              if (match) onlineCount = parseInt(match[1]);
          }
      } catch(e) {}

      // 尝试获取热门评论 (Top 3)
      // 仅在 interact 或 进度 > 50% 时抓取 (性能保护)
      let hotComments = [];
      const isHighValueMoment = this.isLikeActivated(document.body) || 
                                this.isCoinActivated(document.body) ||
                                (video && video.duration && (video.currentTime / video.duration > 0.5));

      if (isHighValueMoment) {
          try {
             const comments = document.querySelectorAll('.reply-item .reply-content');
             // 取前 3 条 (通常是热评)
             for (let i = 0; i < Math.min(3, comments.length); i++) {
                 hotComments.push(comments[i].textContent.trim());
             }
          } catch(e) {}
      }

      // 播放进度
      let progress = "";
      const video = document.querySelector('video');
      if (video && video.duration) {
          const fmt = t => {
              const m = Math.floor(t / 60);
              const s = Math.floor(t % 60);
              return `${m}:${s.toString().padStart(2, '0')}`;
          };
          progress = `${fmt(video.currentTime)} / ${fmt(video.duration)}`;
      }

      return {
        note_id: bvId,
        title: title,
        content: desc,
        platform: "bilibili",
        play_progress: progress,
        author: {
            nickname: author,
            user_id: "",
            avatar: ""
        },
        interaction: {
            like_count: 0, 
            collect_count: 0,
            comment_count: 0,
            coin_count: coinCount,
            online_count: onlineCount
        },
        hot_comments: hotComments,
        tags: keywords.slice(0, 5),
        top_comments: [],
        images: [cover]
      };
    }

    isLikeActivated(element) {
      // Bilibili 点赞按钮
      // 核心特征: .video-like (外层), .on (激活状态)
      // 兼容: 全屏/宽屏模式下的工具栏 .video-toolbar-left-item
      const container = element.closest('.like, .video-like, .video-toolbar-left-item'); 
      return container && (container.classList.contains('on') || container.classList.contains('active'));
    }
    
    isCoinActivated(element) {
       const container = element.closest('.coin, .video-coin');
       return container && container.classList.contains('on');
    }

    getClickSelectors() {
      return {
        like: ['.video-like', '.like', '.video-toolbar-left-item.like', '.video-toolbar .like'],
        collect: ['.video-fav', '.fav', '.video-toolbar-left-item.fav'],
        share: ['.video-share', '.share', '.video-toolbar-left-item.share'],
        coin: ['.video-coin', '.coin', '.video-toolbar-left-item.coin'],
        commentSubmit: ['.reply-box-send', '.comment-submit']
      };
    }
  }

  // ============================================================
  // Main Logic
  // ============================================================

  const adapter = PLATFORM === "BILIBILI" ? new BilibiliAdapter() : new XiaohongshuAdapter();
  // 全局状态
  const _sentSignals = new Map();
  const _likedNotes = new Set();
  let _currentNoteId = null;
  let _observerStarted = false;
  let config = { ...DEFAULT_CONFIG };

  const log = {
    info: (...args) => console.log(`%c${LOG_PREFIX}[${PLATFORM}]`, "color:#00d2ff", ...args),
    warn: (...args) => console.warn(`%c${LOG_PREFIX}[${PLATFORM}]`, "color:#ffaa00", ...args),
    debug: (...args) => console.debug(`%c${LOG_PREFIX}[${PLATFORM}]`, "color:#888", ...args),
  };

  function applyStoredConfig(stored = {}) {
    config = {
      enabled: stored.cl_enabled !== false,
      debounceMs: Number(stored.cl_debounceMs) || DEFAULT_CONFIG.debounceMs,
      readThresholdSec: Number(stored.cl_readThresholdSec) || DEFAULT_CONFIG.readThresholdSec,
      backendUrl: stored.cl_backendUrl || DEFAULT_CONFIG.backendUrl,
    };
    audit.enabled = config.enabled;
  }

  function loadConfig() {
    return new Promise((resolve) => {
      chrome.storage.local.get(
        ["cl_enabled", "cl_backendUrl", "cl_debounceMs", "cl_readThresholdSec"],
        (stored) => {
          if (chrome.runtime.lastError) {
            const error = chrome.runtime.lastError.message;
            audit.config_loaded = { status: "fail", error };
            audit.last_error = error;
            log.warn("配置读取失败，使用默认值", error);
          } else {
            applyStoredConfig(stored);
            audit.config_loaded = { status: "success", error: null };
          }
          resolve();
        }
      );
    });
  }

  function sendSignal(action, extra = {}) {
    if (!config.enabled) {
      audit.last_signal = { action, status: "skipped_disabled", error: null };
      return;
    }

    const noteId = adapter.parseCurrentId();
    audit.current_note_id = noteId;
    if (!noteId) {
      audit.last_signal = { action, status: "skipped_no_note_id", error: null };
      return;
    }

    const key = `${action}:${noteId}`;
    const now = Date.now();
    
    // 防抖
    const debounceTime = action === 'coin' ? 3000 : config.debounceMs;
    if (_sentSignals.has(key) && (now - _sentSignals.get(key) < debounceTime)) return;
    _sentSignals.set(key, now);

    const data = adapter.extractData(noteId);
    if (!data.title) {
        // 数据提取失败，可能页面未加载完，延迟重试
        log.warn("数据提取为空，跳过");
        audit.last_signal = { action, status: "skipped_no_title", error: null };
        return;
    }
    
    log.info(`📡 发送信号: ${action}`, data);

    audit.last_signal = { action, status: "sending", error: null };
    chrome.runtime.sendMessage({
      type: "COMPANION_LINK_SIGNAL",
      payload: {
        action,
        note_id: noteId,
        note_url: window.location.href,
        timestamp: new Date().toISOString(),
        note_data: data,
        ...extra
      }
    }, (response) => {
      const runtimeError = chrome.runtime.lastError?.message;
      const error = runtimeError || response?.error || null;
      const status = !error && response?.success ? "success" : "fail";
      audit.last_signal = { action, status, error };
      audit.last_error = error;
    });
  }

  function initObserver() {
    if (_observerStarted || !config.enabled) return;
    if (!document.body) {
      throw new Error("document.body is not ready");
    }

    _observerStarted = true;
    log.info("已启动");
    
    // 1. MutationObserver 监听点赞状态变化 (通用逻辑)
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'attributes') {
           const target = m.target;
           // Like
           if (adapter.isLikeActivated(target)) {
             const id = adapter.parseCurrentId();
             if (id && !_likedNotes.has(id)) {
               _likedNotes.add(id);
               audit.like_detected = {
                 status: "success",
                 note_id: id,
                 source: m.attributeName,
               };
               log.info("like detected", { note_id: id, source: m.attributeName });
               sendSignal("like");
             }
           }
        }
      }
    });

    observer.observe(document.body, {
      attributes: true,
      subtree: true,
      attributeFilter: ["class", "xlink:href", "href"],
    });

    // 2. 点击代理
    document.addEventListener("click", (e) => {
        const sel = adapter.getClickSelectors();
        const target = e.target;
        const matches = (selectors) =>
          Array.isArray(selectors) && selectors.some((selector) => target?.closest?.(selector));

        // B站投币特殊处理
        if (PLATFORM === "BILIBILI" && matches(sel.coin)) {
            setTimeout(() => {
                // 检查是否投币成功 (active state)
                const coinBtn = sel.coin.map(s => document.querySelector(s)).find(Boolean);
                if (coinBtn && adapter.isCoinActivated(coinBtn)) {
                     sendSignal("coin"); 
                }
            }, 800); 
        }

        // Like
        if (matches(sel.like)) {
            setTimeout(() => {
                const el = sel.like.map(s => target?.closest?.(s)).find(Boolean)
                  || sel.like.map(s => document.querySelector(s)).find(Boolean);
                if (el && adapter.isLikeActivated(el)) sendSignal("like");
            }, 500);
        }

        // Collect is delegated from document so dynamically rendered controls and
        // stopPropagation on descendants do not suppress the signal.
        if (matches(sel.collect)) {
            sendSignal("collect");
        }

        // Opening the share panel is the intentional, loose share signal.
        if (matches(sel.share)) {
            sendSignal("share");
        }

        // Comment is emitted only after the real submit button is clicked, not when
        // the chat icon merely opens the editor.
        if (matches(sel.commentSubmit)) {
            const submitScope = target?.closest?.(".engage-bar.active, .bottom, .comment-input");
            const input = submitScope?.querySelector?.("textarea, [contenteditable='true']")
              || document.querySelector(
                'textarea.reply-box-textarea, .comment-input textarea, .engage-bar.active textarea, .bottom textarea, [contenteditable="true"]'
              );
            const text = input?.value || input?.textContent || "";
            if (text.trim()) sendSignal("comment", { comment_text: text.trim() });
        }

    }, true);
    
    // 3. 初始 Read
    const id = adapter.parseCurrentId();
    audit.current_note_id = id;
    if (id) {
        _currentNoteId = id;
        setTimeout(() => sendSignal("read"), config.readThresholdSec * 1000);
    }
    
    // 4. URL 变化监听
    let lastUrl = window.location.href;
    setInterval(() => {
        if (window.location.href !== lastUrl) {
            lastUrl = window.location.href;
            const newId = adapter.parseCurrentId();
            if (newId && newId !== _currentNoteId) {
                _currentNoteId = newId;
                audit.current_note_id = newId;
                setTimeout(() => sendSignal("read"), config.readThresholdSec * 1000);
            }
        }
    }, 1000); // 轮询比 pushState 钩子更稳（B站有时候不触发standard events）

    audit.observer_started = { status: "success", error: null };
  }

  function startWhenReady() {
    if (_observerStarted || !config.enabled) return;

    if (!document.body) {
      document.addEventListener("DOMContentLoaded", startWhenReady, { once: true });
      return;
    }

    try {
      initObserver();
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      audit.observer_started = { status: "fail", error };
      audit.last_error = error;
      console.error(LOG_PREFIX, "Fatal Error in initObserver:", e);
    }
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;

    const stored = {};
    for (const [key, change] of Object.entries(changes)) {
      stored[key] = change.newValue;
    }

    const wasEnabled = config.enabled;
    applyStoredConfig({
      cl_enabled: Object.hasOwn(stored, "cl_enabled") ? stored.cl_enabled : config.enabled,
      cl_backendUrl: Object.hasOwn(stored, "cl_backendUrl") ? stored.cl_backendUrl : config.backendUrl,
      cl_debounceMs: Object.hasOwn(stored, "cl_debounceMs") ? stored.cl_debounceMs : config.debounceMs,
      cl_readThresholdSec: Object.hasOwn(stored, "cl_readThresholdSec")
        ? stored.cl_readThresholdSec
        : config.readThresholdSec,
    });

    if (!wasEnabled && config.enabled) startWhenReady();
  });

  loadConfig().then(() => {
    if (config.enabled) {
      startWhenReady();
    } else {
      audit.observer_started = { status: "skipped_disabled", error: null };
      log.info("监听已禁用");
    }
  });

})();
