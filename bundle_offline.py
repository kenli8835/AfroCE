"""Assemble a Windows x64 release with a verified fixed WebView2 runtime."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zipfile

NAME = "AfroCE"
CAB_PATTERN = re.compile(r"Microsoft\.WebView2\.FixedVersionRuntime\.(\d+(?:\.\d+){3})\.x64\.cab", re.I)


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_microsoft(path: Path) -> None:
    env = dict(os.environ, AFROCE_VERIFY_SIGNATURE_FILE=str(path))
    subprocess.run([
        "powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
        "$s = Get-AuthenticodeSignature -LiteralPath $env:AFROCE_VERIFY_SIGNATURE_FILE; "
        "if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch 'CN=Microsoft Corporation,') { exit 1 }",
    ], env=env, check=True)


def reuse_runtime(source: Path, folder: Path) -> tuple[str, dict[str, str]]:
    manifest = json.loads((source / "offline-release.json").read_text(encoding="utf-8"))
    version = manifest["webview2Version"]
    provenance = {key: manifest[key] for key in ("webview2CabSha256", "webview2SourceZipSha256") if key in manifest}
    if (manifest["architecture"] != "x64" or not re.fullmatch(r"\d+(?:\.\d+){3}", version)
            or len(provenance) != 1 or not all(re.fullmatch(r"[0-9a-fA-F]{64}", value)
                                                for value in provenance.values())):
        raise ValueError("已有离线包的运行环境清单无效")
    for directory in ("WebView2Runtime", "fonts"):
        subtree = source / directory
        for file in subtree.rglob("*"):
            if file.is_file():
                name = file.relative_to(source).as_posix()
                if sha256(file) != manifest["files"].get(name):
                    raise ValueError("原离线环境文件校验失败：" + name)
        for name in manifest["files"]:
            if name.startswith(directory + "/") and not (source / name).is_file():
                raise ValueError("原离线环境文件缺失：" + name)
        shutil.copytree(subtree, folder / directory)
    verify_microsoft(folder / "WebView2Runtime" / "msedgewebview2.exe")
    return version, provenance


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True)
    runtime = parser.add_mutually_exclusive_group(required=True)
    runtime.add_argument("--cab", type=Path)
    runtime.add_argument("--reuse-runtime", type=Path, help="含 offline-release.json 的已有 x64 离线目录")
    parser.add_argument("--font", type=Path)
    parser.add_argument("--font-license", type=Path)
    parser.add_argument("--output", type=Path, required=True, help="New package directory containing the ZIP and testable unpacked tree")
    args = parser.parse_args()
    if args.output.exists():
        parser.error("指定一个尚不存在的输出目录")
    cab = args.cab
    if cab:
        match = CAB_PATTERN.fullmatch(cab.name)
        if not match or not args.font or not args.font_license:
            parser.error("使用微软 x64 固定版 CAB，并提供中文字体及许可证")
        version = match[1]
        verify_microsoft(cab)
        provenance = {"webview2CabSha256": sha256(cab)}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.output.parent, prefix=".offline-build-") as tmp:
        staging = Path(tmp) / "output"
        folder = staging / NAME
        folder.mkdir(parents=True)
        if cab:
            expanded = Path(tmp) / "cab"
            expanded.mkdir()
            subprocess.run(["expand.exe", str(cab.resolve()), "-F:*", str(expanded)], check=True,
                           stdout=subprocess.DEVNULL)
            runtime_source = expanded / f"Microsoft.WebView2.FixedVersionRuntime.{version}.x64"
            verify_microsoft(runtime_source / "msedgewebview2.exe")
            (folder / "fonts").mkdir()
            shutil.move(runtime_source, folder / "WebView2Runtime")
            shutil.copy2(args.font, folder / "fonts" / "SourceHanSansSC-Regular.otf")
            shutil.copy2(args.font_license, folder / "fonts" / "OFL.txt")
        else:
            version, provenance = reuse_runtime(args.reuse_runtime, folder)
        for file in ("msedge.dll", "icudtl.dat", "locales"):
            if not (folder / "WebView2Runtime" / file).exists():
                raise ValueError("WebView2 固定版目录缺少 " + file)
        for file in ("SourceHanSansSC-Regular.otf", "OFL.txt"):
            if not (folder / "fonts" / file).is_file():
                raise ValueError("中文字体或许可证缺失：" + file)
        shutil.copy2(args.exe, folder / (NAME + ".exe"))
        (folder / "使用说明.txt").write_text(
            f"{NAME} · Windows x64 离线包\n\n"
            "将 ZIP 完整解压到本机磁盘上当前用户有写权限的目录，然后双击软件 EXE。\n"
            "请保持 WebView2Runtime、fonts 和 offline-release.json 与 EXE 同级。\n"
            f"包内已包含 WebView2 固定版 {version} x64 与中文报告字体，无须联网安装。\n"
            "旧档可在主界面打开，也可在档案页导入副本。加载后可在数据页预览及导出 PDF。\n"
            "VISA/GPIB 连接使用本机已有的 NI/Keysight 等厂商驱动；Prologix 兼容 USB-GPIB 请选择它的 COM 口。\n"
            "旧版程序和数据可继续保存在原位置。\n", encoding="utf-8-sig",
        )
        manifest = {"architecture": "x64", "webview2Version": version, **provenance,
                    "files": {file.relative_to(folder).as_posix(): sha256(file)
                              for file in sorted(folder.rglob("*")) if file.is_file()}}
        (folder / "offline-release.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        archive = staging / f"{NAME}_Windows-x64_离线版.zip"
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
            for file in sorted(folder.rglob("*")):
                if file.is_file():
                    z.write(file, file.relative_to(staging))
        with zipfile.ZipFile(archive) as z:
            for name, expected in manifest["files"].items():
                with z.open(f"{NAME}/{name}") as stream:
                    if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                        raise ValueError("ZIP 文件校验失败 " + name)
        digest = sha256(archive)
        archive.with_suffix(".zip.sha256").write_text(f"{digest}  {archive.name}\n", encoding="utf-8")
        staging.rename(args.output)
    print(f"{archive.name} SHA-256 {digest}")


if __name__ == "__main__":
    main()
