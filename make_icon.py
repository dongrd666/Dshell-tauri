# -*- coding: utf-8 -*-
"""Generate the Dshell app icon (stylised D + terminal prompt).

Design:
  - Dark terminal rounded-rect tile background.
  - Large bold "D" letter filled with a blue→cyan gradient (digital/network).
  - Green terminal prompt ">_" to the right, signalling a command line.
  - Subtle lighting / sheen for polish.

Pure-Pillow, 4x supersampled for crisp anti-aliasing.
Outputs:  icon.png (256), icon@512.png, meatshell.ico (multi-size)
"""
import math
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageChops

SS = 4
BASE = 256
S = BASE * SS  # working canvas 1024

OUT_DIR = "."  # script is run from assets/


def lerp(a, b, t):
    return int(round(a + (b - a) * t))


def vgradient(size, top, bot):
    """Vertical gradient RGB image."""
    w, h = size
    col = Image.new("RGB", (1, h))
    px = col.load()
    for y in range(h):
        t = y / (h - 1)
        px[0, y] = (lerp(top[0], bot[0], t),
                    lerp(top[1], bot[1], t),
                    lerp(top[2], bot[2], t))
    return col.resize((w, h))


def hgradient(size, left, right):
    """Horizontal gradient RGB image."""
    w, h = size
    col = Image.new("RGB", (w, 1))
    px = col.load()
    for x in range(w):
        t = x / (w - 1)
        px[x, 0] = (lerp(left[0], right[0], t),
                    lerp(left[1], right[1], t),
                    lerp(left[2], right[2], t))
    return col.resize((w, h))


def load_font(size, bold=True):
    """Load a bold sans-serif font, falling back to mono / default."""
    if bold:
        paths = [r"C:\Windows\Fonts\segoeuib.ttf",
                 r"C:\Windows\Fonts\segoeui.ttf",
                 r"C:\Windows\Fonts\arialbd.ttf",
                 r"C:\Windows\Fonts\consolab.ttf",
                 r"C:\Windows\Fonts\lucon.ttf"]
    else:
        paths = [r"C:\Windows\Fonts\segoeui.ttf",
                 r"C:\Windows\Fonts\consola.ttf",
                 r"C:\Windows\Fonts\lucon.ttf"]
    for path in paths:
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    return ImageFont.load_default()


# ====================================================================
# Canvas
# ====================================================================
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))

# ------------------------------------------------------------------ tile
tile_mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(tile_mask).rounded_rectangle(
    [0, 0, S - 1, S - 1], radius=int(S * 0.22), fill=255)

grad = vgradient((S, S), (30, 30, 46), (18, 18, 28)).convert("RGBA")
img.paste(grad, (0, 0), tile_mask)

# subtle top sheen on the tile
sheen = Image.new("RGBA", (S, S), (0, 0, 0, 0))
ImageDraw.Draw(sheen).ellipse(
    [int(-S * 0.3), int(-S * 0.55), int(S * 1.3), int(S * 0.35)],
    fill=(255, 255, 255, 22))
sheen.putalpha(ImageChops.multiply(sheen.getchannel("A"), tile_mask))
img = Image.alpha_composite(img, sheen)

# ------------------------------------------------------------------ "D" letter
# Use a large bold font for the D – bigger and more prominent
d_font_size = int(S * 0.60)
d_font = load_font(d_font_size, bold=True)
d_text = "D"

# Measure
d_bbox = d_font.getbbox(d_text)
dw, dh = d_bbox[2] - d_bbox[0], d_bbox[3] - d_bbox[1]

# Position the D to the left of center, leaving room on the right for ">_"
d_x = int(S * 0.16) - d_bbox[0]
d_y = int((S - dh) / 2) - d_bbox[1]

# Render D as white text on a temp image, then colour it with a gradient
d_layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
ImageDraw.Draw(d_layer).text((d_x, d_y), d_text, font=d_font, fill=(255, 255, 255, 255))

# Blue→cyan horizontal gradient fill (deeper blue → bright cyan)
d_grad = hgradient((S, S), (0, 100, 255), (0, 220, 255)).convert("RGBA")
d_colored = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d_colored.paste(d_grad, (0, 0), d_layer)

# subtle glow behind D
d_glow = d_layer.filter(ImageFilter.GaussianBlur(S * 0.04))
d_glow_colored = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d_glow_colored.paste(d_grad, (0, 0), d_glow)
d_glow_colored.putalpha(ImageChops.multiply(d_glow_colored.getchannel("A"),
                                             d_glow.getchannel("A")))
img = Image.alpha_composite(img, d_glow_colored)

# Paste the D itself
img = Image.alpha_composite(img, d_colored)

# Highlight on D (subtle top-left reflection)
d_highlight = Image.new("RGBA", (S, S), (0, 0, 0, 0))
dh_mask = d_layer.getchannel("A")
highlight_band = Image.new("L", (S, S), 0)
ImageDraw.Draw(highlight_band).ellipse(
    [int(S * 0.10), int(S * 0.06), int(S * 0.60), int(S * 0.40)],
    fill=255)
highlight_band = ImageChops.multiply(highlight_band, dh_mask)
highlight_band = highlight_band.filter(ImageFilter.GaussianBlur(S * 0.02))
d_highlight.putalpha(highlight_band)
d_highlight.paste((255, 255, 255, 90), (0, 0), d_highlight)
img = Image.alpha_composite(img, d_highlight)

# ------------------------------------------------------------------ ">_" prompt (monospace font for terminal feel)
def load_mono_font(size):
    """Load a monospace font specifically for terminal text."""
    paths = [r"C:\Windows\Fonts\consolab.ttf",
             r"C:\Windows\Fonts\consola.ttf",
             r"C:\Windows\Fonts\lucon.ttf"]
    for path in paths:
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    return load_font(size)  # fallback

prompt_layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
pd = ImageDraw.Draw(prompt_layer)

p_font = load_mono_font(int(S * 0.26))
p_text = ">_"
p_bbox = p_font.getbbox(p_text)
pw, ph = p_bbox[2] - p_bbox[0], p_bbox[3] - p_bbox[1]

# Position to the right of the D, slightly below vertical center
d_right_edge = d_x + dw
p_x = d_right_edge + int(S * 0.035) - p_bbox[0]
p_y = int(S * 0.57) - p_bbox[1]

# dark shadow for legibility
pd.text((p_x + S * 0.008, p_y + S * 0.008), p_text, font=p_font,
        fill=(10, 5, 3, 160))
# bright terminal green (classic CRT green)
pd.text((p_x, p_y), p_text, font=p_font, fill=(60, 255, 80, 255))
prompt_layer = prompt_layer.filter(ImageFilter.GaussianBlur(0.8))

img = Image.alpha_composite(img, prompt_layer)

# ------------------------------------------------------------------ export
img256 = img.resize((BASE, BASE), Image.LANCZOS)
img512 = img.resize((512, 512), Image.LANCZOS)
img256.save("icon.png")
img512.save("icon@512.png")
img.resize((512, 512), Image.LANCZOS).save("icon@1024_preview.png")
img256.save("Dshell.ico", format="ICO",
            sizes=[(256, 256), (128, 128), (64, 64),
                   (48, 48), (32, 32), (16, 16)])
print("OK: icon.png, icon@512.png, Dshell.ico written")
