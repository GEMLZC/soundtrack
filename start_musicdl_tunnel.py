"""Start the musicdl web player and publish it with Tailscale Funnel.

Tailscale Funnel gives a permanent HTTPS address that survives reboots:
    https://<hostname>.<tailnet>.ts.net
It is direct-connected (no relay in the common case), so it is far faster than
a free ngrok/natapp tunnel.

One click on the desktop shortcut runs this. Everything it starts is visible in
the console window it opens, so closing that window stops it.

Usage:
    python start_musicdl_tunnel.py            # port 5178
    python start_musicdl_tunnel.py 8080       # custom port
    python start_musicdl_tunnel.py --no-funnel   # LAN only
"""
from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
import webbrowser
from pathlib import Path

# A GBK console cannot encode emoji and would crash on the first status line.
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except (AttributeError, OSError):
    pass

ROOT = Path(__file__).resolve().parent

# The launcher ships inside the soundtrack repo (next to app.py), but the same
# script also has to keep working from the old workspace layout, where it sat
# at <workspace>/start_musicdl_tunnel.py with the app under
# <workspace>/musicdl/examples/claudeai-modern-web-music-player.
LEGACY_APP = ROOT / "musicdl" / "examples" / "claudeai-modern-web-music-player"
APP_DIR = ROOT if (ROOT / "app.py").is_file() else (
    LEGACY_APP if (LEGACY_APP / "app.py").is_file() else ROOT)


def _nearby(rel: str, depth: int = 4) -> Path | None:
    """Locate a workspace-level directory (venv/appdata/tools) near ROOT."""
    bases = [ROOT, *[p for i, p in enumerate(ROOT.parents) if i < depth]]
    for base in bases:
        cand = base / rel
        if cand.exists():
            return cand
    return None


_VENV = _nearby("musicdl-venv")
VENV_PY = ((_VENV or (ROOT / "musicdl-venv")) / "Scripts" / "python.exe")
if not VENV_PY.is_file():
    # Standalone clone without a bundled venv: run under the current interpreter.
    VENV_PY = Path(sys.executable)

# musicdl writes its log under %LOCALAPPDATA%\zcjin\musicdl\Logs, which is not
# writable here -- platformdirs honours these override variables.
_APPDATA = _nearby("_appdata_local") or (ROOT / "_appdata_local")
_APPDATA_R = _nearby("_appdata_roaming") or (ROOT / "_appdata_roaming")
os.environ["WIN_PD_OVERRIDE_LOCAL_APPDATA"] = str(_APPDATA)
os.environ["WIN_PD_OVERRIDE_APPDATA"] = str(_APPDATA_R)
os.environ.setdefault("PYTHONIOENCODING", "utf-8")
_APPDATA.mkdir(parents=True, exist_ok=True)
_APPDATA_R.mkdir(parents=True, exist_ok=True)


def _tools_bin() -> Path | None:
    return _nearby("tools/bin")

TAILSCALE_CANDIDATES = [
    r"C:\Program Files\Tailscale\tailscale.exe",
    r"C:\Program Files (x86)\Tailscale\tailscale.exe",
]

BANNER = "=" * 68


def tailscale_exe() -> str | None:
    for p in TAILSCALE_CANDIDATES:
        if os.path.isfile(p):
            return p
    return shutil.which("tailscale")


def lan_ip() -> str:
    """Best LAN address for phone access.

    A plain socket trick returns whatever interface owns the default route,
    which here is a VPN adapter -- useless to a phone on the Wi-Fi. Ask Windows
    for the physical adapter with a real default gateway instead.
    """
    try:
        ps = (
            "$r = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue"
            " | Where-Object { $_.NextHop -ne '0.0.0.0' } | Sort-Object RouteMetric;"
            "foreach ($x in $r) {"
            "  $a = Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $x.InterfaceIndex"
            "       -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '169.254.*' };"
            "  if ($a) { $a.IPAddress; break }"
            "}"
        )
        out = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps],
            capture_output=True, text=True, timeout=8,
        ).stdout
        for line in out.splitlines():
            ip = line.strip()
            if ip and ip.count(".") == 3 and not ip.startswith("127."):
                return ip
    except Exception:
        pass

    candidates = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        candidates.append(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            candidates.append(info[4][0])
    except OSError:
        pass

    def score(ip):
        if ip.startswith("192.168."):
            return 0
        if ip.startswith("10."):
            return 1
        return 9

    real = [c for c in candidates if not c.startswith("127.") and score(c) < 9]
    return sorted(set(real), key=score)[0] if real else "127.0.0.1"


def port_open(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.4)
        return s.connect_ex(("127.0.0.1", port)) == 0


def wait_http(url: str, timeout: float = 40.0) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        try:
            with urllib.request.urlopen(url, timeout=3) as r:
                if r.status < 500:
                    return True
        except Exception:
            time.sleep(0.5)
    return False


def ts_run(ts: str, *args, timeout: float = 30.0):
    """Run tailscale.exe.

    Calling it directly from Python fails with "Access is denied" on the
    tailscaled named pipe: the pipe ACL rejects a non-elevated token, and a
    subprocess of this interpreter does not inherit the elevated context.
    Routing through an interactive PowerShell console works, so try that
    first and fall back to a direct call.
    """
    quoted = " ".join(f'"{a}"' for a in args)
    ps_cmd = f'& "{ts}" {quoted} 2>&1'
    try:
        r = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_cmd],
            capture_output=True, text=True, timeout=timeout,
            encoding="utf-8", errors="replace",
        )
        if r.returncode == 0 and (r.stdout or "").strip():
            return r
    except Exception:
        pass

    try:
        return subprocess.run([ts, *args], capture_output=True, text=True,
                              timeout=timeout, encoding="utf-8", errors="replace")
    except Exception as err:
        print(f"[!] tailscale {' '.join(args)} 失败: {err}")
        return None


def funnel_hostname(ts: str) -> str | None:
    """The permanent public hostname for this node.

    `tailscale status --json` needs the tailscaled named pipe, which rejects a
    non-elevated token, so it is unreliable from here. Cache the hostname once
    it is known and prefer the cache; everything else is a best-effort probe.
    """
    # Keep the cached hostname next to the runtime appdata (gitignored), and
    # also read any cache left by an older workspace-style checkout layout.
    cache = _APPDATA / "_tailscale_host.txt"
    for legacy in (ROOT / "_tailscale_host.txt",
                   ROOT.parent / "_tailscale_host.txt",
                   ROOT.parent.parent / "_tailscale_host.txt"):
        try:
            if legacy.is_file():
                # utf-8-sig strips a BOM, which otherwise ends up inside the URL
                host = legacy.read_text(encoding="utf-8-sig").strip().lstrip("\ufeff")
                if host:
                    return host
        except OSError:
            pass

    # ask the CLI (works when the console happens to be elevated)
    r = ts_run(ts, "status", "--json", timeout=15)
    if r and r.returncode == 0:
        try:
            dns = (json.loads(r.stdout).get("Self") or {}).get("DNSName") or ""
            dns = dns.strip(".")
            if dns:
                try:
                    cache.write_text(dns, encoding="utf-8")
                except OSError:
                    pass
                return dns
        except (json.JSONDecodeError, AttributeError):
            pass

    # last resort: `tailscale funnel status` prints the URL in human form
    r = ts_run(ts, "funnel", "status", timeout=20)
    if r:
        m = re.search(r"https://([a-z0-9-]+\.ts\.net)", (r.stdout or "") + (r.stderr or ""))
        if m:
            try:
                cache.write_text(m.group(1), encoding="utf-8")
            except OSError:
                pass
            return m.group(1)
    return None


def setup_funnel(ts: str, port: int) -> str | None:
    """Return this node's public URL, configuring Funnel only if needed."""
    host = funnel_hostname(ts)

    # Funnel is normally configured once and kept in tailscaled's state, so on
    # later runs there is nothing to write and no elevation is needed. Verify by
    # actually reaching the URL instead of trusting the (permission-gated) CLI.
    if host:
        probe = f"https://{host}/api/sources"
        if wait_http(probe, timeout=10):
            print(f"[i] Funnel 已生效，直接复用")
            return f"https://{host}"

    print(f"[*] 配置 Tailscale Funnel -> 127.0.0.1:{port} ...")
    res = ts_run(ts, "funnel", "--bg", str(port), timeout=90)
    out = ((res.stdout or "") + (res.stderr or "")) if res else ""
    ok = bool(res and res.returncode == 0)
    if not ok:
        if "Access is denied" in out:
            print("[!] 需要管理员权限配置 Funnel（只需做一次）。请在管理员 PowerShell 中执行：")
            print(f'    & "C:\\Program Files\\Tailscale\\tailscale.exe" funnel --bg {port}')
        elif "not enabled" in out:
            print("[!] Funnel 尚未在 Tailscale 后台启用：")
            print("    https://login.tailscale.com/admin/settings/features")
        else:
            print(f"[!] 配置失败：{out.strip()[:300]}")
    else:
        print("[+] Funnel 配置成功")
        host = host or funnel_hostname(ts)

    if not host:
        print("[!] 未能获取 Funnel 域名")
        return None

    url = f"https://{host}"
    if wait_http(f"{url}/api/sources", timeout=12):
        return url
    print("[!] 地址暂时无法访问（证书签发可能需要一两分钟）")
    print(f"    {url}")
    return url


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    flags = {a for a in sys.argv[1:] if a.startswith("--")}
    port = int(args[0]) if args else 5178
    want_funnel = "--no-funnel" not in flags

    if not VENV_PY.is_file():
        print(f"[x] 找不到 Python 环境: {VENV_PY}")
        return 1

    procs: list[subprocess.Popen] = []

    # ---- 1. musicdl web player ------------------------------------------
    server = None
    if port_open(port):
        print(f"[i] 端口 {port} 已被占用，直接复用正在运行的服务")
    else:
        print(f"[*] 启动 musicdl 播放器 (0.0.0.0:{port}) ...")
        env = dict(os.environ)
        tb = _tools_bin()
        if tb is not None:
            env["PATH"] = str(tb) + os.pathsep + env.get("PATH", "")
        env["PORT"] = str(port)
        env["HOST"] = "0.0.0.0"
        server = subprocess.Popen([str(VENV_PY), "app.py"], cwd=str(APP_DIR), env=env)
        procs.append(server)
        if not wait_http(f"http://127.0.0.1:{port}/", timeout=40):
            print("[x] 播放器没能启动，请检查上面的报错")
            for p in procs:
                p.terminate()
            return 1
        print("[+] 播放器已就绪")

    ip = lan_ip()
    print(f"\n  局域网（手机同 Wi-Fi，最快）: http://{ip}:{port}")
    print(f"  本机:                        http://127.0.0.1:{port}")

    # ---- 2. Tailscale Funnel --------------------------------------------
    public_url = None
    if want_funnel:
        ts = tailscale_exe()
        if not ts:
            print("\n[!] 没找到 tailscale.exe，跳过公网发布（局域网仍可用）")
        else:
            st = ts_run(ts, "status", timeout=15)
            if not st or "Logged out" in (st.stdout + st.stderr):
                print("\n[!] Tailscale 未登录。先运行:")
                print("    \"C:\\Program Files\\Tailscale\\tailscale.exe\" up")
                print("    在浏览器完成授权后重新运行本脚本。")
            else:
                public_url = setup_funnel(ts, port)

    if public_url:
        print("\n" + BANNER)
        print("  公网地址（永久固定，已 HTTPS，手机任意网络可用）:")
        print(f"  {public_url}")
        print(BANNER)
        print("  [i] 手机浏览器打开后 -> 菜单 -> 添加到主屏幕，可当 App 用")
        print("  [i] 这个地址不会变，重启电脑后仍是同一个")
        print()
        webbrowser.open(public_url)
    elif want_funnel:
        print("\n    公网地址暂不可用，局域网地址仍然可以正常使用。")

    # ---- 3. keep alive, clean up on Ctrl+C ------------------------------
    print("  按 Ctrl+C 或关闭本窗口即停止\n")
    try:
        while True:
            time.sleep(1)
            if server is not None and server.poll() is not None:
                print("[!] 播放器进程已退出")
                break
    except KeyboardInterrupt:
        print("\n[*] 正在停止 ...")
    finally:
        for p in procs:
            try:
                p.terminate()
            except Exception:
                pass
        time.sleep(1)
        for p in procs:
            try:
                p.kill()
            except Exception:
                pass

    print("  Funnel 配置保留在 Tailscale 中，下次启动会自动复用。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
