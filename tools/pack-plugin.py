#!/usr/bin/env python3
"""Build the downloadable plugin package.

Zips plugin-lite/ into account-server/web/download/plugin.zip (the same bytes the
container serves at /download/plugin.zip) and refreshes version.json so the site
can show the version and size without a rebuild.

Usage: python tools/pack-plugin.py [--notes "一句话说明"]
"""
import argparse
import json
import pathlib
import re
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / "plugin-lite"
OUT = ROOT / "account-server" / "web" / "download"
SKIP_SUFFIX = (".test.cjs",)
SKIP_DIRS = {"node_modules", ".git", "__pycache__"}
SKIP_NAMES = {"package.json", "package-lock.json"}


def wanted(path: pathlib.Path) -> bool:
    if any(part in SKIP_DIRS for part in path.parts):
        return False
    if path.name in SKIP_NAMES or path.name.endswith(SKIP_SUFFIX):
        return False
    return path.is_file()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--notes", default="")
    args = parser.parse_args()

    manifest = json.loads((SRC / "manifest.json").read_text(encoding="utf-8"))
    version = manifest["version"]

    # 防呆：版本号没变就等于「没有新版」。客户端是靠 version 比较来决定要不要提示的，
    # 忘了改 manifest 里的 version 会打出新包却谁也不会更新 —— 这种错很难从现象上看出来。
    previous_version = ""
    try:
        previous_version = str(json.loads((OUT / "version.json").read_text(encoding="utf-8")).get("version") or "")
    except Exception:
        pass
    if previous_version and previous_version == version:
        print(f"⚠ 版本号没变（仍是 {version}）：客户端不会收到更新提示。"
              f"请先递增 plugin-lite/manifest.json 的 version 再打包。")
    elif previous_version:
        print(f"版本 {previous_version} -> {version}：发布会触发客户端更新提示")

    # 面板标题上的版本徽标：popup.html 里的静态兜底文字跟 manifest 对齐，
    # 这样 JS 没跑起来时也不会显示旧版本号（正常路径由 popup.js 现读 manifest）。
    popup = SRC / "popup.html"
    html = popup.read_text(encoding="utf-8")
    synced, count = re.subn(r'(id="buildId">)v?\d[\d.]*(<)', rf'\g<1>v{version}\g<2>', html)
    if count and synced != html:
        popup.write_text(synced, encoding="utf-8")
        print(f"popup.html 版本徽标已同步为 v{version}")

    OUT.mkdir(parents=True, exist_ok=True)
    target = OUT / "plugin.zip"
    files = sorted(p for p in SRC.rglob("*") if wanted(p))
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for path in files:
            zf.write(path, arcname=str(path.relative_to(SRC)).replace("\\", "/"))

    size = target.stat().st_size
    info = {"version": version, "size": size, "notes": args.notes or "插件更新"}
    (OUT / "version.json").write_text(json.dumps(info, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"packed {len(files)} files -> {target} ({size} bytes), version {version}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
