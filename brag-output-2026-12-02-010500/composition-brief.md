# Hyperframes Composition Brief: LLMBridge

## Objective

Create a 20-second launch-style brag video for LLMBridge — the VS Code extension that turns the open workspace into a secure MCP server for Claude, ChatGPT, and Gemini. Angle: open on the OAuth wall every web-AI user hits, then show the one-minute escape with the product's real UI.

## Output

- Composition directory: `brag-output-2026-12-02-010500/composition/`
- Rendered video: `brag-output-2026-12-02-010500/brag.mp4`
- Format: landscape — 1920x1080
- Duration: 20 seconds

## Source Material

- Project root: `/home/botbox/Code/dart_learning/LLMBridge` (branch `gh-pages` = the site; `main` = the extension)
- Primary files read: `index.html`, `styles.css`, `README.md` (extension README on main), the extension's real UI components (`src/ui/connectorPanel.ts`, `src/ui/statusBar.ts`, `src/extension.ts`), the real tool list (`src/tools/allTools.ts`)
- Product name: LLMBridge
- Tagline / strongest claim: **"Your browser AI. Your local code."** — secondary: **"Free, MIT, local-first — the MCP server runs inside VS Code."**
- Key UI moments to recreate (all from the real product):
  - The ChatGPT connector form stuck on **"Couldn't discover OAuth settings"** with `Authentication: OAuth` → flipped to **No authentication**
  - The connector panel's primary action reading **"Start server"** while stopped
  - The status bar receipt **`LLMBridge: Connected ✓`** (tunnel self-check verified)
  - The VS Code approval modal: **"LLMBridge wants to run a command: npm test"** with **Allow**
  - The 8 tool-domain chips: Files 7 · Git 6 · Terminal 1 · Processes 6 · Diagnostics & tests 2 · HTTP 1 · Context 2 · Workspace 4
- Copy that must appear verbatim:
  - "Couldn't discover OAuth settings."
  - "No authentication"
  - "This URL is a password."
  - "Eight domains. One endpoint."
  - "LLMBridge wants to run a command: npm test"
  - "A remote AI can never approve its own request."
  - "Your browser AI. Your local code."
  - "Free · MIT · local-first"

## Creative Direction

- Tone preset: **polished**
- Creative direction: **a quiet premium product film for a developer tool — calm confidence, one switch nobody knows about, a human always in the loop**
- Interpretation: 5 scenes, longer holds, fast-in-then-HOLD motion, soft crossfades/slides, typography-led, dry situational humor only in the OAuth moment
- Angle: the OAuth dead end is the universal entry point; the fix + the approval modal are the product's real differentiators; honest limits are stated in copy, not hidden
- Hook: the frozen ChatGPT form with "Couldn't discover OAuth settings." — the Authentication dropdown flips to "No authentication"
- Outro: the bridge motif draws itself → wordmark → tagline → "Free · MIT · local-first"
- Avoid: generic SaaS language ("streamline", "supercharge"), abstract motion-graphics filler, waveform/equalizer visuals, strobing, rainbow palettes, emoji

## Visual Identity

- Background: `#FAFAF8` (cards `#FFFFFF` on `#F3F2EC` alt sections)
- Text: `#0B0D10` ink, `#5C6360` muted
- Accent: `#3E7A56` (leaf), strong `#2F6344`, tint `#EAF1EA`
- Lines: `#E3E1D8` / `#CFCCC0`, code chip `#EFEEE7`
- Display font: system-ui / -apple-system / Segoe UI stack, weight 650+, tight tracking (-0.02em)
- Body font: same stack, regular; URLs and code in ui-monospace
- Visual references from the project: the bridge motif (arch + deck) from `assets/icon.png` and the site hero; the site's 4×2 tool-card grid; the connector panel's status-dot + pill language; the status bar item styling

## Storyboard

Contract: `brag-output-2026-12-02-010500/brag-plan.md` (scene-by-scene, 20.0s total).

1. **The wall** — 3.5s — recreated ChatGPT form; the error line reads; cursor flips Authentication to "No authentication" with a soft tick
2. **One URL** — 4.5s — `https://your-domain.ngrok-free.app/mcp?access_token=local_a91f…` types itself, tail masked; accent border settles; "This URL is a password."
3. **Eight domains** — 4.5s — 8 domain chips arrive one by one (4×2 grid) with counts; hold; "Eight domains. One endpoint."
4. **The human in the loop** — 4.5s — VS Code approval modal (Allow/Deny), cursor clicks Allow, output streams `Tests 21 passed`; status bar receipt `LLMBridge: Connected ✓` above; "A remote AI can never approve its own request."
5. **The bridge** — 3.0s — motif strokes on, wordmark lands, tagline + "Free · MIT · local-first"

## Audio

- Audio role: **warm corporate bed, restrained**
- Audio arc: quiet groove builds under scenes 1–3 → single lift on the 18.0s strong cue (status receipt) → settle under the wordmark → 0.5s fade
- Music: `assets/music/happy-beats-business-moves-vol-10-by-ende-dot-app.mp3` (bundled with `/brag`, ~110 BPM, 60s)
- Music treatment: fade-in 0.4s from 0; bed under copy; no ducking needed (no VO); gentle fade-out at 20s
- Music cue guidance: bundled preset `cues/happy-beats-business-moves-vol-10-by-ende-dot-app.music-cues.json` — strong beats **15.82s, 18.01s, 18.55s**; beat grid ≈0.55s spacing. Lock: status-bar receipt ≈18.0s, wordmark/bridge ≈18.5s (±0.15s). Beat grid for accents only — never for sequential text.
- Audio-reactive treatment: **none or near-none** — ceiling is a restrained brightness lift on the accent rule at the strong cue; no waveform bars, no pulsing cards
- Audio-coupled moments:
  - Scene 1: dropdown flip — soft tick on the click frame
  - Scene 2: URL typing — low key ticks under the bed; soft chime as the accent border settles
  - Scene 3: chip arrivals — one quiet chime per chip (8 total, descending gain), silence under the hold line
  - Scene 4: Allow click — soft whoosh; output arrives on the following beat
  - Outro: arch stroke-on ticks; wordmark lands on the 18.5s strong cue with a low soft hit
- SFX selection guidance: motion-matched, sparse, professional restraint; prefer low high-frequency-risk files for repeated moments; SFX on sequential events fire exactly at the visual timestamp
- SFX analysis guidance: use `/brag`'s `assets/sfx/sfx-analysis.md` when selecting files
- Audio files: music copied to `composition/assets/music/`; SFX chosen by Hyperframes after animation exists

## Hyperframes Instructions

Load `hyperframes-core`, `hyperframes-animation`, `hyperframes-creative`, `hyperframes-keyframes`, `hyperframes-cli`. `/brag` is its own workflow: do not enter the `hyperframes` entry-point interview or route into its generic promo workflow. Prefer native Hyperframes conventions.

- Show real UI: the connector form, the tool-domain grid, the approval modal, the status bar — all faithful recreations in the product's palette
- All text readable: hook line holds ≥1.2s; labels ≥0.8s settled; sentences ≥0.3s/word
- Duration 15–25s (target 20.0s)
- ≥1 strong-cue lock (±0.15s, marked `// beat-locked`); sequential chips snap to the beat grid (±0.10s, marked `// beat-grid`) or use natural timing where readability beats sync
- `hyperframes check` must pass before render