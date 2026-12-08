'use strict';

/* ------------------------------------------------------------------ */
/* state + refs                                                        */
/* ------------------------------------------------------------------ */
const $ = (s) => document.querySelector(s);
const audio = $('#audio');
const tracks = new Map();          // token -> payload
let queue = [];                    // ordered tokens (play order)
let currentToken = null;
let searchES = null;
let sources = [];
const emptySources = new Map();    // label -> reason (for the "0 结果" explanation)
const SUPPORTED_LABELS = {};       // source id -> human label
let quality = 'hi';                // hi | mid | low — dropped automatically on a slow link

/* ------------------------------------------------------------------ */
/* local persistence (survives refresh / reopening the PWA)            */
/* ------------------------------------------------------------------ */
const LS_SOURCES = 'musicdl.sources';
const LS_HISTORY = 'musicdl.history';
const LS_QUALITY = 'musicdl.quality';
const HISTORY_MAX = 12;

function lsGet(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function lsSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode or quota exhausted — selection just won't persist */
  }
}

function savedSelection() {
  const v = lsGet(LS_SOURCES, null);
  return Array.isArray(v) ? v.filter(x => typeof x === 'string') : null;
}

function saveSelection() {
  lsSet(LS_SOURCES, activeSources());
}

function loadQuality() {
  const v = lsGet(LS_QUALITY, null);
  if (v === 'hi' || v === 'mid' || v === 'low') quality = v;
}

function saveQuality(q) {
  quality = q;
  lsSet(LS_QUALITY, q);
}

/* ------------------------------------------------------------------ */
/* sources / chips                                                     */
/* ------------------------------------------------------------------ */
async function loadSources() {
  sources = await fetch('/api/sources').then(r => r.json());
  const wrap = $('#chips');
  wrap.innerHTML = '';

  // restore the previous selection; fall back to the server defaults on first
  // visit, or when every saved id has disappeared from the source list
  const saved = savedSelection();
  const valid = saved ? saved.filter(id => sources.some(s => s.id === id)) : null;
  const useSaved = Boolean(valid && valid.length);

  sources.forEach(src => {
    SUPPORTED_LABELS[src.id] = src.label;
    const chip = document.createElement('button');
    chip.type = 'button';
    const broken = src.tier === 'broken';
    const on = useSaved ? valid.includes(src.id) : src.default;
    chip.className = 'chip' + (on ? ' on' : '') + (broken ? ' broken' : '');
    chip.dataset.id = src.id;
    chip.dataset.tier = src.tier || 'ok';
    chip.title = broken
      ? `${src.label}：上游接口当前无响应，搜索会返回 0 条`
      : (src.tier === 'ok' ? `${src.label}：逐条解析较慢，可能要等 30-70 秒` : src.label);
    chip.innerHTML = `<span class="dot"></span>${src.label}`;
    chip.onclick = () => {
      chip.classList.toggle('on');
      if (!document.querySelectorAll('.chip.on').length) chip.classList.add('on');
      saveSelection();
    };
    wrap.appendChild(chip);
  });
}
function activeSources() {
  return [...document.querySelectorAll('.chip.on')].map(c => c.dataset.id);
}

/* ------------------------------------------------------------------ */
/* search history                                                      */
/* ------------------------------------------------------------------ */
function historyLoad() {
  const v = lsGet(LS_HISTORY, []);
  return Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.trim()) : [];
}

function historyAdd(q) {
  q = (q || '').trim();
  if (!q) return;
  const list = historyLoad().filter(x => x !== q);
  list.unshift(q);
  lsSet(LS_HISTORY, list.slice(0, HISTORY_MAX));
}

function historyRemove(q) {
  lsSet(LS_HISTORY, historyLoad().filter(x => x !== q));
}

function renderHistory() {
  const panel = $('#historyPanel');
  const list = $('#historyList');
  if (!panel || !list) return;
  const items = historyLoad();
  if (!items.length) {
    hideHistory();
    return;
  }
  list.innerHTML = '';
  items.forEach(q => {
    const li = document.createElement('li');
    li.className = 'history-item';
    li.innerHTML = `
      <button type="button" class="hi-main">
        <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
          <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/>
          <path d="M12 7v5l3 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
        </svg>
        <span></span>
      </button>
      <button type="button" class="hi-del" title="删除这条" aria-label="删除">✕</button>`;
    li.querySelector('.hi-main span').textContent = q;
    li.querySelector('.hi-main').onclick = () => {
      $('#searchInput').value = q;
      hideHistory();
      runSearch();
    };
    li.querySelector('.hi-del').onclick = (e) => {
      e.stopPropagation();
      historyRemove(q);
      renderHistory();
    };
    list.appendChild(li);
  });
  panel.hidden = false;
}

function hideHistory() {
  const p = $('#historyPanel');
  if (p) p.hidden = true;
}

/* The panel opens only from the clock button (or a click on an empty search
   box). Auto-opening on focus made the whole page dim right when the user was
   about to type, which looked like the UI had broken. */
$('#searchInput').addEventListener('click', () => {
  const hasText = $('#searchInput').value.trim().length > 0;
  if (!hasText && historyLoad().length) renderHistory();
});

/* hide when clicking anywhere outside the search area */
document.addEventListener('click', (e) => {
  if (!e.target.closest('.search') && !e.target.closest('.history')) hideHistory();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') hideHistory();
});

/* explicit toggle button so the feature is discoverable on touch devices */
const hToggle = $('#historyToggle');
if (hToggle) {
  hToggle.onclick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    const p = $('#historyPanel');
    if (p && !p.hidden) hideHistory();
    else if (historyLoad().length) renderHistory();
    else toast('还没有搜索历史');
  };
}

/* keep clicks inside the history panel from submitting the form */
const hPanel = $('#historyPanel');
if (hPanel) {
  hPanel.addEventListener('click', (e) => e.stopPropagation());
}

const hClear = $('#historyClear');
if (hClear) {
  hClear.onclick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    lsSet(LS_HISTORY, []);
    renderHistory();
    hideHistory();
  };
}

/* ------------------------------------------------------------------ */
/* search (paged SSE stream)                                           */
/* ------------------------------------------------------------------ */
$('#searchForm').addEventListener('submit', (e) => { e.preventDefault(); runSearch(); });

/* How many rows does one screen hold? Sized so the first fetch fills the
   visible list — no endless spinner, no wasted resolution work. */
function rowsPerScreen() {
  const wrap = $('.results-wrap');
  const h = (wrap && wrap.clientHeight) || window.innerHeight * 0.7;
  const rowH = window.matchMedia('(max-width: 860px)').matches ? 74 : 62;
  const n = Math.ceil(h / rowH) + 2;      // +2 so the list visibly overflows
  return Math.max(6, Math.min(30, n));
}

let searchQuery = '';       // keyword of the current result list
let searchOffset = 0;       // unique tracks already fetched (= page cursor)
let searchHasMore = false;
let loadingPage = false;
const seenFp = new Set();   // server offsets shift between calls; dedup by content

function runSearch() {
  const q = $('#searchInput').value.trim();
  if (!q) return;
  if (searchES) { searchES.close(); searchES = null; }

  historyAdd(q);
  hideHistory();
  $('#searchInput').blur();

  tracks.clear(); queue = [];
  seenFp.clear();
  $('#results').innerHTML = '';
  const oldLm = $('#loadMore');
  if (oldLm) oldLm.remove();
  $('#placeholder').hidden = true;
  $('#resultsHead').hidden = false;
  $('#searchBtn').disabled = true;
  emptySources.clear();

  searchQuery = q;
  searchOffset = 0;
  searchHasMore = false;
  loadPage(true);
}

/* Fetch one page. `reset` starts a new keyword (clears status bookkeeping). */
function loadPage(reset) {
  if (loadingPage) return;
  loadingPage = true;
    const limit = rowsPerScreen();
    const srcs = activeSources();
    const pending = new Set(srcs);
    let count = 0;
    let received = 0;          // tracks the server sent, duplicates included
    let finished = false;

  setStatus(true, reset ? '搜索中…' : '加载更多…');

  const url = `/api/search?q=${encodeURIComponent(searchQuery)}`
            + `&sources=${srcs.join(',')}`
            + `&limit=${limit}`
            // Offset paging is unreliable here: musicdl reorders results between
            // identical searches. Exclude everything already on screen instead.
            + `&offset=0`
            + (seenFp.size
                ? `&exclude=${encodeURIComponent([...seenFp].join('\x1f'))}`
                : '');
  const es = new EventSource(url);
  searchES = es;

  es.addEventListener('result', (ev) => {
    const t = JSON.parse(ev.data);
    received++;
    // skip anything already on screen; musicdl's result order is not stable
    // between calls, so an offset page can repeat entries
    if (t.fp && seenFp.has(t.fp)) return;
    if (t.fp) seenFp.add(t.fp);
    tracks.set(t.token, t);
    queue.push(t.token);
    addRow(t);
    count++;
    setStatus(true, `已找到 ${searchOffset + count} 首…`);
  });
  es.addEventListener('source_start', () => {});
  es.addEventListener('source_done', (ev) => {
    const d = JSON.parse(ev.data);
    pending.delete(d.source);
    if (!d.count) {
      const label = (SUPPORTED_LABELS[d.source] || d.source);
      if (d.error) emptySources.set(label, d.error);
      else if (d.timed_out) emptySources.set(label, '超时');
      else emptySources.set(label, '无结果');
    }
  });
  es.addEventListener('source_error', (ev) => {
    const d = JSON.parse(ev.data);
    pending.delete(d.source);
    emptySources.set(SUPPORTED_LABELS[d.source] || d.source, d.message || '请求失败');
  });
  es.addEventListener('done', (ev) => {
    finished = true;
    es.close(); searchES = null;
    loadingPage = false;
    $('#searchBtn').disabled = false;

    let hasMore = false;
    try { hasMore = Boolean(JSON.parse(ev.data).has_more); } catch {}
    // Advance the cursor by what the server actually sent, not by what survived
    // dedup; otherwise an all-duplicate page would pin the cursor and loop.
    searchOffset += Math.max(received, count);
    searchHasMore = hasMore;
    updateLoadMore();

    if (searchOffset === 0) {
      $('#resultsHead').hidden = true;
      $('#placeholder').hidden = false;
      $('#placeholder').querySelector('h2').textContent = '没有找到结果';
      const why = [...emptySources.entries()]
        .map(([k, v]) => `${k}: ${v}`).join('；');
      $('#placeholder').querySelector('p').textContent = why
        ? `启用的源都没返回可用结果 —— ${why}。换个关键词，或在上方启用更多音乐源。`
        : '换个关键词，或在上方启用更多音乐源。';
      setStatus(false, '');
    } else {
      setStatus(false, hasMore ? `共 ${searchOffset} 首 · 下滑加载更多`
                               : `共 ${searchOffset} 首`);
    }
  });
  es.onerror = () => {
    if (finished) return;
    es.close(); searchES = null;
    loadingPage = false;
    $('#searchBtn').disabled = false;
    setStatus(false, searchOffset ? `共 ${searchOffset} 首` : '');
    if (searchOffset === 0) toast('搜索连接中断，请重试');
  };
}

/* infinite scroll: fetch the next page when the list approaches the bottom */
const resultsWrap = $('.results-wrap');
if (resultsWrap) {
  resultsWrap.addEventListener('scroll', () => {
    if (!searchHasMore || loadingPage) return;
    const gap = resultsWrap.scrollHeight - resultsWrap.scrollTop - resultsWrap.clientHeight;
    if (gap < 240) loadPage(false);      // within ~3 rows of the bottom
  }, { passive: true });
}

function updateLoadMore() {
  const wrap = $('.results-wrap');
  let el = $('#loadMore');
  if (!el) {
    el = document.createElement('div');
    el.id = 'loadMore';
    el.className = 'load-more';
    wrap.appendChild(el);
  }
  if (loadingPage && searchOffset > 0) {
    el.innerHTML = '<span class="spin"></span>正在加载…';
    el.hidden = false;
  } else if (searchHasMore) {
    el.innerHTML = '<button type="button" id="loadMoreBtn">加载更多</button>';
    el.hidden = false;
    const b = $('#loadMoreBtn');
    if (b) b.onclick = () => loadPage(false);
  } else if (searchOffset > 0) {
    el.innerHTML = '<span class="lm-end">— 到底了 —</span>';
    el.hidden = false;
  } else {
    el.hidden = true;
  }
}

function setStatus(busy, text) {
  const el = $('#searchStatus');
  el.innerHTML = (busy ? '<span class="spin"></span>' : '') + (text || '');
}

/* ------------------------------------------------------------------ */
/* result rows                                                         */
/* ------------------------------------------------------------------ */
function addRow(t) {
  const li = document.createElement('li');
  li.className = 'row';
  li.dataset.token = t.token;
  const cover = t.cover_url
    ? `<img src="/api/cover/${t.token}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'"><span class="ph" style="display:none">♪</span>`
    : `<span class="ph">♪</span>`;
  li.innerHTML = `
    <div class="r-cover">
      ${cover}
      <span class="eq"><i></i><i></i><i></i></span>
    </div>
    <div class="r-title">
      <div class="name">${esc(t.song_name)}</div>
      <div class="artist">${esc(t.singers)}</div>
    </div>
    <div class="r-album">${esc(t.album) || '—'}</div>
    <div class="r-dur">${esc(t.duration) || '—'}</div>
    <div class="r-size ${t.lossless ? 'lossless' : ''}">${esc(t.file_size) || '—'}</div>
    <div class="r-src"><span class="tag">${esc(t.source)}</span></div>
    <div class="r-act">
      <button class="a-play" title="播放">${ICON_PLAY}</button>
      <button class="a-dl" title="下载">${ICON_DL}</button>
    </div>`;
  li.querySelector('.a-play').onclick = (e) => { e.stopPropagation(); play(t.token); };
  li.querySelector('.a-dl').onclick = (e) => { e.stopPropagation(); startDownload(t.token, e.currentTarget); };

  // Double-tap plays or pauses. PointerEvent fires for mouse AND touch, so
  // this covers desktop too. IMPORTANT: do NOT also bind the native
  // `dblclick` — mobile browsers synthesize it ~80 ms after the second tap,
  // which fired play() a second time and un-paused what we just paused.
  li.addEventListener('pointerup', (e) => {
    if (e.target.closest('.r-act')) return;      // buttons handle their own taps
    if (e.pointerType === 'mouse' && e.button !== 0) return;  // main button only
    const now = Date.now();
    const prev = li._lastTap || 0;
    li._lastTap = now;
    if (now - prev < DBL_TAP_MS) {
      li._lastTap = 0;
      e.preventDefault();
      play(t.token);
    }
  });
  $('#results').appendChild(li);
}

const ICON_PLAY = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>`;
const ICON_DL = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 3v10m0 0l-4-4m4 4l4-4M5 19h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const esc = (s) => (s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const DBL_TAP_MS = 300;   // two taps closer than this count as a double-tap

/* ------------------------------------------------------------------ */
/* playback + Web Audio visualizer                                     */
/* ------------------------------------------------------------------ */
let audioCtx = null, analyser = null, srcNode = null, vizData = null, vizRAF = null;

function ensureAudioGraph() {
  if (audioCtx) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  audioCtx = new AC();
  srcNode = audioCtx.createMediaElementSource(audio);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 128;
  analyser.smoothingTimeConstant = 0.8;
  srcNode.connect(analyser);
  analyser.connect(audioCtx.destination);
  vizData = new Uint8Array(analyser.frequencyBinCount);
  drawViz();
}

function play(token) {
  const t = tracks.get(token);
  if (!t) return;

  // Already the current track: this is a play/pause toggle, not a reload.
  // Re-fetching would restart from 0:00 and re-buffer for no reason.
  if (token === currentToken && audio.src) {
    if (audio.paused) {
      if (audioCtx?.state === 'suspended') audioCtx.resume();
      audio.play().catch(() => onPlaybackFail(token, quality, audio.currentTime));
    } else {
      audio.pause();
    }
    return;
  }

  currentToken = token;
  ensureAudioGraph();
  if (audioCtx.state === 'suspended') audioCtx.resume();

  // now-playing meta
  $('#player').dataset.empty = 'false';
  $('#npTitle').textContent = t.song_name;
  $('#npArtist').textContent = t.singers;
  const cv = $('#npCover');
  cv.innerHTML = `<div class="np-cover-fallback">♪</div>`;
  if (t.cover_url) {
    const img = new Image();
    img.onload = () => { cv.innerHTML = ''; cv.appendChild(img); };
    img.src = `/api/cover/${token}`;
  }

  // clear the previous row's playing state (and its pause glyph)
  document.querySelectorAll('.row.playing').forEach(r => {
    r.classList.remove('playing');
    const b = r.querySelector('.a-play');
    if (b) {
      b.classList.remove('is-playing');
      b.title = '播放';
      b.innerHTML = ICON_PLAY;
    }
  });
  const row = document.querySelector(`.row[data-token="${token}"]`);
  if (row) row.classList.add('playing');

  // Start buffering AFTER the UI updates, so the row reacts instantly even on a
  // slow link. Kept at the end on purpose.
  startPlayback(token, quality);

  loadLyrics(token);
}

/* ------------------------------------------------------------------ */
/* playback                                                            */
/* ------------------------------------------------------------------ */
let currentObjectUrl = null;

function streamUrl(token, q) { return `/api/stream/${token}?q=${q}`; }

async function startPlayback(token, q, keepTime = 0, autoplay = true) {
  // Point <audio> straight at the streaming endpoint. It Range-requests as it
  // plays, so the whole track is available and `ended` only fires at the real
  // end. (An earlier build fed the element a 512 KB Blob snapshot; playback
  // past the snapshot fired a premature `ended` and skipped the song.)
  audio.src = streamUrl(token, q);
  if (keepTime > 0) {
    audio.addEventListener('loadedmetadata', function once() {
      audio.removeEventListener('loadedmetadata', once);
      try { audio.currentTime = keepTime; } catch {}
    });
  }
  const p = audio.play();
  if (p) {
    p.catch(() => {
      // decode/start failed: try a lower bitrate before giving up
      if (q !== 'low') {
        toast('网络偏慢，切到 64k 音质…');
        saveQuality('low');
        const sel = $('#qualitySelect');
        if (sel) sel.value = 'low';
        startPlayback(token, 'low', keepTime);
      } else {
        toast('无法播放该曲目，可以试试下载');
      }
    });
  }
}

function step(dir) {
  if (!currentToken) return;
  const i = queue.indexOf(currentToken);
  const next = queue[i + dir];
  if (next) play(next);
}

$('#playBtn').onclick = () => {
  if (!currentToken) { if (queue.length) play(queue[0]); return; }
  if (audio.paused) { if (audioCtx?.state === 'suspended') audioCtx.resume(); audio.play(); }
  else audio.pause();
};
$('#prevBtn').onclick = () => step(-1);
$('#nextBtn').onclick = () => step(1);

/* quality switch: reload the current track at the new bitrate, keeping time */
loadQuality();
const qSel = $('#qualitySelect');
if (qSel) {
  qSel.value = quality;
  qSel.onchange = () => {
    saveQuality(qSel.value);
    if (!currentToken) return;
    startPlayback(currentToken, quality, audio.currentTime, !audio.paused);
    toast(`音质：${qSel.options[qSel.selectedIndex].text}`);
  };
}
audio.addEventListener('ended', () => step(1));
audio.addEventListener('play', () => syncPlayIcon(true));
audio.addEventListener('pause', () => syncPlayIcon(false));

function syncPlayIcon(playing) {
  $('.ic-play').style.display = playing ? 'none' : 'block';
  $('.ic-pause').style.display = playing ? 'block' : 'none';
  // reflect state on the active row's button, so tapping it reads as pause
  document.querySelectorAll('.row.playing .a-play').forEach(btn => {
    btn.classList.toggle('is-playing', playing);
    btn.title = playing ? '暂停' : '播放';
    btn.innerHTML = playing
      ? `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M7 5h4v14H7zM13 5h4v14h-4z" fill="currentColor"/></svg>`
      : ICON_PLAY;
  });
}

/* time + seek */
audio.addEventListener('loadedmetadata', () => { $('#durTime').textContent = fmt(audio.duration); });
audio.addEventListener('timeupdate', () => {
  const d = audio.duration || 0, c = audio.currentTime || 0;
  $('#curTime').textContent = fmt(c);
  const p = d ? (c / d) * 100 : 0;
  $('#seekFill').style.width = p + '%';
  $('#seekKnob').style.left = p + '%';
  syncLyric(c);
  // mirror into the full-screen page while it is open
  if (fullpage.classList.contains('open')) {
    $('#fpCur').textContent = fmt(c);
    $('#fpDur').textContent = fmt(d);
    $('#fpSeekFill').style.width = p + '%';
    $('#fpSeekKnob').style.left = p + '%';
    // while the user is browsing the lyrics, their finger owns the highlight —
    // the playback-driven sync must not fight it and clear the row under the
    // bubble
    if (!fpUserScrolling) fpSyncLyric(c);
  }
});
function fmt(s) { if (!isFinite(s)) return '0:00'; s = Math.floor(s); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }

dragControl($('#seekTrack'), (ratio) => { if (audio.duration) audio.currentTime = ratio * audio.duration; });
const volFill = $('#volFill');
audio.volume = 0.75;
dragControl($('#volTrack'), (ratio) => { audio.volume = ratio; volFill.style.width = (ratio * 100) + '%'; });

function dragControl(track, onSet) {
  const handle = (e) => {
    const rect = track.getBoundingClientRect();
    const x = (e.touches ? e.touches[0].clientX : e.clientX) - rect.left;
    onSet(Math.min(1, Math.max(0, x / rect.width)));
  };
  let dragging = false;
  const down = (e) => { dragging = true; handle(e); e.preventDefault(); };
  track.addEventListener('mousedown', down);
  track.addEventListener('touchstart', down, { passive: false });
  window.addEventListener('mousemove', (e) => dragging && handle(e));
  window.addEventListener('touchmove', (e) => dragging && handle(e), { passive: false });
  window.addEventListener('mouseup', () => dragging = false);
  window.addEventListener('touchend', () => dragging = false);
}

/* visualizer */
function drawViz() {
  const canvas = $('#viz'), ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.width = 220 * dpr, H = canvas.height = 44 * dpr;
  const render = () => {
    vizRAF = requestAnimationFrame(render);
    ctx.clearRect(0, 0, W, H);
    const bars = 40;
    let data;
    if (analyser && !audio.paused) { analyser.getByteFrequencyData(vizData); data = vizData; }
    const grad = ctx.createLinearGradient(0, 0, W, 0);
    grad.addColorStop(0, '#FFB46B'); grad.addColorStop(1, '#FF6B9D');
    ctx.fillStyle = grad;
    const gap = 2 * dpr, bw = (W - gap * (bars - 1)) / bars;
    for (let i = 0; i < bars; i++) {
      let v;
      if (data) { v = (data[Math.floor(i * data.length / bars)] / 255); }
      else { v = 0.06 + 0.04 * Math.abs(Math.sin(Date.now() / 600 + i)); }
      const bh = Math.max(2 * dpr, v * H);
      const x = i * (bw + gap), y = (H - bh) / 2;
      const r = Math.min(bw / 2, 2 * dpr);
      roundRect(ctx, x, y, bw, bh, r); ctx.fill();
    }
  };
  render();
}
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* ------------------------------------------------------------------ */
/* lyrics (synced LRC)                                                 */
/* ------------------------------------------------------------------ */
let lyricLines = [];   // {t, text}
let lyricActive = -1;

async function loadLyrics(token) {
  lyricLines = []; lyricActive = -1;
  const scroll = $('#lyricsScroll');
  scroll.innerHTML = '<div class="empty">加载歌词…</div>';
  try {
    const { lyric } = await fetch(`/api/lyric/${token}`).then(r => r.json());
    lyricLines = parseLRC(lyric);
    if (!lyricLines.length) { scroll.innerHTML = '<div class="empty">暂无歌词</div>'; return; }
    scroll.innerHTML = '';
    lyricLines.forEach((l, i) => {
      const d = document.createElement('div');
      d.className = 'lr'; d.dataset.i = i; d.textContent = l.text;
      d.onclick = () => { if (audio.duration) audio.currentTime = l.t; };
      scroll.appendChild(d);
    });
  } catch { scroll.innerHTML = '<div class="empty">暂无歌词</div>'; }
}
function parseLRC(text) {
  if (!text) return [];
  const out = [];
  for (const line of text.split('\n')) {
    const times = [...line.matchAll(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    const content = line.replace(/\[[^\]]*\]/g, '').trim();
    if (!content) continue;
    for (const m of times) {
      const t = (+m[1]) * 60 + (+m[2]) + (m[3] ? (+('0.' + m[3])) : 0);
      out.push({ t, text: content });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}
function syncLyric(c) {
  if (!lyricLines.length) {
    const nl = $('#fpNowline');
    if (nl) { nl.textContent = '暂无歌词'; nl.classList.remove('on'); }
    return;
  }
  let idx = -1;
  for (let i = 0; i < lyricLines.length; i++) { if (lyricLines[i].t <= c + 0.2) idx = i; else break; }
  if (idx === lyricActive) return;
  lyricActive = idx;
  const scroll = $('#lyricsScroll');
  scroll.querySelectorAll('.lr.active').forEach(e => e.classList.remove('active'));
  const el = scroll.querySelector(`.lr[data-i="${idx}"]`);
  if (el) {
    el.classList.add('active');
    if ($('#lyricsPanel').classList.contains('open')) {
      const top = el.offsetTop - scroll.clientHeight / 2 + el.clientHeight / 2;
      scroll.scrollTo({ top, behavior: 'smooth' });
    }
  }
  // one-line lyric on the cover page
  const nl = $('#fpNowline');
  if (nl) {
    const line = lyricLines[idx >= 0 ? idx : 0];
    nl.textContent = idx >= 0 ? line.text : '';
    nl.classList.toggle('on', idx >= 0);
  }
}
$('#lyricsToggle').onclick = () => {
  const p = $('#lyricsPanel');
  p.classList.toggle('open');
  $('#lyricsToggle').classList.toggle('on', p.classList.contains('open'));
  if (p.classList.contains('open')) $('#dlDrawer').classList.remove('open');
};
$('#lyricsClose').onclick = () => { $('#lyricsPanel').classList.remove('open'); $('#lyricsToggle').classList.remove('on'); };

/* ------------------------------------------------------------------ */
/* full-screen now-playing page                                        */
/* ------------------------------------------------------------------ */
const fullpage = $('#fullpage');

function openFullpage() {
  if (!currentToken) { toast('先播放一首歌'); return; }
  syncFullpage();
  fullpage.hidden = false;
  // next frame so the transition from translateY(100%) actually runs
  requestAnimationFrame(() => requestAnimationFrame(() => {
    fullpage.classList.add('open');
  }));
}

function closeFullpage() {
  fullpage.classList.remove('open');
  setTimeout(() => { if (!fullpage.classList.contains('open')) fullpage.hidden = true; }, 450);
}

function syncFullpage() {
  const t = tracks.get(currentToken);
  if (!t) return;
  // a new track lands on the cover page so the user sees what changed
  if (fullpage.dataset.track !== currentToken) {
    fullpage.dataset.track = currentToken;
    fpGoTo(0);
  }
  $('#fpTitle').textContent = t.song_name;
  $('#fpArtist').textContent = t.singers;
  // ambient backdrop from the cover
  const bg = $('#fpBg');
  if (t.cover_url) {
    bg.style.backgroundImage = `url(/api/cover/${currentToken})`;
    const img = $('#fpCover');
    img.hidden = false;
    img.src = `/api/cover/${currentToken}`;
    img.onerror = () => { img.hidden = true; };
  } else {
    bg.style.backgroundImage = '';
    $('#fpCover').hidden = true;
  }
  // pause glyph on the big button
  const playing = !audio.paused;
  $('#fpPlay .ic-play').style.display = playing ? 'none' : 'block';
  $('#fpPlay .ic-pause').style.display = playing ? 'block' : 'none';
  // vinyl spins only while audio plays; pause freezes it in place
  fullpage.classList.toggle('playing', playing);
  // time
  $('#fpCur').textContent = fmt(audio.currentTime);
  $('#fpDur').textContent = fmt(audio.duration || 0);
  const d = audio.duration || 0, c = audio.currentTime || 0;
  const pct = d ? (c / d) * 100 : 0;
  $('#fpSeekFill').style.width = pct + '%';
  $('#fpSeekKnob').style.left = pct + '%';
  // mirror lyrics into the full page
  fpRenderLyrics();
  // lyric button state follows the mini panel
  $('#fpLyricBtn').classList.toggle('on', $('#lyricsPanel').classList.contains('open'));
}

/* big-page copy of the lyrics, rendered from the same lyricLines data */
function fpRenderLyrics() {
  const scroll = $('#fpLyricsScroll');
  if (!scroll) return;
  if (!lyricLines.length) {
    scroll.innerHTML = '<div class="fp-lyric-line">暂无歌词</div>';
    return;
  }
  if (scroll.dataset.rendered === String(currentToken)) return;   // already built
  scroll.dataset.rendered = currentToken;
  scroll.innerHTML = '';
  lyricLines.forEach((l, i) => {
    const d = document.createElement('div');
    d.className = 'fp-lyric-line'; d.dataset.i = i;
    d.innerHTML = `
      <span class="lrc-text"></span>
      <button type="button" class="lrc-play" title="从这句开始播放">
        <svg viewBox="0 0 24 24" width="12" height="12"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>
        <span class="lrc-time"></span>
      </button>`;
    d.querySelector('.lrc-text').textContent = l.text;
    d.querySelector('.lrc-time').textContent = fmt(l.t);
    // clicking the line jumps there too (the bubble is the primary affordance)
    d.onclick = () => { if (audio.duration) audio.currentTime = l.t; };
    scroll.appendChild(d);
  });
  fpUserScrolling = false;
}

/* when the user scrolls the lyrics by hand, follow-mode pauses and each visible
   line shows its play bubble (QQ Music style); resume after a few idle seconds */
let fpUserScrolling = false;
let fpIdleTimer = null;
let fpBrowseIdx = -1;        // line currently highlighted during manual browsing

function fpMarkUserScroll() {
  fpUserScrolling = true;
  $('#fpLyricsScroll').classList.add('user-scrolling');
  clearTimeout(fpIdleTimer);
  fpIdleTimer = setTimeout(() => {
    fpUserScrolling = false;
    fpBrowseIdx = -1;
    $('#fpLyricsScroll').classList.remove('user-scrolling');
    fpSyncLyric(audio.currentTime, true);   // snap back to the playing line
  }, 3500);
}

function fpSyncLyric(c, force = false) {
  if (!lyricLines.length) return;
  const scroll = $('#fpLyricsScroll');
  if (!scroll || !fullpage.classList.contains('open') || fpPage !== 1) return;
  if (force) {
    // recompute the active index from the current playback time; lyricActive
    // can be stale after a user jump
    let idx = -1;
    for (let i = 0; i < lyricLines.length; i++) { if (lyricLines[i].t <= c + 0.2) idx = i; else break; }
    lyricActive = idx;
  }
  const el = scroll.querySelector(`.fp-lyric-line[data-i="${lyricActive}"]`);
  if (!el) {
    // no line matches yet (intro before the first lyric): pin a soft highlight
    // on the first line so the list never looks dead, but mark it as pending
    scroll.querySelectorAll('.fp-lyric-line.on').forEach(e => e.classList.remove('on'));
    const first = scroll.querySelector('.fp-lyric-line[data-i="0"]');
    if (first) first.classList.add('pending');
    return;
  }
  scroll.querySelectorAll('.fp-lyric-line.pending').forEach(e => e.classList.remove('pending'));
  scroll.querySelectorAll('.fp-lyric-line.on').forEach(e => e.classList.remove('on'));
  scroll.querySelectorAll('.fp-lyric-line.past').forEach(e => e.classList.remove('past'));
  el.classList.add('on');
  scroll.querySelectorAll('.fp-lyric-line').forEach(e => {
    const i = +e.dataset.i;
    if (i < lyricActive) e.classList.add('past');
  });
  // while the user is browsing, don't fight their scroll; otherwise follow
  if (force || !fpUserScrolling) {
    const top = el.offsetTop - scroll.clientHeight / 2 + el.clientHeight / 2;
    scroll.scrollTo({ top, behavior: 'smooth' });
  }
}

$('#npCover').onclick = openFullpage;
$('#fpDown').onclick = closeFullpage;

/* full-page controls mirror the mini player */
$('#fpPlay').onclick = () => $('#playBtn').click();
$('#fpPrev').onclick = () => $('#prevBtn').click();
$('#fpNext').onclick = () => $('#nextBtn').click();

$('#fpLyricBtn').onclick = () => fpGoTo(1);   // 词 button flips to the lyrics page

/* lyrics page: user scroll shows per-line play bubbles; tapping one seeks there.
   While browsing, the highlight and its bubble follow the line closest to the
   viewport center, so they travel with the finger instead of staying put. */
(() => {
  const scroll = $('#fpLyricsScroll');
  let t0 = 0, y0 = 0;

  scroll.addEventListener('scroll', () => {
    if (fpUserScrolling) {
      fpMarkUserScroll();
      fpHighlightCenterline();          // highlight moves with the finger
    }
  }, { passive: true });

  scroll.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    t0 = Date.now(); y0 = e.touches[0].clientY;
  }, { passive: true });

  scroll.addEventListener('touchmove', () => {
    if (Date.now() - t0 > 90) fpMarkUserScroll();
  }, { passive: true });

  scroll.addEventListener('click', (e) => {
    const btn = e.target.closest('.lrc-play');
    if (!btn) return;
    e.stopPropagation();
    const line = btn.closest('.fp-lyric-line');
    const i = +line.dataset.i;
    if (lyricLines[i] && audio.duration) {
      audio.currentTime = lyricLines[i].t;
      // jump out of browse mode and snap back to follow
      fpUserScrolling = false;
      clearTimeout(fpIdleTimer);
      scroll.classList.remove('user-scrolling');
      lyricActive = -1;                       // force re-highlight
      fpSyncLyric(lyricLines[i].t, true);
      toast(`从 ${fmt(lyricLines[i].t)} 开始播放`);
    }
  });
})();

/* During manual browsing, highlight whichever line sits nearest the vertical
   center of the viewport. This is what makes the highlight + its bubble scroll
   along with the finger instead of staying on the playing line. */
function fpHighlightCenterline() {
  if (fpPage !== 1 || !lyricLines.length) return;
  const scroll = $('#fpLyricsScroll');
  const mid = scroll.getBoundingClientRect().top + scroll.clientHeight / 2;
  let best = -1, bestDist = Infinity;
  for (const el of scroll.querySelectorAll('.fp-lyric-line')) {
    const r = el.getBoundingClientRect();
    const d = Math.abs((r.top + r.height / 2) - mid);
    if (d < bestDist) { bestDist = d; best = +el.dataset.i; }
  }
  if (best < 0 || best === fpBrowseIdx) return;
  fpBrowseIdx = best;
  const el = scroll.querySelector(`.fp-lyric-line[data-i="${best}"]`);
  if (!el) return;
  // add the new highlight BEFORE clearing the old one — never a frame with
  // nothing highlighted while the finger moves
  el.classList.add('on');
  scroll.querySelectorAll('.fp-lyric-line.on').forEach(e => { if (e !== el) e.classList.remove('on'); });
  scroll.querySelectorAll('.fp-lyric-line.past').forEach(e => e.classList.remove('past'));
  scroll.querySelectorAll('.fp-lyric-line').forEach(e => {
    if (+e.dataset.i < best) e.classList.add('past');
  });
}

/* ---- two-page carousel: swipe left/right between cover and lyrics ---- */
let fpPage = 0;                 // 0 = cover, 1 = lyrics
const fpTrack = $('#fpTrack');
const fpDots = [...document.querySelectorAll('#fpDots .fp-dot')];

function fpGoTo(page) {
  fpPage = Math.max(0, Math.min(1, page));
  fpTrack.style.transform = `translateX(${-fpPage * 100}%)`;
  fpDots.forEach((d, i) => d.classList.toggle('on', i === fpPage));
  if (fpPage === 1 && !lyricLines.length) {
    // entering the lyrics page before any data: reuse the mini panel's loader
    $('#lyricsToggle').click();
    $('#lyricsPanel').classList.remove('open');   // we only want the data fetch
  }
  if (fpPage === 1) fpRenderLyrics();
}

/* drag handling: horizontal swipe flips pages, vertical swipe (page 1 only)
   closes the fullpage. The cover page ignores vertical swipes so the disc
   keeps its close gesture. */
(() => {
  let x0 = null, y0 = null, t0 = 0, horizontal = null;
  const carousel = $('#fpCarousel');

  carousel.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    x0 = e.touches[0].clientX;
    y0 = e.touches[0].clientY;
    t0 = Date.now();
    horizontal = null;
  }, { passive: true });

  carousel.addEventListener('touchmove', (e) => {
    if (x0 === null || horizontal !== null && horizontal !== 'h') return;
    const dx = e.touches[0].clientX - x0;
    const dy = e.touches[0].clientY - y0;
    if (horizontal === null) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      // lyrics page scrolls vertically; horizontal drag wins only when clearly
      // more horizontal — otherwise the page's own scrolling takes over
      horizontal = Math.abs(dx) > Math.abs(dy) ? 'h' : 'v';
      if (horizontal === 'h') fpTrack.classList.add('dragging');
    }
    if (horizontal === 'h') {
      const base = -fpPage * 100;
      const pct = (dx / carousel.clientWidth) * 100;
      // rubber-band at the edges
      const atEdge = (fpPage === 0 && dx > 0) || (fpPage === 1 && dx < 0);
      fpTrack.style.transform =
        `translateX(${base + (atEdge ? pct * 0.25 : pct)}%)`;
    }
  }, { passive: true });

  const finish = (e) => {
    if (x0 === null) return;
    const dx = (e.changedTouches?.[0]?.clientX ?? x0) - x0;
    const dy = (e.changedTouches?.[0]?.clientY ?? y0) - y0;
    const dt = Date.now() - t0;
    x0 = null;
    if (horizontal === 'h') {
      fpTrack.classList.remove('dragging');
      const quick = dt < 260 && Math.abs(dx) > 42;       // flick
      const far = Math.abs(dx) > carousel.clientWidth * 0.32;
      if (quick || far) fpGoTo(fpPage + (dx < 0 ? 1 : -1));
      else fpGoTo(fpPage);                               // snap back
    } else if (horizontal === 'v' && fpPage === 0) {
      // a vertical swipe on the cover page closes the fullpage
      if (dy > 70) closeFullpage();
    } else if (horizontal === null && fpPage === 0) {
      if (dy > 70) closeFullpage();
    }
    horizontal = null;
  };
  carousel.addEventListener('touchend', finish, { passive: true });
  carousel.addEventListener('touchcancel', finish, { passive: true });
})();

/* keep the full page in sync while it is visible */
audio.addEventListener('play', () => {
  if (fullpage.classList.contains('open')) syncFullpage();
});
audio.addEventListener('pause', () => {
  if (fullpage.classList.contains('open')) syncFullpage();
});

/* seek on the full-page track */
(() => {
  const track = $('#fpSeekTrack');
  const seek = (e) => {
    if (!audio.duration) return;
    const r = track.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    audio.currentTime = ratio * audio.duration;
  };
  track.addEventListener('pointerdown', (e) => {
    seek(e);
    const move = (ev) => seek(ev);
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
})();

/* ------------------------------------------------------------------ */
/* downloads                                                           */
/* ------------------------------------------------------------------ */
let dlCount = 0;
const fab = document.createElement('button');
fab.className = 'dl-fab'; fab.title = '下载列表';
fab.innerHTML = `${ICON_DL}<span class="badge">0</span>`;
fab.onclick = () => { $('#dlDrawer').classList.toggle('open'); $('#lyricsPanel').classList.remove('open'); };
document.body.appendChild(fab);
$('#dlClose').onclick = () => $('#dlDrawer').classList.remove('open');

async function startDownload(token, btn) {
  const t = tracks.get(token);
  if (!t) return;
  if (btn) btn.classList.add('busy');
  try {
    const res = await fetch('/api/download', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    }).then(r => r.json());
    if (res.error) { toast(res.error); if (btn) btn.classList.remove('busy'); return; }
    const item = addDlItem(t);
    trackDownload(res.download_id, item, btn);
  } catch {
    toast('下载启动失败'); if (btn) btn.classList.remove('busy');
  }
}

function addDlItem(t) {
  const list = $('#dlList');
  const empty = list.querySelector('.dl-empty'); if (empty) empty.remove();
  const li = document.createElement('li');
  li.className = 'dl-item';
  li.innerHTML = `
    <div class="dl-name">${esc(t.song_name)} · ${esc(t.singers)}</div>
    <div class="dl-bar"><i></i></div>
    <div class="dl-stat"><span class="prog">准备中…</span><span class="s"></span></div>`;
  list.prepend(li);
  dlCount++; fab.classList.add('has'); fab.querySelector('.badge').textContent = dlCount;
  return li;
}

function trackDownload(id, item, btn) {
  const es = new EventSource(`/api/download/${id}/progress`);
  es.addEventListener('progress', (ev) => {
    const d = JSON.parse(ev.data);
    const bar = item.querySelector('.dl-bar i');
    const prog = item.querySelector('.prog');
    const s = item.querySelector('.s');
    if (d.status === 'error') {
      item.classList.add('error'); prog.textContent = '失败';
      s.textContent = (d.message || '').slice(0, 24);
      es.close(); if (btn) btn.classList.remove('busy'); return;
    }
    const total = d.total || 0, done = d.downloaded || 0;
    const pct = total ? Math.min(100, done / total * 100) : 0;
    bar.style.width = (total ? pct : 8) + '%';
    prog.textContent = mb(done) + (total ? ' / ' + mb(total) : '');
    if (d.status === 'downloading' && d.speed) s.textContent = mb(d.speed) + '/s';
    if (d.status === 'done') {
      item.classList.add('done');
      bar.style.width = '100%';
      prog.textContent = mb(d.total || done);
      s.textContent = '完成';
      const a = document.createElement('a');
      a.className = 'dl-save'; a.href = `/api/file/${id}`; a.textContent = '↓ 保存到本地';
      a.setAttribute('download', '');
      item.appendChild(a);
      es.close(); if (btn) btn.classList.remove('busy');
      toast('下载完成：' + (d.name || ''));
    }
  });
  es.onerror = () => { es.close(); if (btn) btn.classList.remove('busy'); };
}
function mb(b) { return (b / 1048576).toFixed(1) + 'MB'; }

/* ------------------------------------------------------------------ */
/* misc                                                                */
/* ------------------------------------------------------------------ */
let toastTimer = null;
function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return;
  if (e.code === 'Space') { e.preventDefault(); $('#playBtn').click(); }
  if (e.code === 'ArrowRight' && e.altKey) step(1);
  if (e.code === 'ArrowLeft' && e.altKey) step(-1);
});

loadSources();
