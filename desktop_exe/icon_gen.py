"""从 AfroCE 品牌图生成多尺寸 Windows .ico 图标。"""
from __future__ import annotations

from pathlib import Path

ICON_SIZES = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]


def generate_brand_ico(src_image: Path, dst_ico: Path) -> Path:
    from PIL import Image

    if not src_image.is_file():
        raise FileNotFoundError(f"未找到品牌源图：{src_image}")

    with Image.open(src_image) as img:
        rgba = img.convert("RGBA")
        w, h = rgba.size
        side = min(w, h)
        left = (w - side) // 2
        top = (h - side) // 2
        square = rgba.crop((left, top, left + side, top + side))
        dst_ico.parent.mkdir(parents=True, exist_ok=True)
        square.save(dst_ico, format="ICO", sizes=ICON_SIZES)

    return dst_ico


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[1]
    out = generate_brand_ico(
        root / "src" / "assets" / "brand-logo.png",
        Path(__file__).resolve().parent / "brand.ico",
    )
    print(f"已生成品牌图标：{out}")
