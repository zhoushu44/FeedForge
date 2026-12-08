#!/usr/bin/env python3
"""带密码的免交互部署（scp + docker compose rebuild）。

等价于 deploy.ps1，但走 paramiko，因此不需要 sshpass/plink，也不需要手工输密码。
上传前会先把远端要被覆盖的文件备份到 .deploy-backup/<时间戳>/，出问题可以原地回滚。

用法:
  python tools/deploy_ssh.py --host 45.205.27.41 --user root --password '***'
  python tools/deploy_ssh.py ... --files-only      # 只上传不重建
  python tools/deploy_ssh.py ... --remote /opt/soutui-account

密码也可以从环境变量 SOUTUI_DEPLOY_PASSWORD 取（推荐，不留在命令行历史里）。
"""
import argparse
import hashlib
import os
import sys
import time
from pathlib import Path

import paramiko

ROOT = Path(__file__).resolve().parent.parent
SERVER = ROOT / "account-server"

# 与 deploy.ps1 保持一致
ROOT_FILES = ["server.mjs", "payments.mjs", "store.mjs", "operations.mjs", "model-config.mjs"]
WEB_FILES = ["home.html", "home.js", "site.css", "console.html", "console.js",
             "auth.html", "auth.js", "admin.html", "admin.js"]
DOWNLOAD_FILES = ["plugin.zip", "version.json", "plugin.crx", "update.xml"]


def md5(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


def run(client, command, timeout=900, label=""):
    """执行远端命令并流式打印输出。"""
    if label:
        print(f"→ {label}")
    _, stdout, stderr = client.exec_command(command, timeout=timeout, get_pty=True)
    tail = []
    for line in stdout:
        text = line.rstrip()
        if text:
            print("   " + text)
            tail.append(text)
            tail = tail[-40:]
    code = stdout.channel.recv_exit_status()
    err = stderr.read().decode("utf-8", "replace").strip()
    if err:
        print("   [stderr] " + err[:800])
    if code != 0:
        raise SystemExit(f"✗ 命令失败（退出码 {code}）：{command[:120]}")
    return tail


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", required=True)
    parser.add_argument("--user", default="root")
    parser.add_argument("--password", default=os.environ.get("SOUTUI_DEPLOY_PASSWORD", ""))
    parser.add_argument("--port", type=int, default=22)
    parser.add_argument("--remote", default="/opt/soutui-account")
    parser.add_argument("--compose", default="compose.private.yaml")
    parser.add_argument("--files-only", action="store_true")
    args = parser.parse_args()

    if not args.password:
        raise SystemExit("缺少密码：用 --password 或环境变量 SOUTUI_DEPLOY_PASSWORD")

    # 先把要传的东西都确认存在，避免传一半才发现缺文件
    plan = []
    for name in ROOT_FILES:
        src = SERVER / name
        if not src.exists():
            raise SystemExit(f"✗ 缺少文件：{src}")
        plan.append((src, f"{args.remote}/{name}"))
    for name in WEB_FILES:
        src = SERVER / "web" / name
        if not src.exists():
            raise SystemExit(f"✗ 缺少文件：{src}")
        plan.append((src, f"{args.remote}/web/{name}"))
    for name in DOWNLOAD_FILES:
        src = SERVER / "web" / "download" / name
        if not src.exists():
            print(f"⚠ 跳过（本地不存在）：web/download/{name} —— 先跑 pack-plugin.py / crx_pack.mjs")
            continue
        plan.append((src, f"{args.remote}/web/download/{name}"))

    print(f"连接 {args.user}@{args.host}:{args.port} …")
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        client.connect(args.host, port=args.port, username=args.user, password=args.password,
                       timeout=20, allow_agent=False, look_for_keys=False)
    except paramiko.AuthenticationException:
        raise SystemExit("✗ 认证失败：用户名或密码不对")
    except Exception as error:  # noqa: BLE001
        raise SystemExit(f"✗ 连接失败：{error}")
    print("   已连接")

    stamp = time.strftime("%Y%m%d-%H%M%S")
    backup = f"{args.remote}/.deploy-backup/{stamp}"
    run(client, f"mkdir -p {args.remote}/web/download {backup}", label="准备远端目录")
    run(client,
        f"cd {args.remote} && cp -a server.mjs payments.mjs store.mjs operations.mjs model-config.mjs {backup}/ 2>/dev/null; "
        f"cp -a web {backup}/web 2>/dev/null; ls {backup} | tr '\\n' ' '",
        label=f"备份将被覆盖的文件 → {backup}")

    sftp = client.open_sftp()
    total = 0
    for src, dst in plan:
        data = src.read_bytes()
        tmp = dst + ".uploading"
        with sftp.open(tmp, "wb") as handle:
            handle.write(data)
        size = sftp.stat(tmp).st_size
        if size != len(data):
            raise SystemExit(f"✗ 上传不完整：{dst}（{size}/{len(data)}）")
        # 原子替换，避免上传中途被打断留下半个文件
        try:
            sftp.posix_rename(tmp, dst)          # 服务器支持 POSIX rename 时一步覆盖
        except (IOError, OSError, AttributeError):
            if _exists(sftp, dst):
                sftp.remove(dst)
            sftp.rename(tmp, dst)
        total += len(data)
        print(f"   ↑ {dst}  {len(data):,} B  md5={md5(data)[:12]}")
    sftp.close()
    print(f"  共上传 {len(plan)} 个文件，{total:,} B")

    if args.files_only:
        print("（--files-only：跳过重建）")
        client.close()
        return 0

    run(client, f"cd {args.remote} && docker compose -f {args.compose} up -d --build",
        label="重建并启动容器（可能要 1~3 分钟）", timeout=1200)
    run(client, "docker ps --format '{{.Names}}\t{{.Status}}\t{{.Ports}}' | head -5", label="容器状态")
    run(client, "docker logs --since 3m $(docker ps --format '{{.Names}}' | grep -i account | head -1) "
                "2>&1 | grep -E '\\[payments\\]|\\[model-config\\]|Account server' | tail -6 || true",
        label="启动日志关键行")
    client.close()
    print("✓ 部署完成")
    return 0


def _exists(sftp, path):
    try:
        sftp.stat(path)
        return True
    except IOError:
        return False


if __name__ == "__main__":
    sys.exit(main())
