#!/usr/bin/env python3
"""CRX 独立校验（不依赖 tools/crx_pack.mjs 的实现）。

用 python 的 cryptography 重新算一遍签名和扩展 ID，交叉验证 Node 打出来的 CRX
是不是真的符合 Chromium 的 CRX3 规范 —— 同一个东西用两种语言各实现一次，
同时错在同一个地方的概率很低。

用法: python tmp-cmds/crx_verify.py
"""
import base64
import hashlib
import io
import json
import pathlib
import re
import sys
import zipfile

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding

ROOT = pathlib.Path(__file__).resolve().parent.parent
DOWNLOAD = ROOT / "account-server" / "web" / "download"
CRX = DOWNLOAD / "plugin.crx"
ZIP = DOWNLOAD / "plugin.zip"
XML = DOWNLOAD / "update.xml"
CONTEXT = b"CRX3 SignedData\x00"

fails = []


def check(ok, label, detail=""):
    print(("  [ok]   " if ok else "  [FAIL] ") + label + (("  -> " + detail) if detail else ""))
    if not ok:
        fails.append(label)


def read_varint(buf, i):
    value = 0
    shift = 0
    while True:
        if i >= len(buf):
            raise ValueError("varint 越界")
        byte = buf[i]
        i += 1
        value += (byte & 0x7F) << shift
        if not byte & 0x80:
            return value, i
        shift += 7


def read_fields(buf):
    out = []
    i = 0
    while i < len(buf):
        key, i = read_varint(buf, i)
        field, wire = key >> 3, key & 7
        if wire == 2:
            length, i = read_varint(buf, i)
            out.append((field, buf[i:i + length]))
            i += length
        elif wire == 0:
            value, i = read_varint(buf, i)
            out.append((field, value))
        else:
            raise ValueError("不支持的 wire type %d" % wire)
    return out


def extension_id(spki_der):
    digest = hashlib.sha256(spki_der).digest()[:16]
    return "".join(chr(97 + (b >> 4)) + chr(97 + (b & 0x0F)) for b in digest), digest


def main():
    print("== CRX3 结构 ==")
    data = CRX.read_bytes()
    check(data[:4] == b"Cr24", "magic 为 Cr24")
    version = int.from_bytes(data[4:8], "little")
    check(version == 3, "CRX 版本为 3", str(version))
    header_len = int.from_bytes(data[8:12], "little")
    header = data[12:12 + header_len]
    payload = data[12 + header_len:]

    fields = read_fields(header)
    proofs = [v for f, v in fields if f == 2]
    signed = [v for f, v in fields if f == 10000]
    check(len(proofs) == 1, "有且仅有一个 sha256_with_rsa 证明", str(len(proofs)))
    check(len(signed) == 1, "有且仅有一个 signed_header_data")

    proof = read_fields(proofs[0])
    spki = next(v for f, v in proof if f == 1)
    signature = next(v for f, v in proof if f == 2)
    signed_header = signed[0]

    print("== 签名 ==")
    signed_message = CONTEXT + len(signed_header).to_bytes(4, "little") + signed_header + payload
    public_key = serialization.load_der_public_key(spki)
    try:
        public_key.verify(signature, signed_message, padding.PKCS1v15(), hashes.SHA256())
        check(True, "RSA-SHA256 签名校验通过（PKCS#1 v1.5）")
    except Exception as error:  # noqa: BLE001
        check(False, "RSA-SHA256 签名校验", repr(error))
    check(public_key.key_size == 2048, "公钥长度 2048", str(public_key.key_size))

    print("== 扩展 ID ==")
    ext_id, id_bytes = extension_id(spki)
    crx_id_field = next(v for f, v in read_fields(signed_header) if f == 1)
    check(crx_id_field == id_bytes, "signed_header_data.crx_id 与公钥一致")
    print("     ID = %s" % ext_id)

    print("== 载荷 ==")
    check(payload == ZIP.read_bytes(), "CRX 里的 zip 与 plugin.zip 字节一致")
    with zipfile.ZipFile(io.BytesIO(payload)) as zf:
        names = set(zf.namelist())
        manifest = json.loads(zf.read("manifest.json"))
        for required in ("internal_updater.js", "update_banner.js", "popup.html", "background.js", "background_mcp_loader.js"):
            check(required in names, "包内存在 %s" % required)
        updater = zf.read("internal_updater.js")
        check(len(updater) > 2000, "internal_updater.js 不是空文件", "%d 字节" % len(updater))
        popup_html = zf.read("popup.html").decode("utf-8")
        check('src="update_banner.js"' in popup_html, "popup.html 已引用 update_banner.js")
        check(manifest.get("update_url") == "https://st.86969678.xyz/update.xml",
              "manifest.update_url 正确", str(manifest.get("update_url")))
        check(manifest.get("manifest_version") == 3, "manifest_version 为 3")
        packaged_version = manifest.get("version")
        print("     包内版本 = %s，version_name = %s" % (packaged_version, manifest.get("version_name")))

    print("== update.xml ==")
    xml = XML.read_text(encoding="utf-8")
    check(xml.lstrip().startswith("<?xml"), "是合法 XML 头")
    check("protocol='2.0'" in xml, "声明 protocol 2.0")
    appid = re.search(r"appid='([^']+)'", xml)
    check(appid and appid.group(1) == ext_id, "appid 与 CRX 的 ID 一致", appid.group(1) if appid else "无")
    codebase = re.search(r"codebase='([^']+)'", xml)
    check(bool(codebase) and codebase.group(1).endswith("/download/plugin.crx"), "codebase 指向 CRX",
          codebase.group(1) if codebase else "无")
    # 注意别匹配到 XML 声明里的 version='1.0'，那是文档版本不是扩展版本
    xml_version = re.search(r"<updatecheck[^>]*\bversion='([^']+)'", xml)
    check(bool(xml_version) and xml_version.group(1) == packaged_version,
          "update.xml 版本与包内一致", "%s vs %s" % (xml_version.group(1) if xml_version else "无", packaged_version))

    print()
    if fails:
        print("✗ %d 项不通过：%s" % (len(fails), "；".join(fails)))
        return 1
    print("✓ 全部通过：CRX3 结构、签名、扩展 ID、包内容、update.xml 一致")
    return 0


if __name__ == "__main__":
    sys.exit(main())
