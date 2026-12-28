"""
为原始 icon.ico 补充 Windows 11 任务栏缺失的 24x24 尺寸

原 ICO 尺寸：16, 32, 48, 64, 128, 256
Windows 11 任务栏默认用 24x24，缺少该尺寸导致缩放模糊。

用法：python add_ico_sizes.py
"""

import io
import os
import struct
from PIL import Image, ImageFilter

BASE = os.path.dirname(os.path.abspath(__file__))
ICO_PATH = os.path.join(BASE, "src-tauri", "icons", "icon.ico")
SRC_PATH = os.path.join(BASE, "src-tauri", "icons", "icon@512.png")


def read_ico_entries(path: str) -> tuple[list, bytes, int]:
    with open(path, "rb") as f:
        data = f.read()
    count = struct.unpack_from("<H", data, 4)[0]
    entries = []
    max_end = 6 + count * 16
    for i in range(count):
        off = 6 + i * 16
        w, h, colors, reserved, planes, bpp, size, offset = \
            struct.unpack_from("<BBBBHHII", data, off)
        img_data = data[offset:offset + size]
        entries.append({
            "w": w, "h": h, "bpp": bpp,
            "data": img_data,
        })
        end = offset + size
        if end > max_end:
            max_end = end
    header = data[:6]  # reserved(2) + type(2) + count(2)
    return entries, header, max_end


def write_ico(entries: list, path: str):
    count = len(entries)
    new_header = struct.pack("<HHH", 0, 1, count)
    offset = 6 + count * 16
    all_data = b""
    dir_entries = []
    for e in entries:
        w = e["w"]
        d = e["data"]
        b_wh = w if w < 256 else 0
        dir_entry = struct.pack(
            "<BBBBHHII", b_wh, b_wh, 0, 0, 1, 32, len(d), offset,
        )
        dir_entries.append(dir_entry)
        all_data += d
        offset += len(d)
    with open(path, "wb") as f:
        f.write(new_header + b"".join(dir_entries) + all_data)
    print(f"ICO: {path} ({count} entries)")


def gen_png(src: Image.Image, size: int) -> bytes:
    img = src.resize((size, size), Image.LANCZOS)
    if size <= 48:
        img = img.filter(ImageFilter.UnsharpMask(radius=0.4, percent=120, threshold=2))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def main():
    src = Image.open(SRC_PATH).convert("RGBA")
    entries, _, _ = read_ico_entries(ICO_PATH)

    existing = {e["w"] for e in entries}
    print(f"现有尺寸: {sorted(existing)}")

    to_add = [24]
    for s in to_add:
        bw = s if s < 256 else 0
        if bw not in existing:
            data = gen_png(src, s)
            entries.append({"w": bw, "h": bw, "bpp": 32, "data": data})
            print(f"  + {s}x{s}")
        else:
            print(f"  - {s}x{s} 已存在")

    write_ico(entries, ICO_PATH)


if __name__ == "__main__":
    main()
