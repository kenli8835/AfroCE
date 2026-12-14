"""构建 AfroCE 独立桌面 EXE：release/AfroCE-v<版本号>.exe。"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent
BUILD_TMP = Path(tempfile.gettempdir()) / "afroce-exe-build"
WORK_DIR = BUILD_TMP / "work"
CACHE_DIR = BUILD_TMP / "cache"
APP_NAME = "AfroCE"


def write_windows_version(version: str, exe_name: str, display_name: str):
    major, minor, patch = map(int, version.split("."))
    nums = (major, minor, patch, 0)
    output = BUILD_TMP / "version-info.txt"
    output.write_text(f"""VSVersionInfo(
  ffi=FixedFileInfo(filevers={nums}, prodvers={nums}, mask=0x3f, flags=0,
                    OS=0x40004, fileType=1, subtype=0, date=(0, 0)),
  kids=[
    StringFileInfo([StringTable('040904b0', [
      StringStruct('FileDescription', {display_name!r}),
      StringStruct('FileVersion', {version!r}),
      StringStruct('ProductName', {display_name!r}),
      StringStruct('ProductVersion', {version!r}),
      StringStruct('OriginalFilename', {exe_name!r}),
    ])]),
    VarFileInfo([VarStruct('Translation', [1033, 1200])])
  ]
)""", encoding="utf-8")
    return output



def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clean", action="store_true", help="清理 PyInstaller 临时缓存并重建")
    parser.add_argument("--build-frontend", action="store_true", help="兼容保留参数（现默认构建前端）")
    parser.add_argument("--skip-frontend", action="store_true", help="跳过 npm run build（仅调试用）")
    parser.add_argument(
        "--dist-dir",
        type=Path,
        default=ROOT / "release",
        help="EXE 输出目录（默认 release）",
    )
    opts = parser.parse_args(argv)
    metadata = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    version = metadata["version"]
    exe_stem = f"{APP_NAME}-v{version}"
    display_name = f"{APP_NAME} v{version}"
    exe_name = f"{exe_stem}.exe"

    if not opts.skip_frontend:
        npm_cmd = "npm.cmd" if os.name == "nt" else "npm"
        res = subprocess.call([npm_cmd, "run", "build"], cwd=ROOT)
        if res != 0:
            return res

    dist_dir = ROOT / "dist"
    if not (dist_dir / "index.html").is_file():
        print(f"未找到前端构建产物：{dist_dir / 'index.html'}，请先运行 npm run build 或加 --build-frontend")
        return 1

    from desktop_exe.icon_gen import generate_brand_ico

    ico_path = generate_brand_ico(
        ROOT / "src" / "assets" / "brand-logo.png",
        ROOT / "desktop_exe" / "brand.ico",
    )

    output_dir = opts.dist_dir.resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    BUILD_TMP.mkdir(parents=True, exist_ok=True)

    app_meta = BUILD_TMP / exe_stem / "package.json"
    app_meta.parent.mkdir(parents=True, exist_ok=True)
    app_meta.write_text(json.dumps(metadata), encoding="utf-8")

    bridge_source = ROOT / "tools" / "gpib32.cs"
    csc = Path(os.environ.get("WINDIR", r"C:\Windows")) / "Microsoft.NET/Framework/v4.0.30319/csc.exe"
    bridge = BUILD_TMP / "gpib32.exe"
    subprocess.run([str(csc), "/nologo", "/optimize+", "/target:exe", "/platform:x86",
                    "/out:" + str(bridge), str(bridge_source)], check=True)
    legacy = ROOT / "backend" / "receiver_legacy"

    args = [
        sys.executable,
        "-m",
        "PyInstaller",
        str(ROOT / "desktop_exe" / "launcher.py"),
        "--name",
        exe_stem,
        "--distpath",
        str(output_dir),
        "--workpath",
        str(WORK_DIR),
        "--specpath",
        str(BUILD_TMP),
        "--paths",
        str(ROOT),
        "--paths",
        str(ROOT / "backend"),
        "--version-file",
        str(write_windows_version(version, exe_name, display_name)),
        "--onefile",
        "--windowed",
        "--noconfirm",
        "--icon",
        str(ico_path),
        "--add-data",
        f"{dist_dir};web_dist",
        "--add-data",
        f"{app_meta};app_meta",
        "--add-data",
        f"{ico_path};desktop_exe",
        "--add-data",
        f"{ROOT / 'src/assets/report-logo.png'};report_assets",
        "--add-binary",
        f"{bridge};.",
        "--add-data",
        f"{legacy / 'gpib.py'};receiver_legacy",
        "--add-data",
        f"{legacy / 'ce_scpi.py'};receiver_legacy",
        "--hidden-import",
        "serial",
        "--collect-submodules",
        "webview",
        "--collect-data",
        "webview",
        "--hidden-import",
        "webview.platforms.winforms",
        "--hidden-import",
        "clr",
        "--hidden-import",
        "uvicorn.logging",
        "--hidden-import",
        "uvicorn.loops.auto",
        "--hidden-import",
        "uvicorn.protocols.http.auto",
        "--hidden-import",
        "uvicorn.lifespan.on",
        "--exclude-module",
        "playwright",
        # AfroCE embeds PNG reports and ICO branding. AVIF encoding is unused.
        "--exclude-module",
        "PIL.AvifImagePlugin",
        "--exclude-module",
        "PIL._avif",
        "--exclude-module",
        "numpy",
        "--exclude-module",
        "pandas",
        "--exclude-module",
        "matplotlib",
        "--exclude-module",
        "tkinter",
    ]
    if opts.clean:
        args.append("--clean")

    env = dict(os.environ, PYINSTALLER_CONFIG_DIR=str(CACHE_DIR))
    res = subprocess.call(args, cwd=ROOT, env=env)
    if res != 0:
        return res

    exe_path = output_dir / exe_name
    size_mb = exe_path.stat().st_size / (1024 * 1024)
    print(f"构建完成：{exe_path} ({size_mb:.2f} MB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
