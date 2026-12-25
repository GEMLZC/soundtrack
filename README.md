# 声轨 · Soundtrack

基于 [musicdl](https://github.com/CharlesPikachu/musicdl) 的现代化音乐搜索 / 播放 / 下载器（Web 界面）。

> 这是 `musicdl` 官方示例 `claudeai-modern-web-music-player` 的深度改进版：
> 修复了在新版 musicdl 上无法搜索的问题，并重做了移动端体验。

## ✨ 特性

- **多源聚合搜索**：咪咕、酷我、波点、Bilibili、5SING、QQ、网易云、街声、汽水等 11 个源，一键切换
- **流式播放**：服务端音频代理，支持 Range 拖动进度
- **实时频谱可视化**（Web Audio API）
- **同步歌词**：LRC 解析，逐行高亮自动跟随
- **全屏播放页**：黑胶唱片旋转动画、模糊封面背景、双页轮播
  - 封面页：大封面 + 正在唱的一句歌词
  - 歌词页：全屏逐行歌词
  - 左右滑切换，顶部胶囊指示器
- **歌词浏览**：手动滑动时自动暂停跟随，每行右侧显示时间气泡，点击气泡从该句播放
- **下载**：分块下载 + 实时进度，完成后可直接保存
- **移动端适配**：手机布局、双击行播放/暂停、PWA 安装到主屏幕
- **分页搜索**：按视口高度计算每页条数，首屏秒出，滑到底自动加载下一页（内容指纹去重，无重复）
- **音质切换**：原音质 / 128k / 64k（服务端 ffmpeg 转码，慢网络自动降级）

---

# 🎵 声源引擎：musicdl

本项目的全部音乐搜索与下载能力来自 [**CharlesPikachu/musicdl**](https://github.com/CharlesPikachu/musicdl)：

- 仓库地址：<https://github.com/CharlesPikachu/musicdl>
- 文档：<https://musicdl.readthedocs.io/>
- 当前适配版本：**v2.14.2**

> ⚠️ 本项目依赖 musicdl 的**内部接口**（`_search` / `_constructsearchurls` / `SongInfo` 结构），
> musicdl 升级后如出现搜索异常，请先确认版本是否匹配。

musicdl 是一个纯 Python 的聚合音乐搜索引擎，内置 50+ 音乐源客户端。
下面是它 README 的核心部分（完整版见上游仓库）。

## musicdl 支持的音乐源（部分）

| 分类 | 客户端 | 说明 |
|---|---|---|
| **中国大陆平台** | MiguMusicClient / KuwoMusicClient / NeteaseMusicClient / QQMusicClient / KugouMusicClient / QianqianMusicClient / BodianMusicClient / FiveSingMusicClient / SodaMusicClient / BilibiliMusicClient / MOOVMusicClient / StreetVoiceMusicClient | 各大平台聚合搜索与下载 |
| **海外平台** | AppleMusicClient / SpotifyMusicClient / YouTubeMusicClient / DeezerMusicClient / TIDALMusicClient / QobuzMusicClient / SoundCloudMusicClient / JooxMusicClient / JioSaavnMusicClient / AudiusMusicClient / SunoMusicClient | 部分需要登录 Cookie |
| **播客 / 有声** | ITunesMusicClient / LizhiMusicClient / LRTSMusicClient / QingtingMusicClient / XimalayaMusicClient | 荔枝FM、懒人听书、喜马拉雅等 |
| **聚合网关** | GDStudioMusicClient / JBSouMusicClient / MP3JuiceMusicClient / MyFreeMP3MusicClient / TuneHubMusicClient / XiaoBaiMusicClient | 一次搜多源 |
| **第三方下载站** | GequbaoMusicClient / BuguyyMusicClient / FangpiMusicClient / FiveSongMusicClient / GequhaiMusicClient 等 | 部分需要夸克网盘 Cookie |

完整 57 个客户端列表见上游 [README 的 Supported Music Client 表](https://github.com/CharlesPikachu/musicdl#-supported-music-client)。

## musicdl 安装（上游 README 摘录）

三种方式任选其一：

```sh
# 方式一：PyPI 安装（最简单）
pip install musicdl

# 方式二：从 GitHub 仓库安装
pip install git+https://github.com/CharlesPikachu/musicdl.git@master

# 方式三：克隆源码安装
git clone https://github.com/CharlesPikachu/musicdl.git
cd musicdl
python setup.py install
```

> 💡 **版本锁定建议**：本项目按 **v2.14.2** 的接口开发，推荐
> `pip install musicdl==2.14.2`，避免上游接口变更导致搜索失效。

部分海外源（Apple Music / TIDAL / SoundCloud / MOOV / StreetVoice）还需要额外 CLI 工具
（[FFmpeg](https://www.ffmpeg.org/)、[N_m3u8DL-RE](https://github.com/nilaoda/N_m3u8DL-RE)、
[Bento4](https://www.bento4.com/downloads/)、amdecrypt），详见上游 README 的 Install 一节。
中国大陆常用源（咪咕/酷我/QQ/网易云等）**无需**这些工具。

## musicdl 独立用法（上游 README 摘录）

不经过本项目，直接用 Python 调 musicdl：

```python
from musicdl import musicdl

# 交互式终端界面（↑↓ 选择、空格勾选、Enter 下载）
music_client = musicdl.MusicClient(
    music_sources=['MiguMusicClient', 'NeteaseMusicClient', 'QQMusicClient',
                   'KuwoMusicClient', 'QianqianMusicClient']
)
music_client.startcmdui()

# 或纯代码调用：搜索 + 下载
music_client = musicdl.MusicClient(music_sources=['NeteaseMusicClient'])
results = music_client.search(keyword='稻香')
infos = [i for v in results.values() for i in v if i.with_valid_download_url]
music_client.download(song_infos=infos[:3])
```

命令行方式：

```bash
musicdl -k "稻香"                                    # 关键词搜索
musicdl -k "稻香" -m NeteaseMusicClient              # 指定源
musicdl -p "https://music.163.com/#/playlist?id=3039971654" -m NeteaseMusicClient   # 歌单
```

更多配置（VIP Cookie、代理、线程数、歌词 Whisper 转写等）见上游
[Quick Start](https://github.com/CharlesPikachu/musicdl#-quick-start) 和
[官方文档](https://musicdl.readthedocs.io/)。

---

# 🔗 两个项目如何配合

```
┌─────────────────────────────┐        ┌──────────────────────────────┐
│   本项目（Web 前端 + API）    │  调用   │        musicdl（声源引擎）     │
│                             │ ─────> │                              │
│  Flask app.py               │        │  57 个 MusicClient           │
│   ├─ /api/search  流式搜索    │        │   ├─ 咪咕 / 酷我 / QQ / 网易…  │
│   ├─ /api/stream  音频代理    │        │   ├─ 解析真实音频直链           │
│   ├─ /api/download 下载      │        │   └─ SongInfo 统一数据结构     │
│   ├─ /api/lyric   歌词      │        └──────────────────────────────┘
│   └─ static/  前端界面       │                    │
└─────────────────────────────┘                    ▼
                                    各音乐平台的公开接口
```

**分工**：

- **musicdl 负责**：对接各音乐平台的搜索接口；解析每条结果的**真实音频直链**；
  处理加密参数、直链有效性校验、歌词 LRC 获取；把结果统一成 `SongInfo` 结构。
- **本项目负责**：把 musicdl 的能力变成一个好用的 Web 界面——多源并发搜索（SSE
  流式推送）、音频流代理（Range 拖动）、ffmpeg 转码降音质、歌词逐行同步、
  下载进度、全屏播放页、手机适配。

**调用关系（app.py 中的关键代码）**：

```python
from musicdl import musicdl

# 启动时构建一次 MusicClient，持有所有源
mc = musicdl.MusicClient(
    music_sources=list(SUPPORTED_SOURCES.keys()),
    init_music_clients_cfg={s: {'search_size_per_source': 8, 'disable_print': True}
                            for s in SUPPORTED_SOURCES})

# 搜索：直接驱动 musicdl 的内部 _search，每解析出一条就推给前端（SSE）
search_urls = client._constructsearchurls(keyword=keyword, rule={}, request_overrides={})
client._search(keyword=keyword, search_url=url, request_overrides={},
               song_infos=bucket, progress=progress)

# 播放/下载：拿到 SongInfo.download_url 后由本项目代理给浏览器
# 歌词：SongInfo.lyric 字段（LRC 文本）
```

**安装顺序**（从头部署一台新机器）：

```bash
# 1. 声源引擎
pip install musicdl==2.14.2

# 2. 本项目
git clone https://github.com/GEMLZC/soundtrack.git
cd soundtrack
pip install -r requirements.txt    # flask、requests 等（musicdl 已在步骤 1 装好）

# 3. 启动
python app.py
# 手机 / 浏览器打开 http://<电脑IP>:5000
```

> 💡 `requirements.txt` 只含本项目的 Web 依赖；`musicdl` 的依赖（30+ 个包）
> 在步骤 1 由 pip 自动解决。两个包的依赖不冲突，可装在同一个环境。

**版本兼容提醒**：

本项目调用了 musicdl 的**非公开接口**（`_search`、`_constructsearchurls`、
`search_size_per_source` 属性），这些在 musicdl v2.13 有过一次签名变更
（删除了 `progress_id` 参数）。如果上游再改接口，本项目可能出现"搜索返回 0 条
但界面无报错"的情况——排查方法是临时把 `disable_print` 关掉看 musicdl 日志，
或回退 `pip install musicdl==2.14.2`。

---

## 📱 发布到手机

方案一（局域网）：`HOST=0.0.0.0 python app.py`，手机连同一 Wi-Fi 打开电脑 IP。

方案二（公网固定地址，推荐）：[Tailscale Funnel](https://tailscale.com/kb/1223/funnel) 免费提供永久 HTTPS 地址：

```powershell
tailscale funnel --bg 5178     # 一次配置，之后开机自动生效
```

方案三（公网临时地址）：`cloudflared tunnel --url http://127.0.0.1:5178`。

打开后浏览器菜单 →「添加到主屏幕」，即可像 App 一样全屏使用。

### 一键启动（Windows 桌面快捷方式）

仓库根目录自带 `启动音乐播放器.cmd` 和 `start_musicdl_tunnel.py`：

- 双击 `启动音乐播放器.cmd` 即同时拉起播放器（`0.0.0.0:5178`）并复用 Tailscale Funnel 公网地址；
- 控制台窗口里能看到局域网地址、公网地址和启动状态，关闭窗口即停止；
- 可选参数：`启动音乐播放器.cmd 8080` 换端口、`启动音乐播放器.cmd --no-funnel` 仅局域网；
- 脚本会自动向上查找 `musicdl-venv`（本地工作区布局），找不到就用当前 Python 环境。

> 前置：按上面「安装顺序」装好 `musicdl==2.14.2` 与 `requirements.txt`；
> 本机还需 `tools/bin/ffmpeg.exe`（可选，转码降音质）和已登录的 Tailscale 客户端。

---

## 🛠 与官方示例的差异

| 问题 | 官方示例行为 | 本版 |
|---|---|---|
| musicdl ≥2.13 `_search()` 签名变更 | 多传 `progress_id` 抛异常，被 `except: pass` 吞掉，永远 0 结果 | 兼容新版签名，错误暴露到 UI |
| 源失败不可见 | 静默 0 条 | 显示每个源失败原因 |
| 歌词 | 侧滑面板 | 全屏歌词页 + 手动浏览气泡 |
| 播放 | 无移动端优化 | 手机布局 + 双击手势 + PWA |
| 分页 | 一次性流式全部解析 | 按视口分页 + 指纹去重 |
| 慢网络 | 无法播放 | ffmpeg 转码降音质 |

---

## ⚠️ 声明

仅供学习研究，请尊重版权与各音乐平台条款。
musicdl 上游采用 [PolyForm Noncommercial](https://github.com/CharlesPikachu/musicdl/blob/master/LICENSE)
许可，禁止商业使用。
