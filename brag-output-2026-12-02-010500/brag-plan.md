# Brag Plan: LLMBridge

## What is this app?

A free, MIT-licensed VS Code extension that turns the folder you have open into a secure MCP server your browser AI — Claude, ChatGPT, or Gemini — can actually call, while your code, terminal, and git history stay on your machine.

## The angle

Every person who tries to connect a web AI to their local machine hits the same wall in the same 60 seconds: **ChatGPT asks for an OAuth server that doesn't exist.** The connector form opens on "Couldn't discover OAuth settings", lists client secrets and token endpoints, and people walk away believing local tools can't work with their chat. LLMBridge's whole design says the opposite: *there is no OAuth server, the token in the URL is the authentication, choose "No authentication".*

The video opens on that wall and walks the viewer through the one-minute escape: start the server, copy one URL, paste it, approve in VS Code. The hook is the relief of recognition.

Secondary angle, the honest one: this is not an autonomous agent. A human approves every destructive action. That modal is not a bug in the video — it's the product.

## Hook (first 2-3 seconds)

Cold open on the ChatGPT custom-connector form, close enough to read: the field `https://example.com/mcp`, and a small red-tinted line — **"Couldn't discover OAuth settings."** A beat of stillness. Then a cursor slides to the Authentication dropdown, which reads **OAuth**, and switches it to **No authentication**. (This is the exact screenshot people post when they give up.)

## Key moments (the middle)

- **The URL types itself** character by character into the connector field: `https://your-domain/mcp?access_token=local_…` — with the token visibly treated as a secret (a masked tail), reinforcing "this URL is a password".
- **29 tools arrive one by one** across the 8 domain chips — Files, Git, Terminal, Processes, Diagnostics, HTTP, Context, Workspace — each chip appearing with its count, settling into a grid. (After ~10 chips arrive, hold the grid: the point is *volume*, not a slot machine.)
- **The approval modal** — recreated VS Code modal: "LLMBridge wants to run a command: `npm test` in llmbridge" with an **Allow** button. Cursor clicks. This is the differentiator: a remote AI can never approve its own destructive request.
- **The status bar receipt**: `LLMBridge: Connected ✓` — the tunnel self-check passed, shown as the thing that proves it works.

## Outro / punchline

The bridge motif from the icon draws itself (the arch strokes on, then the deck), the wordmark **LLMBridge** lands, and the tagline settles: **"Your browser AI. Your local code."** Under it, small: `Free · MIT · local-first`.

## User flow worth showing

This is the centerpiece — the real flow from the real product, in order:

1. **VS Code sidebar → Start** — the connector panel's primary button reads "Start server" while stopped
2. **Tunnel picker** — ngrok chosen; the status bar flips to "Connected" then "Connected ✓" after the end-to-end self-check
3. **Copy endpoint** — one command copies the full URL with the token
4. **Paste into ChatGPT** — Authentication: No authentication (the fix)
5. **Tools discovered → tool call → modal approval → command runs**

The video shows beats 1→5 compressed, with 4 and 5 given the most screen time (they are where people get stuck and where the value lands).

## Tone

- Preset: **polished**
- Creative direction: **a quiet premium product film for a developer tool — the calm confidence of "this just works, and here is the one switch nobody knows about"**
- Interpretation: 3–4 scenes with longer holds; motion is fast-in then HOLD (never fast-in-then-gone); soft crossfades and slides, no flash cuts; typography does the talking; humor is dry and situational (the OAuth moment), never a gag.

## Format: landscape — 1920x1080
## Duration: 20 seconds

## Visual identity (from the project)

- Background: `#FAFAF8` (warm off-white)
- Alt background: `#F3F2EC` (section-alt)
- Ink / text: `#0B0D10`
- Muted text: `#5C6360`
- Accent: `#3E7A56` (muted leaf green) with `#2F6344` for hover/strong and `#EAF1EA` as the tint
- Lines: `#E3E1D8`, strong `#CFCCC0`, code chip bg `#EFEEE7`
- Display font: system-ui / -apple-system stack (bold, tight letter-spacing)
- Body font: same stack, regular; code/URL in ui-monospace
- Strongest visual element: the bridge motif (arch + deck) — present in the icon, the hero of the site, and the OG card. The video echoes it: Scene 4's status receipt sits under a thin bridge rule; the outro draws it.

## Share copy (draft)

> You already pay for ChatGPT Plus or Claude Pro. LLMBridge lets that same chat read, edit, and run your actual repository — local-first, free, MIT. (And when ChatGPT says "couldn't discover OAuth settings": choose No authentication. The token goes in the URL.)

## Audio direction

- Role: **warm corporate bed, restrained** — the track carries momentum, nothing competes with the copy
- Music: bundled `happy-beats-business-moves-vol-10-by-ende-dot-app.mp3` (109.96 BPM, 60s)
- Music treatment: start at 0 with a 0.4s fade-in, bed at roughly -14 LUFS under VO-free narration; the first 15s are the groove build, so scenes 1–3 ride the build and the final wordmark + bridge land on the strong cues from 18.0s
- Music cue guidance: strong beats at **15.82s, 18.01s, 18.55s** — the status-bar receipt targets ~18.0s and the wordmark/bridge reveal targets ~18.5s; beat grid ~0.55s spacing (110 BPM) is for accents only, never for sequential text
- Audio-reactive treatment: **none or near-none** — a restrained brightness lift on the accent rule at the strong cue is the ceiling; no waveform bars, no pulsing cards
- SFX posture: **sparse and motion-matched** — one soft UI tick on the OAuth→No-authentication switch, light key ticks under the URL typing (low, mixed under music), a gentle arrival chime per domain chip (capped — not 29 chimes), one soft confirmation whoosh on the Allow click
- Audio-coupled moments: the dropdown switch (tick), the URL typing (ticks), the chip arrivals (chimes), the Allow click (whoosh)
- Restraint rule: no risers, no impacts on scene cuts, nothing that makes a 20-second video feel like a game trailer; the dry OAuth line must be readable in silence-friendly mix

## Storyboard

### Scene 1 — The wall — 3.5s

The ChatGPT add-connector form, recreated in the site's palette: off-white card, thin border, `Connection: https://example.com/mcp`, and the red-tinted line **"Couldn't discover OAuth settings."** Hold 1.2s so it reads. Then the cursor slides down to a row labelled `Authentication: OAuth` and flips it to **No authentication** with a single soft tick. Copy out: nothing else — this scene is one switch.

Sequential/interaction: yes — cursor move + dropdown flip are simulated; the OAuth line enters first and holds.
Audio intent: the small shame of the error line, then the relief of the click.
Audio-coupled idea: dropdown flip tick on the click frame.
Music: groove build, bed only.
Transition mood: clean → Scene 2 (soft crossfade, 0.3s)

### Scene 2 — One URL — 4.5s

The same form, now healthy. The URL field types itself character by character: `https://your-domain.ngrok-free.app/mcp?access_token=local_a91f…`, with the tail masked after eight characters. As typing completes, the field border settles to the accent green and a small line appears under it: **"This URL is a password."** The copy stays.

Sequential/interaction: yes — typed text; the masked tail appears with the last keystroke.
Audio intent: mechanical, precise, quiet — keys under the bed.
Audio-coupled idea: key ticks synced to visible characters; a single soft chime as the accent border settles.
Music: bed continues building.
Transition mood: soft → Scene 3

### Scene 3 — 29 tools — 4.5s

Full-bleed off-white. Domain chips arrive one by one in a 4×2 grid — Files 7, Git 6, Terminal 1, Processes 6, Diagnostics & tests 2, HTTP 1, Context 2, Workspace 4 — each chip drawing in with a quiet chime, the count in the muted accent. After the last chip lands, a single line under the grid: **"Eight domains. One endpoint."** Hold. (Chips 1–8 arrive across ~2.5s, then the set holds ~1.2s — this is the volume beat, not a race.)

Sequential/interaction: yes — chip-by-chip reveal, then hold.
Audio intent: the quiet satisfaction of a checklist completing.
Audio-coupled idea: one chime per chip (8 total, descending in gain), then silence under the hold line.
Music: beat grid accents only.
Transition mood: clean → Scene 4

### Scene 4 — The human in the loop — 4.5s

The recreated VS Code modal, centered, the only saturated thing on screen: **"LLMBridge wants to run a command: `npm test` in llmbridge"** with two buttons, **Allow** and **Deny**. Cursor moves to Allow and clicks — one soft whoosh — and beneath the modal a terminal line streams in: `Tests 21 passed`. Above the modal, the VS Code status bar as the receipt: **`LLMBridge: Connected ✓`**. Copy under: **"A remote AI can never approve its own request."**

Sequential/interaction: yes — cursor to Allow, click, then output streams.
Audio intent: decisive and calm — this is the trust moment.
Audio-coupled idea: click whoosh on the Allow frame; output arrives on the following beat.
Music: strong cue at 18.0s rides the status-bar receipt.
Transition mood: soft → Outro

### Outro — The bridge — 3.0s

The bridge motif from the icon draws itself center-screen: the arch strokes on (0.6s), the deck follows (0.3s), then the wordmark **LLMBridge** lands above the tagline **"Your browser AI. Your local code."**, and beneath it, small and muted: `Free · MIT · local-first`. Hold 1.2s on the complete lockup.

Sequential/interaction: yes — arch, then deck, then wordmark/tagline.
Audio intent: land, settle, done.
Audio-coupled idea: stroke-on ticks on the arch; wordmark lands on the 18.5s strong cue with a low soft hit; no riser.
Music: bed holds to the end, gentle 0.5s fade at 20s.

**Music mood for this video:** warm corporate groove (vol-10, ~110 BPM), restrained.
**Audio summary:** a bed that builds quietly for 18 seconds while the OAuth switch, the typed URL, and the chip grid do the work, lifts once on the strong cue as the status receipt appears, and settles under the wordmark.