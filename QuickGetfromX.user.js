// ==UserScript==
// @name         X · 视频一键下载（简易）
// @namespace    local/x-video-dl
// @version      1.13.0
// @description  在 X (Twitter) 网页视频左上角注入下载按钮，自动抓取最高码率 mp4
// @match        https://x.com/*
// @match        https://twitter.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @grant        unsafeWindow
// @connect      video.twimg.com
// @connect      *.twimg.com
// @connect      cdn.syndication.twimg.com
// @run-at       document-start
// @noframes
// ==/UserScript==

/*
 * 思路
 * ----
 * X 播放器用 MSE，<video src> 是 blob:，右键存不下来。
 * 真实地址在 video_info.variants 里（mp4 各码率 + m3u8）。取地址有三条路：
 *
 *   1) hook fetch/XHR，递归扫响应 JSON —— 时间线滚动时最有效
 *   2) 首屏 HTML / 内嵌 script 里扫 video.twimg.com 链接 —— 详情页直开时最有效
 *   3) syndication 接口兜底 —— 前两条都没拿到时
 *
 * 下载走 GM_xmlhttpRequest（blob）绕开 CORS。
 * 调试：控制台执行 localStorage.xvdDebug = '1' 再刷新，会打印 [XVD] 日志。
 */

(function () {
  'use strict';

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const IS_TOUCH = (() => {
    try { return matchMedia('(pointer: coarse)').matches; } catch (_) { return false; }
  })();
  const VER = (() => {
    try { return (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '?'; }
    catch (_) { return '?'; }
  })();
  let DEBUG = false;
  try { DEBUG = localStorage.getItem('xvdDebug') === '1'; } catch (_) {}
  const log = (...a) => { if (DEBUG) console.log('[XVD]', ...a); };

  const byTweet = new Map(); // tweetId -> [ variants[], ... ]  一条推文可有多段视频
  const stats = { payloads: 0, hits: 0, paths: {} };
  const trace = [];                    // 最近 60 条断点日志，随报告一起导出
  const bySource = new Map();          // tweetId -> Set(来源)

  function bumpPath(k) { stats.paths[k] = (stats.paths[k] || 0) + 1; }

  function tr(msg) {
    const t = new Date().toISOString().slice(11, 23);
    trace.push(t + '  ' + msg);
    if (trace.length > 60) trace.shift();
    if (DEBUG) console.log('[XVD]', msg);
  }
  const sigOf = (vs) => vs.map((v) => v.url).sort().join('|');

  /* ================= 取地址：路径 1，hook API ================= */

  function looksLikeTweet(n) {
    if (!n || typeof n !== 'object') return false;
    if (n.__typename === 'Tweet') return true;
    return typeof n.rest_id === 'string' && n.legacy && typeof n.legacy === 'object' &&
      (n.legacy.extended_entities !== undefined || n.legacy.full_text !== undefined);
  }

  function walk(node, ctx, budget, source) {
    if (!node || typeof node !== 'object') return;
    if (budget.left-- <= 0) return;

    let cur = ctx;
    if (looksLikeTweet(node)) cur = String(node.rest_id);

    const vi = node.video_info;
    if (vi && Array.isArray(vi.variants) && vi.variants.length) {
      stats.hits++;
      if (cur) registerGroup(cur, vi.variants, source || 'hook');
      else bumpPath('hook-no-id');
    }

    for (const k in node) {
      const v = node[k];
      if (v && typeof v === 'object') walk(v, cur, budget, source);
    }
  }

  function scanPayload(text, source) {
    if (!text || text.length < 200) return;
    if (text.indexOf('video_info') === -1) return; // 绝大多数响应没有视频，直接跳过
    let data;
    try { data = JSON.parse(text); } catch (_) { return; }
    stats.payloads++;
    walk(data, null, { left: 200000 }, source || 'hook');
  }

  try {
    const rawFetch = W.fetch;
    if (typeof rawFetch === 'function') {
      W.fetch = function (...args) {
        const p = rawFetch.apply(this, args);
        try {
          p.then((res) => {
            const ct = (res.headers && res.headers.get('content-type')) || '';
            if (ct.indexOf('json') === -1) return;
            const copy = res.clone();
            copy.text().then(scanPayload).catch(() => {});
          }).catch(() => {});
        } catch (_) {}
        return p;
      };
    }
  } catch (e) { log('fetch hook failed', e); }

  try {
    const XO = W.XMLHttpRequest;
    if (XO && XO.prototype) {
      const rawOpen = XO.prototype.open;
      const rawSend = XO.prototype.send;
      XO.prototype.open = function (m, u, ...rest) {
        this.__xvdUrl = u;
        return rawOpen.call(this, m, u, ...rest);
      };
      XO.prototype.send = function (...args) {
        this.addEventListener('load', () => {
          try {
            if (this.responseType && this.responseType !== 'text' && this.responseType !== 'json') return;
            const u = String(this.__xvdUrl || '');
            if (u.indexOf('graphql') === -1 && u.indexOf('/i/api/') === -1) return;
            scanPayload(this.responseType === 'json' ? JSON.stringify(this.response) : this.responseText);
          } catch (_) {}
        });
        return rawSend.apply(this, args);
      };
    }
  } catch (e) { log('xhr hook failed', e); }

  /* ================= 取地址：路径 2/3，HTML 与 syndication 兜底 ================= */

  function fromRawText(text) {
    if (!text) return [];
    const s = text.replace(/\\\//g, '/'); // JSON 里斜杠常被转义
    if (s.indexOf('video.twimg.com') === -1) return [];
    const urls = new Set();
    const re = /https:\/\/video\.twimg\.com\/[^\s"'\\<>()]+/g;
    let m;
    while ((m = re.exec(s))) {
      const u = m[0].replace(/&amp;/g, '&');
      if (/\.mp4(\?|$)/.test(u) || /\.m3u8(\?|$)/.test(u)) urls.add(u);
    }
    return [...urls];
  }

  function scoreOf(url) {
    const m = url.match(/(\d{2,4})x(\d{2,4})/);
    return m ? Number(m[1]) * Number(m[2]) : 0;
  }

  function variantsFromUrls(urls) {
    return urls.map((u) => ({
      url: u,
      content_type: /\.m3u8/.test(u) ? 'application/x-mpegURL' : 'video/mp4',
    }));
  }

  // 首屏内嵌的 script 里可能就带着整条推文的 JSON
  function registerGroup(tweetId, variants, source) {
    if (!tweetId || !variants || !variants.length) return false;
    const sig = sigOf(variants);
    const list = byTweet.get(tweetId) || [];
    const fresh = !list.some((g) => sigOf(g) === sig);
    if (fresh) list.push(variants);
    byTweet.set(tweetId, list);
    stats.hits++;
    if (source) {
      const set = bySource.get(tweetId) || new Set();
      set.add(source);
      bySource.set(tweetId, set);
      if (fresh) bumpPath(source);
      tr('capture ' + source + ' -> ' + variants.length + ' variants (media ' +
        [...mediaIdsOf(variants.map((v) => v.url))].join(',') + ')');
    }
    return true;
  }

  function mediaIdsOf(urls) {
    const set = new Set();
    for (const u of urls) {
      const m = String(u).match(/video\.twimg\.com\/(?:amplify_video|ext_tw_video)\/(\d+)\//);
      if (m) set.add(m[1]);
    }
    return set;
  }

  function pageTweetId() {
    const m = (location.pathname || '').match(/\/status\/(\d+)/);
    return m ? m[1] : null;
  }

  /**
   * 直接对文本做正则扫描。
   * 首屏数据经常被塞进 JSON 字符串里（`\"legacy\":...`），JSON.parse 之后
   * walk() 走不进字符串节点，拿不到 video_info —— 这里绕开结构，直接捞链接。
   * 只在"整页只有一个视频"时归档，避免把评论区/引用的视频误认成主推文。
   */
  function scanTextForPageVideo(text, quiet, source) {
    const id = pageTweetId();
    if (!id || !text || text.indexOf('video.twimg.com') === -1) return 0;
    const urls = fromRawText(text);
    if (!urls.length) return 0;
    const ids = mediaIdsOf(urls);
    if (ids.size !== 1) {
      if (!quiet) log('scanText: ambiguous media ids', ids.size);
      return 0;
    }
    registerGroup(id, variantsFromUrls(urls), source || 'page-text');
    return urls.length;
  }

  const scannedLen = new WeakMap();   // 同一段脚本内容没变就不重复扫

  function scanInlineScripts() {
    const scripts = document.querySelectorAll('script:not([src])');
    let found = 0;
    for (const sc of scripts) {
      const t = sc.textContent;
      if (!t || t.length < 500) continue;
      if (scannedLen.get(sc) === t.length) continue;
      scannedLen.set(sc, t.length);
      if (t.indexOf('video_info') !== -1) {
        const a = t.indexOf('{');
        const b = t.lastIndexOf('}');
        if (a >= 0 && b > a) scanPayload(t.slice(a, b + 1), 'script-json');
      }
      if (t.indexOf('video.twimg.com') !== -1) found += scanTextForPageVideo(t, true, 'script-regex');
    }
    if (found) log('inline scripts gave', found, 'urls');
  }

  async function viaHtml(tweetId) {
    const urls = [
      location.origin + '/i/status/' + tweetId,
      'https://x.com/i/status/' + tweetId,
    ];
    for (const u of urls) {
      try {
        const res = await fetch(u, { credentials: 'include', headers: { Accept: 'text/html' } });
        if (!res.ok) continue;
        const html = await res.text();
        const got = fromRawText(html);
        if (got.length) return variantsFromUrls(got);
      } catch (_) {}
    }
    return null;
  }

  function syndToken(id) {
    return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
  }

  function viaSyndication(tweetId) {
    return new Promise((resolve) => {
      const url = 'https://cdn.syndication.twimg.com/tweet-result?id=' + tweetId +
        '&lang=en&token=' + syndToken(tweetId);
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: 15000,
        onload: (r) => {
          if (r.status !== 200 || !r.responseText) return resolve(null);
          try {
            const d = JSON.parse(r.responseText);
            const all = [];
            const push = (m) => {
              if (m && m.video_info && Array.isArray(m.video_info.variants)) all.push(...m.video_info.variants);
            };
            (d.mediaDetails || []).forEach(push);
            push(d.video ? { video_info: d.video } : null);
            resolve(all.length ? all : null);
          } catch (_) { resolve(null); }
        },
        onerror: () => resolve(null),
        ontimeout: () => resolve(null),
      });
    });
  }

  /* ================= DOM 辅助 ================= */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function tweetIdOf(el) {
    const art = el.closest('article');
    if (art) {
      const t = art.querySelector('a[href*="/status/"] time');
      const href = t ? t.closest('a').getAttribute('href') : null;
      const m = href && href.match(/\/status\/(\d+)/);
      if (m) return m[1];
      for (const link of art.querySelectorAll('a[href*="/status/"]')) {
        const mm = (link.getAttribute('href') || '').match(/\/status\/(\d+)/);
        if (mm) return mm[1];
      }
    }
    const fromUrl = (location.pathname || '').match(/\/status\/(\d+)/);
    return fromUrl ? fromUrl[1] : null;
  }

  function handleOf(el) {
    const art = el.closest('article');
    if (!art) return '';
    const nameBox = art.querySelector('[data-testid="User-Name"]');
    const a = nameBox && nameBox.querySelector('a[href^="/"]');
    if (!a) return '';
    const seg = (a.getAttribute('href') || '').split('/').filter(Boolean)[0] || '';
    return seg.replace(/[^\w.-]/g, '') || '';
  }

  const isMp4 = (v) => /\.mp4(\?|$)/.test(v.url) || v.content_type === 'video/mp4';
  const isHls = (v) => /\.m3u8/.test(v.url);

  function pickBest(variants) {
    const mp4 = variants.filter(isMp4)
      .map((v) => ({ url: v.url, score: v.bitrate || scoreOf(v.url) }))
      .sort((a, b) => b.score - a.score);
    if (mp4.length) return { kind: 'mp4', url: mp4[0].url };
    const hls = variants.find(isHls);
    if (hls) return { kind: 'hls', url: hls.url };
    return null;
  }

  async function resolveGroups(tweetId, btn) {
    const hit = () => (byTweet.get(tweetId) || []);
    const payloads0 = stats.payloads;
    tr('resolve start id=' + tweetId + ' cached=' + hit().length + ' payloads0=' + payloads0);

    // 1) API 钩子（最多等 4 秒；这期间一个新响应都没有就早点放弃）
    for (let i = 0; i < 20; i++) {
      if (hit().length) { tr('step1 hook hit (after ' + (i * 200) + 'ms)'); return hit(); }
      if (i >= 2 && stats.payloads === payloads0) {
        tr('step1 skip after 600ms: no new responses seen (SSR / cached page?)');
        break;
      }
      await sleep(200);
    }
    tr('step1 hook empty (payloads=' + stats.payloads + ')');

    // 2) 内嵌 script
    const before = stats.hits;
    scanInlineScripts();
    tr('step2 script scan hits+' + (stats.hits - before) + ' cached=' + hit().length);
    if (hit().length) return hit();

    // 2.5) 整页文本（有些 payload 藏在属性里，不在 script 里）
    btn.textContent = '扫描';
    const nUrls = scanTextForPageVideo(document.documentElement.innerHTML, true, 'doc-text');
    tr('step2.5 doc scan urls=' + nUrls + ' cached=' + hit().length);
    if (nUrls && hit().length) return hit();

    // 3) syndication 接口：3KB JSON，带真实 bitrate，最轻
    btn.textContent = 'SYN';
    const synVariants = await viaSyndication(tweetId);
    tr('step3 syndication variants=' + (synVariants ? synVariants.length : 0));
    if (synVariants) {
      registerGroup(tweetId, synVariants, 'syndication');
      return hit();
    }

    // 4) 重新抓一次详情页 HTML（127KB 左右，正则兜底）
    btn.textContent = 'HTML';
    const htmlVariants = await viaHtml(tweetId);
    tr('step4 html variants=' + (htmlVariants ? htmlVariants.length : 0));
    if (htmlVariants) {
      registerGroup(tweetId, htmlVariants, 'page-html');
      return hit();
    }

    tr('resolve fail');
    return null;
  }

  /* ================= 提示条 ================= */

  let toastEl = null;
  function toast(msg, ms = 4000, kind = 'info') {
    // 失败类提示走独立元素：顶部、红边、带 ⚠、可点掉，避免被底部栏挡住
    if (kind === 'error') {
      if (!toastErrEl) {
        toastErrEl = document.createElement('div');
        toastErrEl.style.cssText = [
          'position:fixed', 'left:50%', 'top:56px', 'transform:translateX(-50%)',
          'background:rgba(28,8,10,.97)', 'color:#fff',
          'font:600 14px/1.6 system-ui,sans-serif',
          'padding:12px 18px', 'border-radius:12px', 'z-index:2147483647',
          'max-width:82vw', 'box-shadow:0 8px 28px rgba(0,0,0,.5)',
          'border:2px solid #f4212e', 'white-space:pre-wrap', 'text-align:left',
          'cursor:pointer', 'animation:xvdShake .32s ease-in-out',
        ].join(';');
        toastErrEl.addEventListener('click', () => { toastErrEl.style.display = 'none'; });
        document.body.appendChild(toastErrEl);
      }
      toastErrEl.textContent = '⚠ ' + msg + '\n\n（点击本提示可关闭）';
      toastErrEl.style.display = 'block';
      toastErrEl.style.animation = 'none';
      void toastErrEl.offsetWidth;          // 重启动画
      toastErrEl.style.animation = 'xvdShake .32s ease-in-out';
      clearTimeout(toast._et);
      toast._et = setTimeout(() => { toastErrEl.style.display = 'none'; }, ms);
      return;
    }

    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:36px', 'transform:translateX(-50%)',
        'background:rgba(15,20,25,.95)', 'color:#fff', 'font:13px/1.6 system-ui,sans-serif',
        'padding:10px 16px', 'border-radius:10px', 'z-index:2147483647',
        'max-width:76vw', 'box-shadow:0 6px 24px rgba(0,0,0,.35)',
        'pointer-events:none', 'white-space:pre-wrap', 'text-align:center',
      ].join(';');
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.style.display = 'block';
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { toastEl.style.display = 'none'; }, ms);
  }

  // 失败专用，默认停留更久
  const toastError = (msg, ms = 12000) => toast(msg, ms, 'error');

  let toastErrEl = null;

  function ensureAnimStyles() {
    if (document.getElementById('xvd-anim')) return;
    const s = document.createElement('style');
    s.id = 'xvd-anim';
    s.textContent =
      '@keyframes xvdShake{0%,100%{transform:translateX(-50%)}' +
      '25%{transform:translateX(calc(-50% - 6px))}' +
      '75%{transform:translateX(calc(-50% + 6px))}}';
    (document.head || document.documentElement).appendChild(s);
  }

  /* ================= 下载任务 & 悬浮球 ================= */

  // 任务以「推文id#序号」为键，而不是绑在按钮上：
  // 这样页面切走、按钮被虚拟列表回收，任务照样活着，回来还能接上进度。
  const tasks = new Map();
  let hudEl = null;
  let hudPct = null;
  let hudBadge = null;
  let hudList = null;
  let hudEmpty = null;
  let hudExpanded = false;
  const hudRows = new Map();   // key -> { root, fill, pct, nm, foot }

  function isOnScreen(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    return r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
  }

  function parsePct(text) {
    const m = String(text || '').match(/(\d+(?:\.\d+)?)\s*%/);
    return m ? Number(m[1]) : NaN;
  }

  const fmtMB = (n) => (n / 1048576).toFixed(1) + 'MB';
  const fmtSpeed = (bps) => (bps > 0 ? (bps / 1048576).toFixed(1) + 'MB/s' : '');

  function setText(t, text) {
    t.text = text;
    t.pct = parsePct(text);
    if (t.btn) t.btn.textContent = text;   // 断开的按钮也写，回来时读得到
  }

  // 数据收完之后到文件真正落地之间没有进度可报，单独标一个状态
  function enterCommit(t, label) {
    t.phase = 'commit';
    t.pct = 100;
    t.text = label;
    t.bps = 0;
    if (t.btn) t.btn.textContent = label;
    updateHud();
  }

  function reportBytes(t, done, total) {
    const now = performance.now();
    if (!t.lastAt) { t.lastAt = now; t.lastBytes = done; }
    const dt = (now - t.lastAt) / 1000;
    if (dt >= 0.5) {
      const inst = (done - t.lastBytes) / dt;
      t.bps = t.bps > 0 ? t.bps * 0.65 + inst * 0.35 : inst;
      t.lastAt = now;
      t.lastBytes = done;
    }
    t.done = done;
    if (total) t.total = total;
  }

  function startTask(tweetId, idx, name, btn) {
    const t = {
      key: tweetId + '#' + idx, tweetId, name, btn,
      text: '…', pct: NaN, done: 0, total: 0, bps: 0,
      phase: 'download',        // download | commit（收尾落盘，没有进度可报）
      lastAt: 0, lastBytes: 0, cancelled: false,
      // 默认取消：只打标记，后面的步骤各自检查；网络阶段会覆盖成真正的 abort
      abort: () => { t.cancelled = true; },
    };
    tasks.set(t.key, t);
    if (btn) btn.dataset.xvdKey = t.key;
    updateHud();
    return t;
  }

  function endTask(t) {
    tasks.delete(t.key);
    if (t.btn) {
      delete t.btn.dataset.xvdKey;
      if (t.btn.isConnected) {
        // ✓ / ✕ 留给它们自己的定时器恢复，别立刻擦掉
        if (t.text !== '✓' && t.text !== '✕') t.btn.textContent = '⬇';
        t.btn.disabled = false;
      }
    }
    updateHud();
  }

  function findTaskByTweet(tweetId) {
    for (const t of tasks.values()) if (t.tweetId === tweetId) return t;
    return null;
  }

  function ensureHud() {
    if (hudEl) return;
    hudEl = document.createElement('button');
    hudEl.type = 'button';
    hudEl.title = '下载中 · 点击展开/收起';
    hudEl.style.cssText = [
      // 避开 X 顶部的导航栏（约 53px），否则会盖住返回键
      'position:fixed', 'top:62px', 'left:10px', 'z-index:2147483646',
      'min-width:48px', 'height:40px', 'padding:0 12px',
      'display:flex', 'align-items:center', 'justify-content:center',
      'border:0', 'border-radius:20px', 'background:rgba(0,0,0,.8)', 'color:#fff',
      'font:600 13px/1 system-ui,sans-serif', 'cursor:pointer',
      'box-shadow:0 4px 16px rgba(0,0,0,.45)', 'backdrop-filter:blur(6px)',
      'opacity:0', 'transition:opacity .18s',
    ].join(';');

    hudPct = document.createElement('span');
    hudPct.textContent = '…';
    hudEl.appendChild(hudPct);

    hudBadge = document.createElement('span');
    hudBadge.style.cssText = [
      'position:absolute', 'top:-5px', 'right:-5px', 'min-width:18px', 'height:18px',
      'border-radius:9px', 'background:#1d9bf0', 'color:#fff',
      'font:600 10px/18px system-ui,sans-serif', 'text-align:center', 'padding:0 4px',
      'display:none',
    ].join(';');
    hudEl.appendChild(hudBadge);

    hudEl.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      hudExpanded = !hudExpanded;
      updateHud();
    });

    // 展开时点空白处收起
    document.addEventListener('click', (e) => {
      if (!hudExpanded) return;
      if (hudEl && (hudEl.contains(e.target) || (hudList && hudList.contains(e.target)))) return;
      hudExpanded = false;
      updateHud();
    }, true);

    document.body.appendChild(hudEl);

    hudList = document.createElement('div');
    hudList.style.cssText = [
      'position:fixed', 'top:110px', 'left:10px', 'width:280px', 'max-width:78vw',
      'max-height:46vh', 'overflow:auto', 'z-index:2147483646',
      'background:rgba(0,0,0,.9)', 'color:#e7e9ea', 'border-radius:12px',
      'padding:10px 12px', 'display:none',
      'box-shadow:0 8px 28px rgba(0,0,0,.5)', 'border:1px solid rgba(255,255,255,.14)',
      'font:12px/1.4 system-ui,sans-serif', 'backdrop-filter:blur(8px)',
    ].join(';');
    document.body.appendChild(hudList);

    hudEmpty = document.createElement('div');
    hudEmpty.textContent = '没有进行中的下载';
    hudEmpty.style.cssText = 'color:#8b98a5;display:none';
    hudList.appendChild(hudEmpty);
  }

  function hudRowFor(t) {
    let row = hudRows.get(t.key);
    if (row) return row;

    const root = document.createElement('div');
    root.style.cssText = 'margin-bottom:11px';

    const head = document.createElement('div');
    head.style.cssText = 'display:flex;gap:8px;align-items:baseline';

    const nm = document.createElement('span');
    nm.textContent = t.name;
    nm.style.cssText =
      'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#e7e9ea';

    const pct = document.createElement('span');
    pct.textContent = '…';
    pct.style.cssText = 'flex:0 0 auto;color:#1d9bf0;font-variant-numeric:tabular-nums';

    // 取消按钮
    const x = document.createElement('span');
    x.textContent = '✕';
    x.title = '取消下载';
    x.style.cssText = 'flex:0 0 auto;cursor:pointer;color:#f4212e;padding:0 2px;line-height:1';
    x.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof t.abort === 'function') {
        t.cancelled = true;
        try { t.abort(); } catch (_) {}
        toast('正在取消…', 2000);
      } else {
        toast('这个任务暂时无法中断（正在解析地址）', 3000);
      }
    });

    head.append(nm, pct, x);

    const track = document.createElement('div');
    track.style.cssText =
      'margin-top:4px;height:5px;border-radius:3px;background:rgba(255,255,255,.16);overflow:hidden';

    const fill = document.createElement('div');
    fill.style.cssText =
      'height:100%;width:0;background:#1d9bf0;border-radius:3px;transition:width .3s ease';
    track.appendChild(fill);

    const foot = document.createElement('div');
    foot.style.cssText =
      'margin-top:3px;color:#8b98a5;font-size:11px;font-variant-numeric:tabular-nums';

    root.append(head, track, foot);
    hudList.appendChild(root);

    row = { root, fill, pct, nm, foot };
    hudRows.set(t.key, row);
    return row;
  }

  function updateHud() {
    if (!tasks.size) {
      if (hudEl) hudEl.style.opacity = '0';
      if (hudList) hudList.style.display = 'none';
      hudRows.forEach((r) => r.root.remove());
      hudRows.clear();
      return;
    }

    // 任务绑的按钮不在视野里（或已经被 SPA 换页回收）就算"离屏"
    const off = [];
    for (const t of tasks.values()) {
      if (!isOnScreen(t.btn)) off.push(t);
    }

    const shouldShow = hudExpanded ? true : off.length > 0;
    if (!shouldShow) {
      if (hudEl) hudEl.style.opacity = '0';
      if (hudList) hudList.style.display = 'none';
      return;
    }

    ensureHud();

    const basis = hudExpanded ? [...tasks.values()] : off;
    const pcts = basis.map((t) => t.pct).filter((n) => !Number.isNaN(n));
    hudPct.textContent = pcts.length
      ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length) + '%'
      : '…';
    hudBadge.textContent = String(off.length);
    hudBadge.style.display = off.length > 1 && !hudExpanded ? 'block' : 'none';
    hudEl.style.opacity = '1';

    if (!hudExpanded) {
      hudList.style.display = 'none';
      return;
    }

    hudList.style.display = 'block';
    const alive = new Set();
    for (const t of tasks.values()) {
      alive.add(t.key);
      const row = hudRowFor(t);
      const known = !Number.isNaN(t.pct);
      row.pct.textContent = known ? Math.round(t.pct) + '%' : (t.text || '…');
      row.fill.style.width = known ? Math.min(100, t.pct) + '%' : '0%';
      row.fill.style.opacity = known ? '1' : '.35';

      let foot = '';
      if (t.phase === 'commit') {
        foot = t.text === '保存中'
          ? '交给浏览器写入磁盘…'
          : '写入磁盘中…（大文件这一步要几秒）';
      } else {
        if (t.total) foot = fmtMB(t.done) + '/' + fmtMB(t.total);
        else if (t.done) foot = fmtMB(t.done);
        const sp = fmtSpeed(t.bps);
        if (sp && !t.cancelled) foot += (foot ? ' · ' : '') + sp;
        if (t.cancelled) foot = '已取消' + (foot ? ' · ' + foot : '');
      }
      row.foot.textContent = foot;
    }

    hudRows.forEach((r, key) => {
      if (!alive.has(key)) { r.root.remove(); hudRows.delete(key); }
    });
    hudEmpty.style.display = hudRows.size ? 'none' : 'block';
  }

  /* ================= 下载 ================= */

  // 超过这个体积改走流式写盘（整块 Blob 扛不住）
  const STREAM_MIN = 48 * 1024 * 1024;

  function saveBlob(blob, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 20000);
  }

  async function headSize(url) {
    try {
      const r = await fetch(url, { method: 'HEAD', cache: 'no-store' });
      if (!r.ok) return null;
      const len = Number(r.headers.get('content-length') || 0);
      return {
        size: len || 0,
        ranges: /bytes/i.test(r.headers.get('accept-ranges') || ''),
      };
    } catch (_) { return null; }
  }

  function pickerFn() {
    const f = (W && W.showSaveFilePicker) || window.showSaveFilePicker;
    return typeof f === 'function' ? f : null;
  }

  /**
   * 写入指定文件句柄：边读边写盘，不攒内存；文件已有内容则从末尾续传。
   */
  async function saveToHandle(handle, url, t, meta) {
    const existing = await handle.getFile();
    let start = existing.size || 0;
    const total = (meta && meta.size) || 0;

    if (total && start > total) start = 0;           // 选错文件了
    if (total && start === total) {
      setText(t, '✓');
      toast('这个文件已经下完了');
      return;
    }

    const headers = {};
    if (start > 0) headers.Range = 'bytes=' + start + '-';

    const ctrl = new AbortController();
    t.abort = () => ctrl.abort();

    let res;
    try {
      res = await fetch(url, { headers, cache: 'no-store', signal: ctrl.signal });
    } catch (err) {
      if (t.cancelled) return;
      throw err;
    }
    if (!res.ok) {
      toastError('下载失败：HTTP ' + res.status);
      return;
    }
    let append = start > 0 && res.status === 206;   // 服务端不理 Range 就只能重下
    if (!append) start = 0;

    if (!res.body) {
      toast('这个浏览器的 fetch 不支持流式读取\n改用 x_dl.py 或 curl -C - 下载', 6000);
      return;
    }

    const lenHeader = Number(res.headers.get('content-length') || 0);
    const grand = total || (start + lenHeader) || 0;
    t.total = grand;
    t.done = start;

    tr('stream start=' + start + ' total=' + grand + ' append=' + append);
    const writable = await handle.createWritable(append ? { keepExistingData: true } : undefined);
    if (append) await writable.seek(start);

    const reader = res.body.getReader();
    let written = 0;
    let failed = null;

    // 攒够 4MB 再落盘一次；逐块写太碎，大文件会明显变慢
    const FLUSH = 4 * 1024 * 1024;
    let buf = [];
    let bufSize = 0;
    const flush = async () => {
      if (!bufSize) return;
      const chunk = new Uint8Array(bufSize);
      let off = 0;
      for (const b of buf) { chunk.set(b, off); off += b.byteLength; }
      buf = [];
      bufSize = 0;
      await writable.write(chunk);
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf.push(value);
        bufSize += value.byteLength;
        written += value.byteLength;
        if (bufSize >= FLUSH) await flush();

        const got = start + written;
        setText(t, grand
          ? Math.round((got / grand) * 100) + '%'
          : (got / 1048576).toFixed(0) + 'M');
        reportBytes(t, got, grand);
      }
      await flush();
      if (!t.cancelled) enterCommit(t, '写入中');
    } catch (err) {
      failed = err;
      try { await flush(); } catch (_) {}
    }

    // 关键：无论成功失败都 close() 提交已写入的部分，这样下次能接着下。
    // abort() 会丢弃写入，那样续传就白费了。
    try { await writable.close(); } catch (_) { try { await writable.abort(); } catch (__) {} }

    const fin = await handle.getFile();
    const sizeMb = (fin.size / 1048576).toFixed(1);
    t.done = fin.size;
    tr('stream committed size=' + fin.size + ' expected=' + grand + ' failed=' + (failed ? ((failed && failed.name) || 'err') : 'no'));

    if (t.cancelled) {
      setText(t, '✕');
      toast('已取消，保留了 ' + sizeMb + ' MB\n再点一次会从断点续传', 6000);
      return;
    }
    if (!failed && grand && fin.size < grand - 65536) {
      setText(t, '✕');
      toastError('下载中断，但已保存 ' + sizeMb + ' MB\n再点一次会从断点续传', 10000);
      return;
    }
    if (failed) {
      setText(t, '✕');
      const why = (failed && failed.name) || '读取中断';
      toastError('下载中断（' + why + '），已保留 ' + sizeMb + ' MB\n再点一次会从断点续传', 10000);
      return;
    }

    t.bps = 0;
    setText(t, '✓');
    setTimeout(() => { if (t.btn && t.btn.textContent === '✓') t.btn.textContent = '⬇'; }, 2500);
  }

  /* ---------- 保存位置设置（记住一个文件夹，避免每次都问 / 都往 C 盘跑） ---------- */

  function idbOpen() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('xvd-store', 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function kvGet(key) {
    try {
      const db = await idbOpen();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('kv', 'readonly').objectStore('kv').get(key);
        tx.onsuccess = () => resolve(tx.result || null);
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) { return null; }
  }

  async function kvSet(key, val) {
    try {
      const db = await idbOpen();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('kv', 'readwrite').objectStore('kv').put(val, key);
        tx.onsuccess = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch (err) {
      log('kvSet failed', key, err);
      return false;   // 存不下句柄时要知道，否则会表现为"每次都要重新选"
    }
  }

  async function kvDel(key) {
    try {
      const db = await idbOpen();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('kv', 'readwrite').objectStore('kv').delete(key);
        tx.onsuccess = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {}
  }

  function dirPickerFn() {
    const f = (W && W.showDirectoryPicker) || window.showDirectoryPicker;
    return typeof f === 'function' ? f : null;
  }

  // 读目录状态：句柄可能还在，但权限在刷新后被降级成 prompt
  async function readDirState() {
    const h = await kvGet('dir');
    if (!h) return { handle: null, state: 'none', name: '' };
    let p = 'prompt';
    try {
      if (typeof h.queryPermission === 'function') p = await h.queryPermission({ mode: 'readwrite' });
    } catch (_) {}
    return { handle: h, state: p, name: h.name || '' };
  }

  // 尝试拿到可用句柄；grant=true 时在用户手势内补一次权限申请
  async function ensureDir(grant) {
    const st = await readDirState();
    if (!st.handle) return null;
    if (st.state === 'granted') return st.handle;
    if (!grant) return null;
    try {
      const p = await st.handle.requestPermission({ mode: 'readwrite' });
      if (p === 'granted') {
        toast('保存目录已授权：' + st.name, 3000);
        return st.handle;
      }
    } catch (_) {}
    return null;
  }

  // 面板里点「授权」：一次性把权限补回来，不用重新挑文件夹
  async function grantDir() {
    const st = await readDirState();
    if (!st.handle) { toast('还没有设置保存文件夹'); return; }
    try {
      const p = await st.handle.requestPermission({ mode: 'readwrite' });
      if (p === 'granted') toast('已授权：' + st.name + '\n以后直接写进去', 5000);
      else toast('授权被拒绝，仍走浏览器默认目录', 5000);
    } catch (err) {
      toast('授权失败：' + ((err && err.name) || '未知'), 5000);
    }
    refreshDirLabel();
  }

  async function chooseDir() {
    const pick = dirPickerFn();
    if (!pick) {
      toast(
        IS_TOUCH
          ? '这个浏览器没有"选择文件夹"接口\nAndroid 需 Chrome / Edge 132+；老版本仍可用，但文件会存到系统下载目录'
          : '这个浏览器不支持选择文件夹，请改用 Chrome / Edge',
        8000
      );
      return;
    }
    try {
      const h = await pick.call(W, { mode: 'readwrite', id: 'xvd-dl' });
      const saved = await kvSet('dir', h);
      try { await h.requestPermission({ mode: 'readwrite' }); } catch (_) {}
      toast(
        saved
          ? '已记住下载文件夹：' + h.name + '\n之后直接写进去，不再弹窗'
          : '已选 ' + h.name + '，但句柄没能存下来（浏览器限制？）\n下次可能还要再选一次',
        6000
      );
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      toast('选择文件夹失败：' + ((err && err.name) || '未知'), 5000);
    }
    refreshDirLabel();
  }

  async function clearDir() {
    await kvDel('dir');
    toast('已改回浏览器默认下载目录');
    refreshDirLabel();
  }

  // 刷新面板里那一行的显示
  async function refreshDirLabel() {
    const lbl = diag.panel && diag.panel.querySelector('[data-k="dirlabel"]');
    const grantEl = diag.panel && diag.panel.querySelector('[data-k="dirgrant"]');
    if (!lbl) return;
    const st = await readDirState();
    if (!st.handle) {
      lbl.textContent = IS_TOUCH ? '系统下载目录（未指定）' : '浏览器默认目录（多在 C 盘）';
      lbl.style.color = '#8b98a5';
      if (grantEl) grantEl.style.display = 'none';
      return;
    }
    if (st.state === 'granted') {
      lbl.textContent = st.name + '（已授权）';
      lbl.style.color = '#00ba7c';
      if (grantEl) grantEl.style.display = 'none';
    } else {
      lbl.textContent = st.name + '（已记住，需授权一次）';
      lbl.style.color = '#ffd400';
      if (grantEl) grantEl.style.display = '';
    }
  }

  /* ---------- 记住"这个文件名上次存到哪"，避免大文件每跑一次都弹窗 ---------- */

  async function fhMapGet(name) {
    const m = await kvGet('fhmap');
    return (m && m[name]) || null;
  }

  async function fhMapPut(name, handle) {
    const m = (await kvGet('fhmap')) || {};
    m[name] = handle;
    const keys = Object.keys(m);
    if (keys.length > 30) delete m[keys[0]];   // 只留最近 30 个，别无限长
    await kvSet('fhmap', m);
  }

  async function usableHandle(h, grant) {
    if (!h || typeof h.queryPermission !== 'function') return null;
    try {
      let p = await h.queryPermission({ mode: 'readwrite' });
      if (p === 'granted') return h;
      if (grant) {
        p = await h.requestPermission({ mode: 'readwrite' });
        if (p === 'granted') return h;
      }
    } catch (_) {}
    return null;
  }

  async function streamDownload(url, suggested, t, meta) {
    // 上次为同名文件选过位置？直接复用，不再弹窗（断点重试常见）
    let handle = await usableHandle(await fhMapGet(suggested), true);

    if (!handle) {
      const pick = pickerFn();
      if (!pick) throw new Error('no-fs-api');
      try {
        handle = await pick.call(W, {
          id: 'xvd-save',              // 让对话框默认停在上次用的目录
          suggestedName: suggested,
          types: [{ description: 'MP4 视频', accept: { 'video/mp4': ['.mp4'] } }],
        });
      } catch (err) {
        if (err && err.name === 'AbortError') { toast('已取消'); return; }
        throw err;
      }
      await fhMapPut(suggested, handle);
    }
    return saveToHandle(handle, url, t, meta);
  }

  function safeName(n) {
    return String(n).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120) || 'video.mp4';
  }

  async function downloadOne(p, name, t, dir) {
    try {
      return await downloadOneInner(p, name, t, dir);
    } finally {
      // 已经划走/切页了，下完得告诉他一声
      const done = t.text === '✓';
      const away = !isOnScreen(t.btn);
      const cancelled = t.cancelled;
      endTask(t);
      if (done && away) toast('已下载完成：' + name, 5000);
      if (cancelled) log('task cancelled', t.key);
    }
  }

  async function downloadOneInner(p, name, t, dir) {
    if (t.cancelled) return;
    const meta = p.kind === 'mp4' ? await headSize(p.url) : null;
    if (t.cancelled) return;
    const big = !!(meta && meta.size >= STREAM_MIN);
    if (meta && meta.size) t.total = meta.size;
    tr('mode dir=' + (dir ? 'yes' : 'no') + ' big=' + big + ' bytes=' + ((meta && meta.size) || 0));

    // 1) 指定过文件夹 → 直接写进去（任意大小，免弹窗、可续传）
    if (dir) {
      try {
        const fh = await dir.getFileHandle(safeName(name), { create: true });
        setText(t, '0%');
        return await saveToHandle(fh, p.url, t, meta);
      } catch (err) {
        log('dir write failed', err);
        toastError('写入自定义文件夹失败（' + ((err && err.name) || '未知') + '）\n退回默认方式', 8000);
      }
    }

    // 2) 大文件 → 走文件选择器（同名文件会复用上次的位置，不重复弹）
    if (big && pickerFn()) {
      const mb = (meta.size / 1048576).toFixed(0);
      const known = await fhMapGet(name);
      toast(
        known
          ? '这个视频约 ' + mb + ' MB\n沿用上次的位置，直接写盘'
          : '这个视频约 ' + mb + ' MB，先选保存位置\n' +
            (IS_TOUCH ? '长按 ⬇ → 保存到 → 选择' : 'Alt+Shift+D → 保存到 → 选择') +
            ' 一个文件夹，以后大小文件都不再弹窗',
        6000
      );
      try {
        return await streamDownload(p.url, name, t, meta);
      } catch (err) {
        log('stream failed', err);
        const nm = (err && err.name) || '未知';
        if (nm === 'SecurityError' || nm === 'NotAllowedError') {
          toast('浏览器要求点击后立刻选位置\n地址已缓存，再点一次按钮即可', 6000);
          return;
        }
        toast('流式下载不可用（' + nm + '），退回整块下载', 5000);
      }
    } else if (big) {
      const mb = (meta.size / 1048576).toFixed(0);
      toast(
        IS_TOUCH
          ? '这个视频约 ' + mb + ' MB\n当前浏览器没有写盘接口（Android 需 Chrome / Edge 132+）\n长按 ⬇ → 复制直链，交给下载器（1DM / ADM）'
          : '文件较大，整块下载容易失败\n建议改用 x_dl.py 或 curl -C -（本浏览器不支持写盘接口）',
        8000
      );
    }

    // 3) 小文件 → 浏览器默认下载目录
    return gmDownload(p.url, name, t);
  }

  function gmDownload(url, filename, t) {
    return new Promise((resolve) => {
      const req = GM_xmlhttpRequest({
        method: 'GET',
        url,
        responseType: 'blob',
        timeout: 15 * 60 * 1000,
        onprogress: (e) => {
          setText(t, e.lengthComputable
            ? Math.round((e.loaded / e.total) * 100) + '%'
            : (e.loaded / 1048576).toFixed(1) + 'M');
          reportBytes(t, e.loaded, e.lengthComputable ? e.total : 0);
        },
        onload: (r) => {
          if (t.cancelled) { setText(t, '✕'); resolve(); return; }
          if (r.status >= 200 && r.status < 300 && r.response) {
            enterCommit(t, '保存中');
            saveBlob(r.response, filename);
            t.bps = 0;
            setText(t, '✓');
            if (t.btn) t.btn.disabled = false;
            setTimeout(() => { if (t.btn && t.btn.textContent === '✓') t.btn.textContent = '⬇'; }, 2500);
          } else if (r.status >= 200 && r.status < 300) {
            // 状态码正常但内容为空 —— 整块 Blob 撑不住，内存里拼不出来
            setText(t, '✕');
            if (t.btn) t.btn.disabled = false;
            toastError(
              '下载失败：HTTP ' + r.status + ' 但内容为空\n' +
              '这是文件太大、整块内存拼不出来，不是网络问题\n' +
              '改用流式下载（支持写盘的浏览器）或命令行 x_dl.py',
              12000
            );
            setTimeout(() => { if (t.btn && t.btn.textContent === '✕') t.btn.textContent = '⬇'; }, 2500);
          } else {
            setText(t, '✕');
            if (t.btn) t.btn.disabled = false;
            toastError('下载失败：HTTP ' + r.status + ' · ' + (IS_TOUCH ? '长按 ⬇ 自检' : 'Alt+Shift+D 自检'));
            setTimeout(() => { if (t.btn && t.btn.textContent === '✕') t.btn.textContent = '⬇'; }, 2500);
          }
          resolve();
        },
        onerror: () => {
          if (t.cancelled) { setText(t, '✕'); resolve(); return; }
          setText(t, '✕');
          if (t.btn) t.btn.disabled = false;
          toastError('下载失败：网络错误\n可能是 VPN 掉了，或 CDN 没走代理\n' + (IS_TOUCH ? '长按 ⬇ 自检' : '按 Alt+Shift+D 自检'), 12000);
          setTimeout(() => { if (t.btn && t.btn.textContent === '✕') t.btn.textContent = '⬇'; }, 2500);
          resolve();
        },
        ontimeout: () => {
          setText(t, '✕');
          if (t.btn) t.btn.disabled = false;
          toastError('下载超时，视频可能太大');
          setTimeout(() => { if (t.btn && t.btn.textContent === '✕') t.btn.textContent = '⬇'; }, 2500);
          resolve();
        },
        onabort: () => {
          setText(t, '✕');
          if (t.btn) t.btn.disabled = false;
          t.bps = 0;
          toast('已取消下载', 4000);
          resolve();
        },
      });

      // 供列表里的 ✕ 调用
      t.abort = () => { t.cancelled = true; try { req.abort(); } catch (_) {} };
    });
  }

  async function onClick(e, btn) {
    e.preventDefault();
    e.stopPropagation();

    // 这个按钮关联的任务还在跑（比如切页回来又看到它）→ 不重复下载，直接给进度
    if (btn.dataset.xvdKey && tasks.has(btn.dataset.xvdKey)) {
      hudExpanded = true;
      updateHud();
      toast('这个视频正在下载，进度见左上角列表', 4000);
      return;
    }

    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = '…';

    const tweetId = tweetIdOf(btn);
    if (!tweetId) {
      btn.textContent = '⬇';
      btn.disabled = false;
      toastError('没找到推文 ID');
      return;
    }
    tr('click id=' + tweetId + ' cached=' + (byTweet.get(tweetId) || []).length);
    log('click', tweetId, 'cached:', byTweet.size);

    // 目录权限要在用户手势内补，所以放在最前面（刷新后权限会被降级成 prompt）
    const dirState = await readDirState();
    let dir = dirState.handle;
    if (dir && dirState.state !== 'granted') dir = await ensureDir(true);
    const dirBlocked = !!dirState.handle && !dir;

    const groups = await resolveGroups(tweetId, btn);
    if (!groups) {
      btn.textContent = '⬇';
      btn.disabled = false;
      toastError(
        '四条路都没取到地址（hook / 内嵌数据 / syndication / HTML）\n' +
        '已扫 ' + stats.payloads + ' 个响应，命中 ' + stats.hits + ' 个视频，缓存 ' + byTweet.size + ' 条推文\n' +
        (IS_TOUCH ? '长按 ⬇' : '按 Alt+Shift+D') + ' 打开网络自检，能看出是 VPN 挂了还是只有 CDN 不通',
        14000
      );
      return;
    }

    const handle = handleOf(btn);
    const picks = groups.map(pickBest).filter(Boolean);
    tr('picks=' + picks.length + ' kinds=' + picks.map((x) => x.kind).join(',') +
      ' cachedMp4=' + (picks.some((x) => x.kind === 'mp4') ? 'yes' : 'no'));
    if (!picks.length) {
      btn.textContent = '⬇';
      btn.disabled = false;
      toastError('解析出了链接，但没有 mp4（可能只有 m3u8）');
      return;
    }

    // 有保存目录但拿不到权限：不静默落到 C 盘，明确让用户处理
    if (dirBlocked) {
      btn.textContent = '⬇';
      btn.disabled = false;
      toastError(
        '保存目录「' + dirState.name + '」还没授权，这次没下载\n' +
        (IS_TOUCH ? '长按 ⬇' : '按 Alt+Shift+D') + '，点那一行的「授权」（一次就够）\n' +
        '或在面板里「重置」改用浏览器默认目录',
        14000
      );
      return;
    }

    // Shift + 点击：只复制直链，方便交给 curl -C - / aria2c 续传
    if (e.shiftKey) {
      const best = picks.find((x) => x.kind === 'mp4') || picks[0];
      try { GM_setClipboard(best.url, 'text'); } catch (_) { try { navigator.clipboard.writeText(best.url); } catch (__) {} }
      btn.textContent = '⬇';
      btn.disabled = false;
      toast('已复制直链\n可配合 curl -C - 或 aria2c -c 断点续传', 6000);
      return;
    }

    for (let i = 0; i < picks.length; i++) {
      const p = picks[i];
      const suffix = picks.length > 1 ? '_' + (i + 1) : '';
      if (p.kind === 'hls') {
        const url = p.url;
        try { GM_setClipboard(url, 'text'); } catch (_) { try { navigator.clipboard.writeText(url); } catch (__) {} }
        toast('这条只有 m3u8 流（常无音轨），已复制到剪贴板\n用 x_dl.py 下载：\n' + url, 8000);
        continue;
      }
      const name = (handle ? handle + '_' : '') + tweetId + suffix + '.mp4';
      tr('download start ' + name + ' size=' + (p.kind === 'mp4' ? 'mp4' : 'hls'));
      const t = startTask(tweetId, i, name, btn);
      setText(t, '…');
      await downloadOne(p, name, t, dir);
    }
    if (btn.isConnected) btn.disabled = false;
  }

  /* ================= 自检面板（Alt+Shift+D） ================= */

  const diag = { panel: null, lines: [] };

  function currentTweetId() {
    const m = (location.pathname || '').match(/\/status\/(\d+)/);
    if (m) return m[1];
    const btn = document.querySelector('[data-xvd-btn="1"]');
    return btn ? tweetIdOf(btn) : null;
  }

  function firstMp4Url() {
    for (const groups of byTweet.values()) {
      for (const vs of groups) {
        const pick = pickBest(vs);
        if (pick && pick.kind === 'mp4') return pick.url;
      }
    }
    return null;
  }

  function gmHead(url, ms = 6000) {
    return new Promise((resolve) => {
      const t0 = performance.now();
      const done = (o) => resolve(Object.assign(o, { ms: Math.round(performance.now() - t0) }));
      GM_xmlhttpRequest({
        method: 'HEAD',
        url,
        timeout: ms,
        onload: (r) => done({ ok: true, status: r.status }),
        onerror: () => done({ ok: false, err: '连接失败' }),
        ontimeout: () => done({ ok: false, err: '超时' }),
      });
    });
  }

  function gmGet(url, ms = 8000) {
    return new Promise((resolve) => {
      const t0 = performance.now();
      const done = (o) => resolve(Object.assign(o, { ms: Math.round(performance.now() - t0) }));
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: ms,
        onload: (r) => done({ ok: true, status: r.status, text: r.responseText || '' }),
        onerror: () => done({ ok: false, err: '连接失败' }),
        ontimeout: () => done({ ok: false, err: '超时' }),
      });
    });
  }

  async function fetchTimed(url, ms = 6000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    const t0 = performance.now();
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store', credentials: 'include' });
      return { ok: true, status: res.status, ms: Math.round(performance.now() - t0) };
    } catch (e) {
      const err = e && e.name === 'AbortError' ? '超时' : '网络错误';
      return { ok: false, err, ms: Math.round(performance.now() - t0) };
    } finally {
      clearTimeout(timer);
    }
  }

  const OK_C = '#00ba7c';
  const BAD_C = '#f4212e';
  const WARN_C = '#ffd400';

  function paintRow(host, state, detail) {
    const box = host.querySelector('[data-k="state"]');
    const det = host.querySelector('[data-k="detail"]');
    if (!box) return;
    const map = {
      ok: ['✓', OK_C, '通'],
      bad: ['✕', BAD_C, '不通'],
      warn: ['!', WARN_C, '异常'],
      run: ['…', '#8b98a5', '测试中'],
    };
    const cfg = map[state] || map.run;
    box.textContent = cfg[0];
    box.style.color = cfg[1];
    det.textContent = detail || cfg[2];
    det.style.color = state === 'ok' ? '#8b98a5' : cfg[1];
  }

  function makeRow(parent, name) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;align-items:baseline;padding:3px 0;';
    const icon = document.createElement('span');
    icon.style.cssText = 'width:12px;flex:0 0 12px;font-weight:700;';
    icon.dataset.k = 'state';
    icon.textContent = '…';
    icon.style.color = '#8b98a5';
    const label = document.createElement('span');
    label.style.cssText = 'flex:0 0 96px;color:#e7e9ea;';
    label.textContent = name;
    const det = document.createElement('span');
    det.style.cssText = 'flex:1;color:#8b98a5;word-break:break-all;';
    det.dataset.k = 'detail';
    det.textContent = '测试中';
    row.append(icon, label, det);
    parent.appendChild(row);
    return row;
  }

  async function runDiag() {
    const body = diag.panel.querySelector('[data-k="body"]');
    const verdict = diag.panel.querySelector('[data-k="verdict"]');
    if (!body || diag.running) return;
    diag.running = true;
    body.innerHTML = '';
    diag.lines.length = 0;
    verdict.textContent = '正在测试…';
    verdict.style.color = '#8b98a5';

    const tweetId = currentTweetId();
    const r1 = makeRow(body, 'x.com');
    const r2 = makeRow(body, 'video CDN');
    const r3 = makeRow(body, 'syndication');
    const r4 = makeRow(body, '本地状态');
    const r5 = makeRow(body, '采集来源');
    const r6 = makeRow(body, '页面快照');
    const r7 = makeRow(body, '播放器');

    const addLine = (s) => diag.lines.push(s);

    // 1. 页面同源：x.com 可达性（这是"代理有没有生效"的直接证据）
    const c1 = await fetchTimed(location.origin + '/robots.txt');
    if (c1.ok) {
      paintRow(r1, 'ok', `${c1.status} · ${c1.ms}ms`);
      addLine(`x.com: OK ${c1.status} ${c1.ms}ms`);
    } else {
      paintRow(r1, 'bad', `${c1.err} · ${c1.ms}ms`);
      addLine(`x.com: FAIL ${c1.err} ${c1.ms}ms`);
    }

    // 2. 视频 CDN：HEAD，只验证连通，不消耗流量
    const cachedMp4 = firstMp4Url();
    const vurl = cachedMp4 || 'https://video.twimg.com/';
    const c2 = await gmHead(vurl);
    if (c2.ok) {
      // 403/404 也可能是"通"，但会明确标出来，避免误判成正常
      const soft = c2.status >= 400;
      paintRow(r2, soft ? 'warn' : 'ok', `${c2.status} · ${c2.ms}ms`);
      addLine(`video.twimg.com: ${c2.status} ${c2.ms}ms${cachedMp4 ? '' : ' (root)'}`);
    } else {
      paintRow(r2, 'bad', `${c2.err} · ${c2.ms}ms`);
      addLine(`video.twimg.com: FAIL ${c2.err} ${c2.ms}ms`);
    }

    // 3. syndication 兜底通道：200 不等于有数据，受限内容只给 tombstone
    let synState = 'skip';
    if (tweetId) {
      const u = 'https://cdn.syndication.twimg.com/tweet-result?id=' + tweetId +
        '&lang=en&token=' + syndToken(tweetId);
      const c3 = await gmGet(u);
      const body = c3.text || '';
      const isTomb = body.indexOf('TweetTombstone') !== -1;
      const hasVideo = body.indexOf('"video_info"') !== -1;
      if (c3.ok && c3.status === 200 && hasVideo) {
        synState = 'ok';
        paintRow(r3, 'ok', `200 · ${c3.ms}ms`);
        addLine(`syndication: OK 200 ${c3.ms}ms 含video_info`);
      } else if (c3.ok && c3.status === 200 && isTomb) {
        synState = 'tomb';
        paintRow(r3, 'warn', `200 但 tombstone · ${c3.ms}ms`);
        addLine(`syndication: TOMBSTONE 200 ${c3.ms}ms ${body.length}B`);
      } else if (c3.ok && c3.status === 200) {
        synState = 'novid';
        paintRow(r3, 'warn', `200 但无视频 · ${c3.ms}ms`);
        addLine(`syndication: NOVIDEO 200 ${c3.ms}ms ${body.length}B`);
      } else if (c3.ok) {
        synState = 'status';
        paintRow(r3, 'warn', `${c3.status} · ${c3.ms}ms`);
        addLine(`syndication: ${c3.status} ${c3.ms}ms`);
      } else {
        synState = 'fail';
        paintRow(r3, 'bad', `${c3.err} · ${c3.ms}ms`);
        addLine(`syndication: FAIL ${c3.err} ${c3.ms}ms`);
      }
    } else {
      paintRow(r3, 'warn', '没有推文 ID');
      addLine('syndication: SKIP 无推文ID');
    }

    // 4. 本地采集状态
    const nVideo = document.querySelectorAll('[data-testid="videoPlayer"] video, [data-testid="videoComponent"] video').length;
    const mine = tweetId ? (byTweet.get(tweetId) || []) : [];
    const srcs = tweetId ? [...(bySource.get(tweetId) || [])] : [];
    paintRow(r4, mine.length ? 'ok' : 'warn',
      `本推文 ${mine.length} 组 · 全局缓存 ${byTweet.size}`);
    addLine(`local: mine=${mine.length} tweets=${byTweet.size} hits=${stats.hits} id=${tweetId || '-'}`);

    // 5. 采集来源：数据是从哪条路进来的（这才是"能不能下"的判据）
    if (srcs.length) {
      paintRow(r5, 'ok', srcs.join(' + '));
      addLine(`sources: ${srcs.join(',')}`);
    } else {
      paintRow(r5, 'warn', mine.length ? '已缓存（来源未记录）' : '尚未采集');
      addLine('sources: (none)');
    }

    // 6. 页面快照：只代表"此刻 DOM 里有什么"，X 渲染后常把首屏 payload 清掉
    const pageUrls = fromRawText(document.documentElement.innerHTML);
    const pageIds = mediaIdsOf(pageUrls);
    if (pageUrls.length) {
      paintRow(r6, pageIds.size === 1 ? 'ok' : 'warn',
        `链接 ${pageUrls.length} 条 · 媒体 ${pageIds.size} 个`);
      addLine(`snapshot: urls=${pageUrls.length} mediaIds=${pageIds.size}`);
    } else {
      paintRow(r6, mine.length ? 'ok' : 'warn', '当前 DOM 无链接（渲染后常见）');
      addLine('snapshot: no urls in DOM');
    }

    // 7. 播放器结构
    const nCont = document.querySelectorAll('[data-testid="videoPlayer"], [data-testid="videoComponent"]').length;
    paintRow(r7, nVideo ? 'ok' : 'warn', `容器 ${nCont} · video ${nVideo}`);
    addLine(`player: containers=${nCont} videos=${nVideo}`);

    // 保存目录状态也进报告，方便排查"每次都要重选"这类问题
    const dst = await readDirState();
    addLine(`dir: ${dst.name || '(default)'} state=${dst.state}`);

    // 结论
    let msg, color;
    if (!c1.ok) {
      msg = '页面网络不通 → 代理/VPN 挂了，或 Clash 规则把 x.com 走了直连';
      color = BAD_C;
    } else if (!c2.ok) {
      msg = '页面正常但视频 CDN 不通 → 多半是规则模式没覆盖 video.twimg.com，切全局试试';
      color = WARN_C;
    } else if (mine.length) {
      msg = '这条已采集到数据（' + (srcs.join('+') || '来源未记录') + '），按钮可直接下载；快照为空是 X 渲染后清掉 payload 所致';
      color = OK_C;
    } else if (!cachedMp4) {
      msg = 'CDN 通，但缓存里还没有视频链接 → 先打开带视频的推文，再点下载';
      color = WARN_C;
    } else if (c2.status >= 400) {
      msg = '链路通，但这条 URL 换到 ' + c2.status + ' → 链接过期（tag 参数时效），重抓一次即可';
      color = WARN_C;
    } else if (synState === 'tomb') {
      msg = '链路正常。这条 syndication 只给 tombstone（受限内容），下载走 hook/HTML，属正常';
      color = OK_C;
    } else if (synState === 'fail') {
      msg = '链路正常，但 syndication 通道不通 → 自动降级到 HTML，不影响下载';
      color = OK_C;
    } else {
      msg = '链路正常。若下载仍失败，可能是视频只有 m3u8，或体积过大';
      color = OK_C;
    }
    verdict.textContent = msg;
    verdict.style.color = color;
    addLine('verdict: ' + msg);

    diag.running = false;
  }

  function openDiag() {
    if (diag.panel) {
      diag.panel.remove();
      diag.panel = null;
      return;
    }
    const p = document.createElement('div');
    p.style.cssText = [
      'position:fixed', 'top:60px', 'right:16px', 'width:340px', 'z-index:2147483647',
      'background:rgba(0,0,0,.94)', 'color:#e7e9ea',
      'font:12px/1.7 ui-monospace,Consolas,Menlo,monospace',
      'border:1px solid rgba(255,255,255,.16)', 'border-radius:12px',
      'box-shadow:0 8px 32px rgba(0,0,0,.55)', 'padding:10px 12px',
    ].join(';');
    p.innerHTML = [
      '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">',
      '<b style="font:600 13px system-ui,sans-serif">X 视频下载 · 网络自检</b>' +
      '<span style="margin-left:6px;color:#8b98a5;font:11px system-ui,sans-serif">v' + VER + '</span>',
      '<span data-k="close" style="cursor:pointer;color:#8b98a5;padding:0 4px">✕</span>',
      '</div>',
      '<div data-k="body"></div>',
      '<div data-k="verdict" style="margin:8px 0 4px;font:12px/1.6 system-ui,sans-serif;color:#8b98a5"></div>',
      '<div style="display:flex;gap:8px;align-items:baseline;padding:5px 0;border-top:1px solid rgba(255,255,255,.12);font:12px system-ui,sans-serif">',
      '<span style="flex:0 0 68px;color:#e7e9ea">保存到</span>',
      '<span data-k="dirlabel" style="flex:1;color:#8b98a5;word-break:break-all">浏览器默认目录</span>',
      '<span data-k="dirgrant" style="cursor:pointer;color:#ffd400;display:none">授权</span>',
      '<span data-k="dirpick" style="cursor:pointer;color:#1d9bf0">选择</span>',
      '<span data-k="dirclear" style="cursor:pointer;color:#8b98a5">重置</span>',
      '</div>',
      '<div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap">',
      '<span data-k="rerun" style="cursor:pointer;color:#1d9bf0">重新测试</span>',
      '<span data-k="copy" style="cursor:pointer;color:#1d9bf0">复制报告</span>',
      '<span data-k="copylink" style="cursor:pointer;color:#1d9bf0">复制直链</span>',
      '<span data-k="clear" style="cursor:pointer;color:#8b98a5">清空缓存</span>',
      '</div>',
      '<div data-k="touchhint" style="display:none;margin-top:6px;font:11px/1.5 system-ui,sans-serif;color:#8b98a5">触屏：长按视频上的 ⬇ 可再次打开本面板</div>',
    ].join('');
    document.body.appendChild(p);
    diag.panel = p;

    p.querySelector('[data-k="close"]').onclick = () => { p.remove(); diag.panel = null; };
    p.querySelector('[data-k="rerun"]').onclick = () => runDiag();
    p.querySelector('[data-k="copy"]').onclick = () => {
      const txt = 'X视频下载自检 v' + VER + ' ' + new Date().toISOString() + '\n' +
        diag.lines.join('\n') +
        '\n--- paths ---\n' + JSON.stringify(stats.paths) +
        '\n--- trace ---\n' + trace.join('\n');
      try { GM_setClipboard(txt, 'text'); } catch (_) { try { navigator.clipboard.writeText(txt); } catch (__) {} }
      toast('报告已复制');
    };
    p.querySelector('[data-k="clear"]').onclick = () => {
      byTweet.clear();
      stats.payloads = 0;
      stats.hits = 0;
      scanInlineScripts();
      toast('已清空缓存并重扫内嵌数据');
      runDiag();
    };
    p.querySelector('[data-k="dirpick"]').onclick = () => chooseDir();
    p.querySelector('[data-k="dirclear"]').onclick = () => clearDir();
    p.querySelector('[data-k="dirgrant"]').onclick = () => grantDir();
    p.querySelector('[data-k="copylink"]').onclick = () => {
      const u = firstMp4Url();
      if (!u) { toast('还没抓到视频链接，先打开一条带视频的推文', 5000); return; }
      try { GM_setClipboard(u, 'text'); } catch (_) { try { navigator.clipboard.writeText(u); } catch (__) {} }
      toast('最近一条的直链已复制\n可粘到下载器（1DM / ADM / aria2）里接管', 6000);
    };

    const hint = p.querySelector('[data-k="touchhint"]');
    if (hint && matchMedia('(pointer: coarse)').matches) hint.style.display = 'block';

    refreshDirLabel();
    runDiag();
  }

  document.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && (e.code === 'KeyD' || e.key === 'D' || e.key === 'd')) {
      e.preventDefault();
      openDiag();
    }
  }, true);

  /* ================= 注入 ================= */

  const BTN_CSS = [
    'position:absolute', 'top:8px', 'left:8px', 'z-index:5',
    'width:34px', 'height:34px', 'border-radius:50%', 'border:none',
    'background:rgba(0,0,0,.62)', 'color:#fff', 'font:16px/34px system-ui,sans-serif',
    'text-align:center', 'cursor:pointer', 'padding:0',
    'backdrop-filter:blur(4px)', 'transition:background .15s',
  ].join(';');

  // 找播放器容器：优先官方 data-testid；同时兜住"X 改了 testid"的情况——
  // 只要页面上有 <video>，就一定能挂上按钮，这是整个产品唯一的入口。
  function playerTargets() {
    const out = [];
    const seen = new Set();

    for (const c of document.querySelectorAll('[data-testid="videoPlayer"], [data-testid="videoComponent"]')) {
      const v = c.querySelector('video');
      if (v) seen.add(v);
      out.push({ c, v });
    }
    for (const v of document.querySelectorAll('video')) {
      if (seen.has(v)) continue;
      const c = v.closest('[data-testid="videoComponent"], [data-testid="videoPlayer"]') ||
        v.parentElement;
      if (c) out.push({ c, v });
    }
    return out;
  }

  function inject() {
    const targets = playerTargets();
    for (const { c: player } of targets) {
      if (player.dataset.xvdDone === '1') continue;
      // 只挂在推文里的视频上，避免给广告/推荐位加按钮
      if (!tweetIdOf(player)) continue;
      player.dataset.xvdDone = '1';
      if (getComputedStyle(player).position === 'static') player.style.position = 'relative';

      const btn = document.createElement('button');
      btn.textContent = '⬇';
      btn.dataset.xvdBtn = '1';
      btn.title = '下载视频（最高码率 mp4）· Shift+点击只复制直链 · 长按打开自检';
      btn.style.cssText = BTN_CSS;

      // 触屏没有 Shift / Alt+Shift+D，用长按开面板（600ms）
      let pressTimer = null;
      let longPressed = false;
      const clearPress = () => { clearTimeout(pressTimer); pressTimer = null; };

      btn.addEventListener('pointerdown', (ev) => {
        longPressed = false;
        clearPress();
        pressTimer = setTimeout(() => {
          longPressed = true;
          pressTimer = null;
          openDiag();
        }, 600);
        void ev;
      });
      btn.addEventListener('pointerup', clearPress);
      btn.addEventListener('pointercancel', clearPress);
      btn.addEventListener('pointerleave', clearPress);

      btn.addEventListener('click', (e) => {
        if (longPressed) {          // 长按已经开了面板，这次点击吞掉
          longPressed = false;
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        onClick(e, btn);
      });
      btn.addEventListener('mousedown', (e) => e.stopPropagation());
      btn.addEventListener('mouseenter', () => { if (!btn.disabled) btn.style.background = 'rgba(29,155,240,.85)'; });
      btn.addEventListener('mouseleave', () => { btn.style.background = 'rgba(0,0,0,.62)'; });
      player.appendChild(btn);

      // 切页/回到同一条推文时，把新按钮接到正在跑的任务上，继续显示进度
      const tid = tweetIdOf(btn);
      if (tid) {
        const t = findTaskByTweet(tid);
        if (t) {
          t.btn = btn;
          btn.dataset.xvdKey = t.key;
          btn.textContent = t.text;
          btn.disabled = true;
          btn.title = '正在下载，点击查看进度';
        }
      }
    }
  }

  // 触屏首次访问给一次"长按开面板"的提示，免得永远找不到入口
  function maybeShowTouchTip() {
    if (!IS_TOUCH) return;
    try { if (localStorage.getItem('xvdTouchTip') === '1') return; } catch (_) {}

    let tries = 0;
    const timer = setInterval(() => {
      tries++;
      if (document.querySelector('[data-xvd-btn="1"]')) {
        clearInterval(timer);
        toast('长按视频左上角的 ⬇ 可打开自检面板\n（桌面版是 Alt+Shift+D）', 9000);
        try { localStorage.setItem('xvdTouchTip', '1'); } catch (_) {}
      } else if (tries > 20) {
        clearInterval(timer);
      }
    }, 2000);
  }

  // 详情页预取：进页面就把这条推文的地址备好（3KB JSON），点下载时无需等待
  const prefetched = new Set();
  let lastHref = location.href;

  function maybePrefetch() {
    const id = pageTweetId();
    if (!id || byTweet.get(id) || prefetched.has(id)) return;
    prefetched.add(id);
    setTimeout(async () => {
      if (byTweet.get(id)) return;
      if (document.visibilityState !== 'visible') return;
      tr('prefetch start ' + id);
      try {
        const vs = await viaSyndication(id);
        if (vs && vs.length) {
          registerGroup(id, vs, 'syndication-prefetch');
          tr('prefetch ok ' + vs.length + ' variants');
        } else {
          tr('prefetch empty');
        }
      } catch (err) {
        tr('prefetch failed ' + ((err && err.name) || '?'));
      }
    }, 900);
  }

  function boot() {
    ensureAnimStyles();
    inject();
    setInterval(inject, 1000);
    setInterval(updateHud, 400);
    maybePrefetch();
    setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        maybePrefetch();
      }
    }, 1000);
    new MutationObserver(() => inject()).observe(document.body, { childList: true, subtree: true });
    [0, 400, 1200, 3000].forEach((d) => setTimeout(() => {
      const before = stats.hits;
      scanInlineScripts();
      if (stats.hits !== before) tr('boot scan@' + d + 'ms hits+' + (stats.hits - before));
    }, d));
    setTimeout(() => log('boot done, tweets:', byTweet.size), 1500);
    maybeShowTouchTip();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
