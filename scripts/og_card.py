#!/usr/bin/env python3
"""Regenerate assets/og.png — the social share card (1200x630).

Requires Pillow:  pip install Pillow
Run from the repo root:  python3 scripts/og_card.py
"""
from PIL import Image, ImageDraw, ImageFont

W, H = 1200, 630
BG = (250, 250, 248)      # #FAFAF8 — page
INK = (11, 13, 16)        # #0B0D10 — ink
MUTED = (92, 99, 96)      # #5C6360 — muted
LEAF = (62, 122, 86)      # #3E7A56 — muted leaf accent

BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
REG = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"

img = Image.new("RGB", (W, H), BG)
d = ImageDraw.Draw(img)

# Icon, upper left (copied from main:images/icon.png)
icon = Image.open("assets/icon.png").convert("RGBA").resize((176, 176), Image.LANCZOS)
img.paste(icon, (96, 120), icon)

x = 96

# Wordmark
d.text((x, 330), "LLMBridge", font=ImageFont.truetype(BOLD, 112), fill=INK)

# Leaf rule
d.rectangle([x, 484, x + 96, 492], fill=LEAF)

# Tagline
d.text((x, 520), "Your browser AI. Your local code.", font=ImageFont.truetype(REG, 42), fill=MUTED)

# Supporting line — kept short so it clears the bridge motif on the right
d.text((x, 588), "Free, MIT, local-first — runs inside VS Code.", font=ImageFont.truetype(REG, 28), fill=MUTED)

# Bridge motif, lower right (echo of the icon)
bx0, by0 = 880, 430
d.arc([bx0, by0, bx0 + 250, by0 + 220], start=180, end=360, fill=LEAF, width=9)
d.line([bx0 - 12, by0 + 220, bx0 + 262, by0 + 220], fill=LEAF, width=9)
d.line([bx0, by0 + 220, bx0, by0 + 248], fill=LEAF, width=7)
d.line([bx0 + 250, by0 + 220, bx0 + 250, by0 + 248], fill=LEAF, width=7)

# Top accent line
d.rectangle([0, 0, W, 10], fill=LEAF)

img.save("assets/og.png", "PNG")
print("wrote assets/og.png", img.size)