# LLMBridge: website

Static site for the LLMBridge VS Code extension. No build step, no framework, no dependencies: `index.html` + `styles.css` + `assets/`.

This branch exists so the open-source repository (`main`) stays pure extension code.
Site copy is reviewed here, by PR to this branch.

## Files

| File | Purpose |
|---|---|
| `index.html` | Single-page site: hero, how it works, tool grid, comparison, money, limits, security, connect, FAQ |
| `styles.css` | All styling. Palette: `#FAFAF8` page, `#0B0D10` ink, `#3E7A56` muted leaf accent |
| `assets/icon.png` | Extension icon (copied from `main:images/icon.png`) |
| `assets/og.png` | Social share card, 1200×630 (regenerate: `python3 scripts/og_card.py`, needs Pillow) |
| `assets/videos/` | Four silent 1080p H.264 walkthroughs (setup, Claude, ChatGPT, Gemini), re-encoded at CRF 23 with `+faststart`, plus one poster each |

## Deploy (Cloudflare Pages, free)

1. Cloudflare dashboard → Workers & Pages → Create → Pages → Connect to Git
2. Repository `BOT-HARI-01/LLMBridge`, production branch `gh-pages`
3. Build command: **none** · Output directory: `/`
4. Project name: `llmbridge` → the site lands on `https://llmbridge.pages.dev`
5. Later: buy a domain and add it as a Custom Domain, no repo changes needed

Alternative: GitHub Settings → Pages → branch `gh-pages` (serves at
`bot-hari-01.github.io/LLMBridge`). `.nojekyll` is present for that path.

## Editing rules

- No emojis, no color blocks, no external icon libraries, inline SVG only
- Keep claims checkable: link to `docs/connecting.md` and `SECURITY.md` on `main` rather than duplicating them
- The comparison table stays product-agnostic on pricing; link out instead of asserting numbers
- Regenerate `assets/og.png` when the wordmark or tagline changes