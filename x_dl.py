#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
x_dl.py —— X / Twitter 视频下载（yt-dlp 封装，路线 B）

用法：
    python x_dl.py https://x.com/user/status/1234567890
    python x_dl.py urls.txt                  # 批量，一行一个链接
    python x_dl.py --dir D:\\videos <url>
    python x_dl.py --probe <url>             # 只看有哪些清晰度，不下载
    python x_dl.py --cookies chrome <url>    # X 要求登录时，借用浏览器 cookie

依赖：
    python -m pip install -U yt-dlp
    ffmpeg（可选但强烈建议）—— 用于合并分离的音视频 / 拼接 m3u8 分片
"""

import argparse
import shutil
import sys
from pathlib import Path

BANNER = "x_dl.py · X/Twitter 视频下载"


def die(msg: str, code: int = 1):
    print("\n[错误] " + msg, file=sys.stderr)
    sys.exit(code)


def ensure_ytdlp():
    try:
        import yt_dlp  # noqa: F401
        return yt_dlp
    except ImportError:
        die(
            "没有找到 yt-dlp。先装一下：\n"
            "    python -m pip install -U yt-dlp\n"
            "装完再跑一次这个脚本。",
            2,
        )


def human_size(n):
    if not n:
        return "-"
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.1f}{unit}" if unit != "B" else f"{int(n)}B"
        n /= 1024.0
    return "-"


def human_rate(r):
    if not r:
        return "-"
    return f"{r / 1024:.0f}KB/s"


def human_eta(s):
    if s is None:
        return "-"
    s = int(s)
    return f"{s // 60:02d}:{s % 60:02d}"


def read_urls(args):
    urls = []
    for item in args.targets:
        p = Path(item)
        if p.is_file():
            for line in p.read_text(encoding="utf-8", errors="ignore").splitlines():
                line = line.strip()
                if line and not line.startswith("#"):
                    urls.append(line)
        else:
            urls.append(item.strip())
    return [u for u in urls if u]


def normalize(u: str) -> str:
    # fxtwitter / vxtwitter 之类的转发域名，直接换回 x.com
    for host in ("fxtwitter.com", "vxtwitter.com", "fixupx.com", "twitter.com"):
        if host in u:
            u = u.replace(host, "x.com")
            break
    return u


def probe(yt_dlp, url: str, cookies_from: tuple | None, proxy: str | None = None):
    print(f"\n=== 探测 {url} ===")
    opts = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "noplaylist": True,
    }
    if cookies_from:
        opts["cookiesfrombrowser"] = cookies_from
    if proxy:
        opts["proxy"] = proxy
    with yt_dlp.YoutubeDL(opts) as ydl:
        try:
            info = ydl.extract_info(url, download=False)
        except Exception as e:
            die(f"解析失败：{e}\n提示：X 现在经常要求登录，试试 --cookies chrome")
    if not info:
        die("没有拿到任何信息")

    print(f"作者   : {info.get('uploader') or info.get('uploader_id') or '?'}")
    print(f"标题   : {(info.get('title') or '')[:80]}")
    dur = info.get("duration")
    if dur:
        print(f"时长   : {int(dur // 60):02d}:{int(dur % 60):02d}")

    fmts = info.get("formats") or []
    if not fmts:
        print("（没有 format 列表，可能是纯 m3u8，需要 ffmpeg 合并）")
        return
    print(f"{'id':<12}{'ext':<8}{'分辨率':<12}{'码率':<10}{'大小':<10}编码")
    for f in fmts:
        res = f.get("resolution") or (
            f"{f.get('width')}x{f.get('height')}" if f.get("width") else "-"
        )
        codec = "/".join(x for x in (f.get("vcodec"), f.get("acodec")) if x and x != "none") or "-"
        print(
            f"{str(f.get('format_id'))[:11]:<12}{str(f.get('ext')):<8}{res:<12}"
            f"{str(f.get('tbr') or '-'):<10}{human_size(f.get('filesize') or f.get('filesize_approx')):<10}{codec}"
        )


def build_opts(args, cookies_from):
    outdir = Path(args.dir).expanduser()
    outdir.mkdir(parents=True, exist_ok=True)

    has_ffmpeg = bool(shutil.which("ffmpeg"))

    def hook(d):
        if d.get("status") == "downloading":
            pct = d.get("_percent_str", "").strip()
            spd = human_rate(d.get("speed"))
            eta = human_eta(d.get("eta"))
            sys.stdout.write(f"\r  ↓ {pct:<8} {spd:<12} 剩余 {eta}   ")
            sys.stdout.flush()
        elif d.get("status") == "finished":
            sys.stdout.write("\r  ✓ 下载完成，正在合并/转封装…            \n")
            sys.stdout.flush()

    opts = {
        # 优先选「音视频已封装在一起」的最高码率 mp4（X 的 http-* 都是这种），
        # 这样不依赖 ffmpeg。只有在没有合流版本时才退回去合并 bv+ba。
        "format": "b/bv*+ba" if not has_ffmpeg else "b/bv*+ba/b",
        "merge_output_format": "mp4",
        "outtmpl": str(outdir / "%(uploader_id,uploader|unknown)s_%(id)s_%(title).60s.%(ext)s"),
        "noplaylist": True,
        "windowsfilenames": True,
        "restrictfilenames": False,
        "overwrites": False,
        "continuedl": True,
        "retries": 5,
        "fragment_retries": 5,
        "concurrent_fragment_downloads": 4,
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "progress_hooks": [hook],
    }
    if has_ffmpeg:
        opts["postprocessors"] = [{"key": "FFmpegMetadata"}]
    if cookies_from:
        opts["cookiesfrombrowser"] = cookies_from
    if getattr(args, "proxy", None):
        opts["proxy"] = args.proxy
    return opts, outdir


def main():
    try:
        sys.stdout.reconfigure(line_buffering=True)
    except Exception:
        pass

    ap = argparse.ArgumentParser(
        description=BANNER,
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "例子:\n"
            "  python x_dl.py https://x.com/xxx/status/123\n"
            "  python x_dl.py urls.txt --dir D:/videos\n"
            "  python x_dl.py --probe https://x.com/xxx/status/123\n"
            "  python x_dl.py --cookies chrome https://x.com/xxx/status/123\n"
        ),
    )
    ap.add_argument("targets", nargs="*", help="推文链接，或包含链接的 .txt 文件")
    ap.add_argument("--dir", default="downloads", help="保存目录（默认 ./downloads）")
    ap.add_argument("--probe", action="store_true", help="只列出可用清晰度，不下载")
    ap.add_argument(
        "--cookies",
        nargs="?",
        const="chrome",
        default=None,
        metavar="BROWSER",
        help="从浏览器读 cookie（chrome/firefox/edge），用于需要登录的内容",
    )
    ap.add_argument(
        "--proxy",
        default=None,
        metavar="URL",
        help="代理，如 http://127.0.0.1:7897（Clash 默认混合端口）",
    )
    args = ap.parse_args()

    if not args.targets:
        ap.print_help()
        print("\n提示：也可以把推文链接存成 urls.txt 再传进来。")
        return 1

    print(BANNER)
    yt_dlp = ensure_ytdlp()

    cookies_from = None
    if args.cookies:
        cookies_from = (args.cookies, None, None, None)
        print(f"[信息] 使用浏览器 cookie：{args.cookies}")

    urls = [normalize(u) for u in read_urls(args)]
    print(f"[信息] 待处理 {len(urls)} 条链接")

    if args.probe:
        for u in urls:
            probe(yt_dlp, u, cookies_from, args.proxy)
        return 0

    if not shutil.which("ffmpeg"):
        print("[提示] 没检测到 ffmpeg；纯 mp4 仍可下载，m3u8 分片会失败。")

    opts, outdir = build_opts(args, cookies_from)
    ok, bad = 0, 0
    for i, u in enumerate(urls, 1):
        print(f"\n[{i}/{len(urls)}] {u}")
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                ydl.download([u])
            ok += 1
        except Exception as e:
            bad += 1
            msg = str(e).splitlines()[0] if str(e) else repr(e)
            print(f"  ✗ 失败：{msg}")
            if "login" in msg.lower() or "private" in msg.lower() or "404" in msg:
                print("    提示：这条可能需要登录，加 --cookies chrome 再试")

    print(f"\n完成：成功 {ok} 条，失败 {bad} 条。文件在 {outdir.resolve()}")
    return 0 if bad == 0 else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\n已中断。")
        sys.exit(130)
