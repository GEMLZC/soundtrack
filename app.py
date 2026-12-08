'''
Function:
    A modern web-based music search / download / player powered by musicdl.

    The hard, slow part of musicdl is search: for every track it resolves the real
    audio URL (network round-trips), which is why a naive blocking call feels frozen.
    This server never blocks on that. It drives musicdl's per-result `_search` itself,
    watches the shared result list grow, and streams every track to the browser the
    instant it is resolved (Server-Sent Events). A per-source watchdog abandons any
    source that hangs, so one stuck platform can never freeze the whole UI.

Author:
    Built on top of CharlesPikachu/musicdl.
'''
import os
import re
import time
import uuid
import json
import queue
import hashlib
import threading
import traceback
import logging
import subprocess
import requests
from flask import Flask, request, Response, jsonify, make_response, send_from_directory, stream_with_context

from musicdl import musicdl
from musicdl.modules.utils.logger import LoggerHandle


# ---------------------------------------------------------------------------
# configuration
# ---------------------------------------------------------------------------
HERE = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(HERE, 'static')
DOWNLOAD_DIR = os.path.join(HERE, 'downloads')
os.makedirs(DOWNLOAD_DIR, exist_ok=True)

# Transcodes live here so a slow link (mobile data, free ngrok/natapp tunnel)
# can play audio at a bitrate it can actually sustain. Keyed by token+quality.
STREAM_CACHE_DIR = os.path.join(DOWNLOAD_DIR, '.stream-cache')
os.makedirs(STREAM_CACHE_DIR, exist_ok=True)

# quality -> (ffmpeg args, mime, approx bytes/sec) ; 'hi' = pass through original
QUALITIES = {
    'hi':  {'label': '原音质', 'mime': None,                'bps': None},
    'mid': {'label': '128k',  'mime': 'audio/mpeg',         'bps': 128000},
    'low': {'label': '64k',   'mime': 'audio/mpeg',         'bps': 64000},
}

# All sources we expose, with a measured reliability tier.
#   fast   : resolves in a couple of seconds, used by default
#   ok     : works but slower (streams a lot of per-track URL resolution)
#   broken : the upstream API is currently returning nothing; the chip stays
#            visible (so the failure is explainable) but is off by default
# Reliability was measured on 2026-12-08 by probing each client for
# '周杰伦' x3 results. Re-check with _probe_sources.py before trusting it.
SUPPORTED_SOURCES = {
    'MiguMusicClient':    {'label': '咪咕音乐',   'short': 'Migu',     'default': True,  'tier': 'fast'},
    'KuwoMusicClient':    {'label': '酷我音乐',   'short': 'Kuwo',     'default': True,  'tier': 'fast'},
    'BodianMusicClient':  {'label': '波点音乐',   'short': 'Bodian',   'default': False, 'tier': 'fast'},
    'BilibiliMusicClient':{'label': 'Bilibili',   'short': 'Bili',     'default': False, 'tier': 'fast'},
    'FiveSingMusicClient':{'label': '5SING',      'short': '5sing',    'default': False, 'tier': 'fast'},
    'QQMusicClient':      {'label': 'QQ音乐',     'short': 'QQ',       'default': False, 'tier': 'ok'},
    'NeteaseMusicClient': {'label': '网易云音乐', 'short': 'Netease',  'default': False, 'tier': 'ok'},
    'StreetVoiceMusicClient': {'label': '街声',   'short': 'SV',       'default': False, 'tier': 'fast'},
    'SodaMusicClient':    {'label': '汽水音乐',   'short': 'Soda',     'default': False, 'tier': 'broken'},
    'QianqianMusicClient':{'label': '千千音乐',   'short': 'Qianqian', 'default': False, 'tier': 'broken'},
    'KugouMusicClient':   {'label': '酷狗音乐',   'short': 'Kugou',    'default': False, 'tier': 'broken'},
}
SOURCE_ORDER = ['MiguMusicClient', 'KuwoMusicClient', 'BodianMusicClient',
                'BilibiliMusicClient', 'FiveSingMusicClient', 'QQMusicClient',
                'NeteaseMusicClient', 'StreetVoiceMusicClient',
                'SodaMusicClient', 'QianqianMusicClient', 'KugouMusicClient']

SEARCH_SIZE_PER_SOURCE = 8       # how many tracks to try to resolve per source
PER_SOURCE_TIMEOUT = 90          # seconds before a hanging source is abandoned

# A page of results is sized by the client so it fills one screen. The server
# only resolves that many tracks per source, so the first page comes back in
# about a second instead of streaming for a minute.
PAGE_SIZE_DEFAULT = 12
PAGE_SIZE_MAX = 60

RESULT_EXT_TO_MIME = {
    'mp3': 'audio/mpeg', 'flac': 'audio/flac', 'wav': 'audio/wav',
    'm4a': 'audio/mp4', 'aac': 'audio/aac', 'ape': 'audio/x-ape', 'ogg': 'audio/ogg',
}


# ---------------------------------------------------------------------------
# musicdl client manager (one MusicClient, lazily built, holds all sources)
# ---------------------------------------------------------------------------
class ClientManager:
    def __init__(self):
        self._lock = threading.Lock()
        self._mc = None

    def _build(self):
        cfg = {s: {'search_size_per_source': SEARCH_SIZE_PER_SOURCE, 'disable_print': True}
               for s in SUPPORTED_SOURCES}
        return musicdl.MusicClient(music_sources=list(SUPPORTED_SOURCES.keys()),
                                   init_music_clients_cfg=cfg)

    def client(self, source):
        with self._lock:
            if self._mc is None:
                self._mc = self._build()
        return self._mc.music_clients[source]


MANAGER = ClientManager()


# ---------------------------------------------------------------------------
# in-memory registry: token -> resolved track (so play/download need no re-search)
# ---------------------------------------------------------------------------
class TrackRegistry:
    def __init__(self):
        self._lock = threading.Lock()
        self._tracks = {}

    def add(self, song_info, source):
        token = uuid.uuid4().hex[:16]
        client = MANAGER.client(source)
        headers = dict(getattr(client, 'default_download_headers', {}) or {})
        headers.update(dict(getattr(song_info, 'default_download_headers', {}) or {}))
        cookies = dict(getattr(client, 'default_download_cookies', {}) or {})
        cookies.update(dict(getattr(song_info, 'default_download_cookies', {}) or {}))
        with self._lock:
            self._tracks[token] = {
                'song_info': song_info,
                'source': source,
                'headers': headers,
                'cookies': cookies,
            }
        return token

    def get(self, token):
        with self._lock:
            return self._tracks.get(token)


REGISTRY = TrackRegistry()


class _NullProgress:
    '''A no-op stand-in for rich.Progress so we can call musicdl's `_search`
    without rendering anything to a terminal.'''
    def add_task(self, *a, **k): return 0
    def update(self, *a, **k): pass
    def advance(self, *a, **k): pass
    def __getattr__(self, _): return lambda *a, **k: None


def _track_payload(song_info, token):
    '''Serialize a SongInfo into the minimal JSON the frontend needs.'''
    def s(v):
        return '' if v is None else str(v)
    ext = s(song_info.ext).lower().lstrip('.')
    # Stable content fingerprint. musicdl returns results in a different order
    # on every search, and its own `identifier` collides across pages, so the
    # client dedups by this instead of relying on offset alone.
    fp = _song_fingerprint(song_info)
    return {
        'token': token,
        'fp': fp,
        'source': SUPPORTED_SOURCES.get(s(song_info.source), {}).get('short', s(song_info.source)),
        'source_label': SUPPORTED_SOURCES.get(s(song_info.source), {}).get('label', s(song_info.source)),
        'song_name': s(song_info.song_name) or '未知曲目',
        'singers': s(song_info.singers) or '未知艺人',
        'album': s(song_info.album),
        'ext': ext,
        'file_size': s(song_info.file_size),
        'duration': s(song_info.duration),
        'cover_url': s(song_info.cover_url),
        'has_lyric': bool(getattr(song_info, 'lyric', None)),
        'lossless': ext in {'flac', 'wav', 'ape', 'alac'},
    }


# ---------------------------------------------------------------------------
# streaming search: drive musicdl per result, emit each track as it resolves
# ---------------------------------------------------------------------------
def search_stream(keyword, sources, limit=PAGE_SIZE_DEFAULT, offset=0, exclude=None):
    '''Generator yielding SSE messages for one page of results.

    musicdl resolves a real audio URL per track (several round-trips each), so
    streaming forever makes the UI spin for a minute. Instead we resolve only
    enough tracks to fill one screen (`limit`), then stop.

    Its result order also changes between identical searches, so numeric
    `offset` alone produces duplicates. `exclude` is the set of content
    fingerprints the client already shows; those are skipped while filling the
    page. `offset` remains as a cheap pre-skip for the common case.
    '''
    out = queue.Queue()
    seen_identifiers = set()
    seen_lock = threading.Lock()
    offset = max(0, int(offset or 0))
    excluded = set(exclude or ())
    state = {'emitted': 0, 'skipped': 0, 'offset': offset,
             'exclude': excluded, 'stop': False}
    active = {'n': 0}

    def emit(event, data):
        out.put(f'event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n')

    def enough():
        with seen_lock:
            return state['emitted'] >= limit

    def run_source(source):
        try:
            client = MANAGER.client(source)
            progress = _NullProgress()
            # Ask for enough to cover the page plus everything the client will
            # exclude, capped so a deep scroll does not resolve forever.
            want = min(PAGE_SIZE_MAX, offset + limit + len(excluded))
            try:
                client.search_size_per_source = max(want, limit)
                search_urls = client._constructsearchurls(
                    keyword=keyword, rule={}, request_overrides={})
            except Exception as err:
                emit('source_error', {'source': source, 'message': str(err)})
                return
            buckets = [[] for _ in search_urls]
            threads = []
            errors = []
            for i, url in enumerate(search_urls):
                t = threading.Thread(
                    target=_safe_search,
                    args=(client, keyword, url, buckets[i], progress, errors),
                    daemon=True,
                )
                t.start()
                threads.append(t)

            deadline = time.time() + PER_SOURCE_TIMEOUT
            cursors = [0] * len(buckets)
            count = 0
            while True:
                if enough():
                    state['stop'] = True
                    break
                drained = _drain(buckets, cursors, source, seen_identifiers,
                                 seen_lock, state, limit, emit)
                count += drained
                alive = any(t.is_alive() for t in threads)
                if not alive or time.time() > deadline:
                    break
                time.sleep(0.1)
            if not enough():
                count += _drain(buckets, cursors, source, seen_identifiers,
                                seen_lock, state, limit, emit)
            timed_out = any(t.is_alive() for t in threads)
            payload = {'source': source, 'count': count, 'timed_out': timed_out}
            if count == 0 and errors:
                payload['error'] = errors[0]
            emit('source_done', payload)
        except Exception as err:
            emit('source_error', {'source': source, 'message': str(err)})
        finally:
            with seen_lock:
                active['n'] -= 1
                if active['n'] == 0:
                    out.put(None)

    valid = [s for s in SOURCE_ORDER if s in sources]
    if not valid:
        yield 'event: done\ndata: {"count": 0, "has_more": false}\n\n'
        return

    active['n'] = len(valid)
    for source in valid:
        emit('source_start', {'source': source,
                              'label': SUPPORTED_SOURCES[source]['label']})
        threading.Thread(target=run_source, args=(source,), daemon=True).start()

    total = 0
    while True:
        msg = out.get()
        if msg is None:
            break
        if msg.startswith('event: result'):
            total += 1
        yield msg
        # once the page is full, stop waiting on the other sources
        if total >= limit:
            break
    yield (f'event: done\ndata: {{"count": {total}, '
           f'"has_more": {str(total >= limit).lower()}}}\n\n')


def _safe_search(client, keyword, url, bucket, progress, errors=None):
    # musicdl >= 2.13 dropped the `progress_id` kwarg from `_search`; keep the
    # call limited to the current signature so older/newer versions both work.
    #
    # Most clients catch their own exceptions and only *log* them, and with
    # disable_print=True the log goes straight to the log file without touching
    # the logging system. So diff the log file to recover the real reason; a
    # failed source otherwise looks identical to "no matches".
    log_path = LoggerHandle.log_file_path
    try:
        before = os.path.getsize(log_path)
    except OSError:
        before = 0

    try:
        client._search(keyword=keyword, search_url=url, request_overrides={},
                       song_infos=bucket, progress=progress)
    except Exception as err:
        if errors is not None:
            errors.append(f'{type(err).__name__}: {err}')
        traceback.print_exc()
    finally:
        if errors is not None and not bucket:
            reason = _new_log_error(log_path, before)
            if reason:
                errors.append(reason)


def _new_log_error(log_path, offset):
    '''Return the last "Error: ..." line appended to the musicdl log, if any.'''
    try:
        with open(log_path, 'r', encoding='utf-8', errors='replace') as fh:
            fh.seek(offset)
            tail = fh.read(65536)
    except OSError:
        return None
    hits = re.findall(r'\(Error: ([^)]*)\)', tail)
    if hits:
        return hits[-1][:160]
    # fall back to any ERROR-level line
    for line in reversed(tail.splitlines()):
        if ' - ERROR - ' in line:
            return line.split(' - ERROR - ', 1)[-1][:160]
    return None


def _song_fingerprint(song_info):
    '''Content identity used for dedup, as a short stable hash.

    A readable string would blow up the query string once a few pages are on
    screen, so hash it down to 16 hex chars.
    '''
    def s(v):
        return '' if v is None else str(v)
    raw = '|'.join([
        s(getattr(song_info, 'source', '')),
        s(getattr(song_info, 'song_name', '')).strip().lower(),
        s(getattr(song_info, 'singers', '')).strip().lower(),
        s(getattr(song_info, 'ext', '')).lower().lstrip('.'),
        s(getattr(song_info, 'file_size', '')),
    ])
    if not raw.strip('|'):
        return ''
    return hashlib.sha1(raw.encode('utf-8', 'replace')).hexdigest()[:16]


def _song_identifier(song_info):
    '''Dedup key: the content fingerprint, or identifier as a fallback.'''
    fp = _song_fingerprint(song_info)
    if fp:
        return fp
    return str(getattr(song_info, 'identifier', None))


def _drain(buckets, cursors, source, seen, lock, state, limit, emit):
    '''Emit newly-appeared tracks across all page buckets; dedup by content.

    `state` carries the paging counters: the first `offset` unique tracks are
    skipped (already on screen), then tracks are emitted until `emitted` reaches
    `limit`.
    '''
    emitted = 0
    for i, bucket in enumerate(buckets):
        while cursors[i] < len(bucket):
            with lock:
                if state['emitted'] >= limit:
                    return emitted
            song_info = bucket[cursors[i]]
            cursors[i] += 1
            try:
                ident = _song_identifier(song_info)
                with lock:
                    if ident in seen or ident in state['exclude']:
                        continue
                    seen.add(ident)
                    if state['skipped'] < state['offset']:
                        state['skipped'] += 1
                        continue
                token = REGISTRY.add(song_info, source)
                emit('result', _track_payload(song_info, token))
                with lock:
                    state['emitted'] += 1
                emitted += 1
            except Exception:
                continue
    return emitted


# ---------------------------------------------------------------------------
# downloads: chunked, with live progress, using the musicdl-resolved URL
# ---------------------------------------------------------------------------
DOWNLOADS = {}
DL_LOCK = threading.Lock()


def _safe_name(name):
    name = re.sub(r'[\\/:*?"<>|]', '_', name or 'track').strip()
    return name[:120] or 'track'


def run_download(download_id, token):
    entry = REGISTRY.get(token)
    if not entry:
        _set_dl(download_id, status='error', message='曲目已过期，请重新搜索')
        return
    song = entry['song_info']
    url = getattr(song, 'download_url', None)
    if not isinstance(url, str) or not url.startswith('http'):
        _set_dl(download_id, status='error', message='该曲目没有可用的下载地址')
        return

    source = entry['source']
    sub = os.path.join(DOWNLOAD_DIR, SUPPORTED_SOURCES.get(source, {}).get('short', source))
    os.makedirs(sub, exist_ok=True)
    ext = (str(song.ext) or 'mp3').lstrip('.')
    fname = f"{_safe_name(str(song.song_name))} - {_safe_name(str(song.singers))}.{ext}"
    path = os.path.join(sub, fname)

    try:
        with requests.get(url, headers=entry['headers'], cookies=entry['cookies'],
                          stream=True, timeout=(10, 30), verify=False) as resp:
            resp.raise_for_status()
            total = int(float(resp.headers.get('Content-Length', 0) or 0))
            if total <= 0:
                total = int(getattr(song, 'file_size_bytes', 0) or 0)
            _set_dl(download_id, status='downloading', total=total, downloaded=0,
                    name=fname, path=path)
            done = 0
            last = time.time()
            last_bytes = 0
            tmp = path + '.part'
            with open(tmp, 'wb') as fp:
                for chunk in resp.iter_content(chunk_size=256 * 1024):
                    if not chunk:
                        continue
                    fp.write(chunk)
                    done += len(chunk)
                    now = time.time()
                    if now - last >= 0.25:
                        speed = (done - last_bytes) / (now - last)
                        _set_dl(download_id, downloaded=done, total=total, speed=speed)
                        last, last_bytes = now, done
            os.replace(tmp, path)
            _set_dl(download_id, status='done', downloaded=done,
                    total=total or done, speed=0, name=fname, path=path)
    except Exception as err:
        _set_dl(download_id, status='error', message=str(err))


def _set_dl(download_id, **fields):
    with DL_LOCK:
        rec = DOWNLOADS.setdefault(download_id, {})
        rec.update(fields)
        rec['updated'] = time.time()


def _get_dl(download_id):
    with DL_LOCK:
        return dict(DOWNLOADS.get(download_id, {}))


# ---------------------------------------------------------------------------
# Flask app + routes
# ---------------------------------------------------------------------------
app = Flask(__name__, static_folder=None)
requests.packages.urllib3.disable_warnings()

# PWA manifest: lets Android Chrome "Add to Home screen" install this as a
# standalone full-screen app instead of a bookmark.
MANIFEST = {
    'name': '声轨 · Soundtrack',
    'short_name': '声轨',
    'description': 'musicdl 驱动的音乐搜索 / 播放 / 下载器',
    'start_url': '/',
    'scope': '/',
    'display': 'standalone',
    'orientation': 'portrait',
    'background_color': '#0b0d10',
    'theme_color': '#0b0d10',
    'icons': [
        {'src': '/static/icon-192.png', 'sizes': '192x192', 'type': 'image/png', 'purpose': 'any maskable'},
        {'src': '/static/icon-512.png', 'sizes': '512x512', 'type': 'image/png', 'purpose': 'any maskable'},
    ],
}


@app.route('/')
def index():
    # no-store on the shell: phones otherwise keep serving a cached index.html
    # that references stale CSS/JS after an update.
    resp = make_response(send_from_directory(STATIC_DIR, 'index.html'))
    resp.headers['Cache-Control'] = 'no-store, must-revalidate'
    return resp


@app.route('/app.webmanifest')
def webmanifest():
    '''PWA manifest so the player can be installed to an Android home screen
    (full-screen, own icon, no browser chrome).'''
    return jsonify(MANIFEST), 200, {'Content-Type': 'application/manifest+json'}


@app.route('/static/<path:fname>')
def static_files(fname):
    resp = make_response(send_from_directory(STATIC_DIR, fname))
    # assets change whenever we patch the UI; force revalidation so a phone
    # never runs the previous mobile.css
    resp.headers['Cache-Control'] = 'no-cache, must-revalidate'
    resp.headers['Last-Modified'] = time.strftime(
        '%a, %d %b %Y %H:%M:%S GMT',
        time.gmtime(os.path.getmtime(os.path.join(STATIC_DIR, fname))))
    return resp


@app.route('/api/sources')
def api_sources():
    return jsonify([
        {'id': sid, 'label': SUPPORTED_SOURCES[sid]['label'],
         'short': SUPPORTED_SOURCES[sid]['short'],
         'default': SUPPORTED_SOURCES[sid]['default'],
         'tier': SUPPORTED_SOURCES[sid].get('tier', 'ok')}
        for sid in SOURCE_ORDER
    ])


@app.route('/api/search')
def api_search():
    keyword = (request.args.get('q') or '').strip()
    raw_sources = (request.args.get('sources') or '').strip()
    sources = [s for s in raw_sources.split(',') if s in SUPPORTED_SOURCES]
    if not sources:
        sources = [s for s in SOURCE_ORDER if SUPPORTED_SOURCES[s]['default']]
    if not keyword:
        return jsonify({'error': '请输入搜索关键词'}), 400

    # the client sizes the page so one fetch fills the visible list
    try:
        limit = int(request.args.get('limit') or PAGE_SIZE_DEFAULT)
    except ValueError:
        limit = PAGE_SIZE_DEFAULT
    limit = max(1, min(PAGE_SIZE_MAX, limit))
    try:
        offset = int(request.args.get('offset') or 0)
    except ValueError:
        offset = 0
    offset = max(0, offset)
    # fingerprints already on screen (comma-joined by the client); caps prevent
    # an oversized query string from a long result list
    raw_exclude = (request.args.get('exclude') or '')[:20000]
    exclude = {p for p in raw_exclude.split('\x1f') if p}

    @stream_with_context
    def generate():
        yield 'retry: 10000\n\n'
        for msg in search_stream(keyword, sources, limit=limit,
                                 offset=offset, exclude=exclude):
            yield msg

    return Response(generate(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


@app.route('/api/stream/<token>')
def api_stream(token):
    '''Serve audio to the browser.

    `?q=low|mid` transcodes to a bitrate a slow mobile/tunnel link can sustain;
    the default `q=hi` passes the original through. A slow link otherwise stalls
    mid-track and the browser reports "无法播放" because it never gets enough
    bytes to start decoding.
    '''
    entry = REGISTRY.get(token)
    if not entry:
        return 'expired', 404
    song = entry['song_info']
    url = getattr(song, 'download_url', None)
    if not isinstance(url, str) or not url.startswith('http'):
        return 'no audio url', 404

    quality = (request.args.get('q') or 'hi').lower()
    if quality not in QUALITIES:
        quality = 'hi'

    if quality != 'hi':
        cached = _transcoded_path(token, entry, quality)
        if cached:
            return _send_file_with_range(cached, QUALITIES[quality]['mime'])

    upstream_headers = dict(entry['headers'])
    range_header = request.headers.get('Range')
    if range_header:
        upstream_headers['Range'] = range_header

    try:
        up = requests.get(url, headers=upstream_headers, cookies=entry['cookies'],
                          stream=True, timeout=(10, 30), verify=False)
    except Exception as err:
        return f'upstream error: {err}', 502

    ext = (str(song.ext) or 'mp3').lstrip('.').lower()
    resp_headers = {
        'Content-Type': RESULT_EXT_TO_MIME.get(ext, 'application/octet-stream'),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
    }
    for h in ('Content-Length', 'Content-Range'):
        if h in up.headers:
            resp_headers[h] = up.headers[h]

    def generate():
        try:
            for chunk in up.iter_content(chunk_size=64 * 1024):
                if chunk:
                    yield chunk
        finally:
            up.close()

    return Response(stream_with_context(generate()), status=up.status_code,
                    headers=resp_headers)


# ---------------------------------------------------------------------------
# transcoding: pull the original once, encode a smaller copy, serve from disk
# ---------------------------------------------------------------------------
TRANSCODE_LOCK = threading.Lock()
TRANSCODE_JOBS = {}          # cache key -> {'event': Event, 'error': str|None}


def _ffmpeg_path():
    '''Locate ffmpeg. The bundled one lives <workspace>/tools/bin/ffmpeg.exe,
    three levels above this file (web-music-player -> examples -> musicdl).'''
    bundled = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))),
                           'tools', 'bin', 'ffmpeg.exe')
    if os.path.isfile(bundled):
        return bundled
    from shutil import which
    return which('ffmpeg') or 'ffmpeg'


def _transcoded_path(token, entry, quality):
    '''Return the path to a transcoded copy, encoding it on first use.

    Returns None when ffmpeg is unavailable or encoding failed, so the caller
    falls back to passing the original through instead of erroring out.
    '''
    song = entry['song_info']
    key = f'{token}-{quality}'
    out = os.path.join(STREAM_CACHE_DIR, f'{key}.mp3')
    if os.path.isfile(out) and os.path.getsize(out) > 0:
        return out

    with TRANSCODE_LOCK:
        job = TRANSCODE_JOBS.get(key)
        owner = job is None
        if owner:
            job = {'event': threading.Event(), 'error': None}
            TRANSCODE_JOBS[key] = job

    if not owner:
        # someone else is already encoding this exact file; wait for them
        job['event'].wait(timeout=180)
        return out if os.path.isfile(out) and os.path.getsize(out) > 0 else None

    try:
        src = os.path.join(STREAM_CACHE_DIR, f'{token}.src')
        if not (os.path.isfile(src) and os.path.getsize(src) > 0):
            with requests.get(getattr(song, 'download_url', ''),
                              headers=entry['headers'], cookies=entry['cookies'],
                              stream=True, timeout=(15, 120), verify=False) as resp:
                resp.raise_for_status()
                tmp = src + '.part'
                with open(tmp, 'wb') as fp:
                    for chunk in resp.iter_content(256 * 1024):
                        if chunk:
                            fp.write(chunk)
                os.replace(tmp, src)

        bps = str(QUALITIES[quality]['bps'])
        tmp_out = out + '.part'
        # -f mp3 is required: the ".part" suffix defeats ffmpeg's format guess
        cmd = [_ffmpeg_path(), '-hide_banner', '-loglevel', 'error', '-y',
               '-i', src, '-vn', '-map_metadata', '-1',
               '-ac', '2', '-ar', '44100',
               '-c:a', 'libmp3lame', '-b:a', bps,
               '-f', 'mp3', tmp_out]
        proc = subprocess.run(cmd, capture_output=True, timeout=300)
        if proc.returncode != 0 or not os.path.isfile(tmp_out):
            err = (proc.stderr or b'').decode('utf-8', 'replace')[:300]
            job['error'] = err
            print(f'[transcode] {key} failed rc={proc.returncode}: {err}', flush=True)
            return None
        os.replace(tmp_out, out)
        print(f'[transcode] {key} -> {os.path.getsize(out)/1024/1024:.2f} MB', flush=True)
        # the source file was only needed for this encode; drop it so the cache
        # does not grow by the original size of every track played
        try:
            os.remove(src)
        except OSError:
            pass
        return out
    except Exception as err:
        job['error'] = f'{type(err).__name__}: {err}'[:200]
        print(f'[transcode] {key} raised {job["error"]}', flush=True)
        return None
    finally:
        job['event'].set()
        with TRANSCODE_LOCK:
            TRANSCODE_JOBS.pop(key, None)


def _send_file_with_range(path, mime):
    '''Serve a file honouring Range so <audio> seeking works.'''
    size = os.path.getsize(path)
    start, end = 0, size - 1
    rng = request.headers.get('Range')
    partial = False
    if rng:
        m = re.match(r'bytes=(\d*)-(\d*)', rng)
        if m:
            if m.group(1):
                start = int(m.group(1))
                if m.group(2):
                    end = min(int(m.group(2)), size - 1)
            elif m.group(2):
                start = max(0, size - int(m.group(2)))
            if start > end or start >= size:
                return Response(status=416,
                                headers={'Content-Range': f'bytes */{size}'})
            partial = not (start == 0 and end == size - 1)

    length = end - start + 1

    def gen():
        with open(path, 'rb') as fp:
            fp.seek(start)
            remaining = length
            while remaining > 0:
                chunk = fp.read(min(256 * 1024, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                yield chunk

    headers = {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Content-Length': str(length),
        'Cache-Control': 'public, max-age=3600',
    }
    if partial:
        headers['Content-Range'] = f'bytes {start}-{end}/{size}'
    return Response(stream_with_context(gen()), status=206 if partial else 200,
                    headers=headers)


@app.route('/api/cover/<token>')
def api_cover(token):
    '''Proxy cover art (some hosts block hotlinking / need referer).'''
    entry = REGISTRY.get(token)
    if not entry:
        return '', 404
    url = getattr(entry['song_info'], 'cover_url', None)
    if not isinstance(url, str) or not url.startswith('http'):
        return '', 404
    try:
        up = requests.get(url, headers={'User-Agent': entry['headers'].get('User-Agent', 'Mozilla/5.0')},
                          timeout=(10, 20), verify=False)
        return Response(up.content, status=up.status_code,
                        headers={'Content-Type': up.headers.get('Content-Type', 'image/jpeg'),
                                 'Cache-Control': 'public, max-age=86400'})
    except Exception:
        return '', 502


@app.route('/api/lyric/<token>')
def api_lyric(token):
    entry = REGISTRY.get(token)
    if not entry:
        return jsonify({'lyric': ''})
    return jsonify({'lyric': getattr(entry['song_info'], 'lyric', '') or ''})


@app.route('/api/download', methods=['POST'])
def api_download():
    data = request.get_json(force=True, silent=True) or {}
    token = data.get('token')
    entry = REGISTRY.get(token)
    if not entry:
        return jsonify({'error': '曲目已过期，请重新搜索'}), 404
    download_id = uuid.uuid4().hex[:16]
    _set_dl(download_id, status='starting', downloaded=0, total=0,
            name=str(entry['song_info'].song_name))
    threading.Thread(target=run_download, args=(download_id, token), daemon=True).start()
    return jsonify({'download_id': download_id})


@app.route('/api/download/<download_id>/progress')
def api_download_progress(download_id):
    @stream_with_context
    def generate():
        yield 'retry: 10000\n\n'
        while True:
            rec = _get_dl(download_id)
            if not rec:
                yield 'event: error\ndata: {"message":"unknown download"}\n\n'
                return
            yield f'event: progress\ndata: {json.dumps(rec, ensure_ascii=False)}\n\n'
            if rec.get('status') in ('done', 'error'):
                return
            time.sleep(0.3)

    return Response(generate(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


@app.route('/api/file/<download_id>')
def api_file(download_id):
    rec = _get_dl(download_id)
    if not rec or rec.get('status') != 'done' or not rec.get('path'):
        return 'not ready', 404
    path = rec['path']
    return send_from_directory(os.path.dirname(path), os.path.basename(path), as_attachment=True)


if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5000))
    # HOST=0.0.0.0 exposes the player to the LAN so a phone on the same Wi-Fi
    # can open it and install it to the home screen as a PWA.
    host = os.environ.get('HOST', '127.0.0.1')
    print(f'\n  🎵  Music player running at  http://{host}:{port}')
    if host == '0.0.0.0':
        import socket
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.connect(('8.8.8.8', 80))
            lan_ip = s.getsockname()[0]
            s.close()
            print(f'  📱  Phone (same Wi-Fi):      http://{lan_ip}:{port}')
        except Exception:
            print('  📱  Phone: check this machine LAN IP + port above')
    print()
    app.run(host=host, port=port, threaded=True, debug=False)
