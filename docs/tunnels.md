# Tunnel install guide

LLMBridge needs a public HTTPS tunnel only when your AI client runs in a browser
(Claude, ChatGPT, Gemini). Local MCP clients can talk to `127.0.0.1` directly and
need no tunnel.

Two providers are supported. Pick one in **LLMBridge: Configure Connection**.
If a provider is not installed, its card in the wizard shows an **Install**
button that runs the official package-manager command in a visible terminal,
plus a **download page** link and a **refresh detection** button. The commands
below are the same ones the button runs.

---

## ngrok

### 1. Install the ngrok CLI

**Windows** (PowerShell):

```powershell
winget install ngrok -s msstore
```

Alternatives: `scoop install ngrok`, or download the zip from
<https://ngrok.com/download> and add the folder to `PATH`.

**macOS**:

```bash
brew install ngrok
```

**Linux** (amd64; see <https://download.ngrok.com/linux> for arm64):

```bash
curl -LO https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-linux-amd64.tgz
sudo tar xvzf ngrok-v3-stable-linux-amd64.tgz -C /usr/local/bin
ngrok --version
```

### 2. Create a free account and copy the authtoken

1. Sign up at <https://dashboard.ngrok.com/signup>
2. Open <https://dashboard.ngrok.com/get-started/your-authtoken>
3. Copy the token

### 3. Configure the token on this machine

```bash
ngrok config add-authtoken YOUR_TOKEN
```

Verify it was saved:

```bash
ngrok config check
```

Expected output includes `Valid configuration file at .../ngrok.yml`.

> LLMBridge reads this same file automatically, so once the CLI is configured the
> extension finds the authtoken without you pasting it again.

### 4. Optional: reserve a static domain

Free accounts get one reserved domain. Dashboard → **Domains** → **Create
Domain**. Then set it once in VS Code:

- Settings → **`llmbridge.ngrok.domain`** = `your-name.ngrok-free.app`

Without it, each restart gets a random URL and you must re-paste it into your AI
client.

### 5. Reload VS Code and start

1. Command Palette → **Developer: Reload Window** (so the extension sees the
   updated `PATH`)
2. **LLMBridge: Configure Connection** → Public connection → **Ngrok**
3. The panel shows **"Authtoken found in your ngrok CLI config"** and the
   domain prefilled. Continue.

### If ngrok still is not found

- Run `ngrok --version` in a **new** terminal. If that fails, the CLI is not on
  `PATH`.
- Windows: close and reopen VS Code from the Start menu after installing (the
  extension host inherits `PATH` at launch).
- If the panel says *"ngrok native module is not available on this platform"*,
  the bundled SDK binary does not match your platform. The CLI route above is
  the fallback and works the same way.

---

## Cloudflare quick tunnel

No account needed. `trycloudflare.com` URLs are random on every start.

### 1. Install cloudflared

**Windows**: download and run the MSI from
<https://github.com/cloudflare/cloudflared/releases/latest>
(`cloudflared-windows-amd64.msi`), or:

```powershell
winget install --id Cloudflare.cloudflared
```

**macOS**:

```bash
brew install cloudflared
```

**Linux** (choose one):

```bash
# Debian / Ubuntu
curl -LO https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
sudo dpkg -i cloudflared-linux-amd64.deb
```

```bash
# Any distribution, single binary
curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 \
  -o cloudflared
chmod +x cloudflared
sudo mv cloudflared /usr/local/bin/
```

### 2. Verify and select it

```bash
cloudflared --version
```

1. Command Palette → **Developer: Reload Window**
2. Settings → **`llmbridge.public.provider`** = `cloudflare`
3. **LLMBridge: Configure Connection** → Public connection → **Cloudflare quick tunnel**

If `cloudflared` is not on `PATH`, set
**`llmbridge.cloudflared.path`** to its full path (for example
`C:\Program Files\cloudflared\cloudflared.exe`).

---

## Cloudflare: quick vs named tunnel

| | Quick tunnel | Named tunnel |
|---|---|---|
| Account | none | free Cloudflare account + a domain on Cloudflare |
| URL | random `trycloudflare.com`, **changes every restart** | your hostname, **stable across restarts** |
| Setup | nothing | tunnel token + public hostname routed to your local port |
| Field in the panel | leave the token blank | tunnel token + public hostname |

The panel always shows which mode is active at the top of the Cloudflare
fields: "Current mode: quick tunnel, random URL..." or "Current mode: named
tunnel at https://...".

## Cloudflare named tunnel (stable hostname, optional)

Quick tunnels give a random `trycloudflare.com` URL on every start. If you own a
domain on Cloudflare, a **named tunnel** gives you a stable hostname instead.
It needs a free Cloudflare account.

1. **Pick a fixed local port.** Named tunnels route to a specific port, so set
   **`llmbridge.mcp.port`** to something stable, for example `8765`.
2. In the Cloudflare dashboard, open **Zero Trust → Networks → Tunnels →
   Create a tunnel → Cloudflared**, name it, and copy the **token** shown in the
   install command (the long `eyJ...` string).
3. On the tunnel's **Public Hostname** tab, add a hostname
   (for example `llmbridge.example.com`) and point the service at
   `http://localhost:8765` (the port from step 1).
4. In VS Code, **LLMBridge: Configure Cloudflare tunnel** (or the wizard's
   Cloudflare card) and paste the token and hostname. The token is stored in
   VS Code SecretStorage.
5. Continue. LLMBridge runs `cloudflared tunnel run --token …` and uses the
   hostname as the public endpoint. The self-check confirms the route end to end.

Leaving the token blank keeps quick-tunnel behavior: no account, random URL per
start.

---

## Checking it worked

After Continue, the status bar should read **`LLMBridge: Connected`** and the
panel **Tunnel verified** once the self-check passes. If it says
*Tunnel unverified*, the tooltip names the failing layer (token rejected, URL
unreachable, unexpected status).

- **LLMBridge: View Audit Log** shows `tunnel_start`, `tunnel_verified`, or
  `tunnel_verify_failed` entries with the reason.
- The public URL is in the panel's **MCP endpoint** box.
