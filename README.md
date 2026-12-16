# Narrator for Voicebox

Upload a video of people working. Narrator listens to it, shows you the script, and rebuilds the soundtrack with **your cloned voice** from [Voicebox](https://github.com/jamiepine/voicebox).

Narrator is the browser studio and workflow controller. The real Voicebox engine on your Windows laptop does the GPU work. Tailscale gives your phone a private path to the studio.

```text
Android phone (browser + Tailscale)
        │  private HTTPS link, tailnet only
        ▼
Narrator on the Windows laptop (Node.js, access code, proxy, diagnostics)
        │  http://127.0.0.1:17493
        ▼
Voicebox on the same laptop (Whisper, cloned voice, TTS, mix, FFmpeg MP4)
```

## What it does

1. **Clone or pick your voice.** Add a 2–30 second sample (upload or record; 10–20 seconds works well), or pick a voice you already cloned in Voicebox.
2. **Upload a video.** MP4, MOV, MKV, WEBM, or M4V, up to 8 GB.
3. **Review the script.** Narrator transcribes the speech and lets you edit or uncheck every line before anything is voiced.
4. **Render and download.** Voicebox generates your voice line by line, fits each line to its time slot, mixes it with the video, and returns a finished MP4. Preview it in the phone browser and download it to the phone.

By default the original sound stays under your voice (voice-over). Turn **Keep the work sounds** off to remove the original audio completely.

## Requirements

- **Windows laptop with a supported GPU:**
  - [Voicebox](https://github.com/jamiepine/voicebox) desktop app running, with at least one cloned voice.
  - At least one voice model downloaded in Voicebox (**Models** → Chatterbox or Qwen3-TTS 1.7B) and Whisper **base** or **turbo** for transcription.
  - [Tailscale](https://tailscale.com/download) installed and signed in.
  - **Node.js 22 or newer** for Narrator. The local app has no npm dependencies and no build step.
- **Phone:** Chrome, Edge, Safari, or Firefox, plus Tailscale signed in to the **same tailnet** as the laptop.
- The existing gated portal needs only a browser and the owner’s Freebuff sign-in.

## One-time setup for the laptop and phone

### 1. Voicebox on the laptop

Install Voicebox, open it, and clone your voice under **Voices**. In **Models**, download a voice model (Chatterbox or Qwen3-TTS 1.7B) and Whisper base or turbo. Leave Voicebox running.

### 2. Narrator on the laptop

Install Node.js 22 or newer. Then open PowerShell (or Terminal) on the laptop:

```powershell
git clone https://github.com/themantrian-gmail/voicebox-narrator.git
cd voicebox-narrator
npm start
```

Narrator prints its access code. It also saves the code in `.narrator/access-code.txt`. Open `http://localhost:8787` on the laptop once to test it.

On first start Narrator expects Voicebox at `http://127.0.0.1:17493`. Voicebox’s Docker server uses port 17600; if you use Docker, start Narrator with `VOICEBOX_URL=http://127.0.0.1:17600` (PowerShell: `$env:VOICEBOX_URL="http://127.0.0.1:17600"; npm start`).

### 3. Tailscale on both devices

Install Tailscale on the laptop and on the phone. Sign in with the same account on both and make sure Tailscale is connected. Enable **MagicDNS** and **HTTPS certificates** in the Tailscale admin console if they are off (both are on by default for new tailnets).

On the laptop, open **PowerShell as Administrator** and run:

```powershell
tailscale serve --bg 8787
tailscale serve status
```

The second command prints a private HTTPS address like `https://your-laptop.your-tailnet.ts.net`. It works only inside your tailnet. Do **not** use `tailscale funnel`: Funnel makes the studio public.

Keep Narrator’s terminal open. Tailscale Serve keeps running in the background.

### 4. Open it on the phone

1. Turn on Tailscale on the phone.
2. Open the `https://…ts.net` link printed by `tailscale serve status`.
3. Enter the Narrator access code shown in the laptop terminal.

The HTTPS link also lets the phone use its microphone for **Add my voice → Record sample**. A plain `http://` link on the local network cannot use the microphone.

### 5. Use the existing Freebuff portal on the phone

Open **https://voicebox-narrator-xghvd4.freebuff.site** and sign in with the Freebuff account that owns the studio (`themantrian@gmail.com`). The portal still requires that sign-in and owner email.

On the owner page, follow the commands to start Narrator and Tailscale Serve. Paste the `https://…ts.net` link into **Open your private studio on this phone** once. The portal stores that link only in that phone’s browser storage (local storage). It is not saved on the server and is not in the deployed page or public configuration. After that, tap **Open private Narrator**.

## Use the studio

1. **Check the connection.** The status pill at the top right shows **Voicebox ready**, **Needs attention**, or **Voicebox offline**. Tap it to open **Connection details**.
2. **Choose your voice.** Pick a cloned voice, or press **Add my voice** and upload or record a sample. The “What you said” box is optional; if it is empty, Voicebox transcribes the sample. If Voicebox is still downloading a speech model, Narrator tells you instead of starting a clone.
3. **Upload your video.** Choose the narration language and keep or remove the work sounds. Confirm you have permission to use the video and voice.
4. **Create narration.** Narrator uploads the video, separates speech from background when needed, transcribes it, and stops at **Check the script**.
5. **Check the script.** Edit any line. Uncheck a line to leave it in the original audio, not in your voice. Press **Generate narration** and keep the tab open.
6. **Preview and download.** When the MP4 is ready, play it in the page and press **Download narrated MP4**. The file streams from the laptop to the phone. If the phone opens it instead of saving it, use the browser’s Download option or Share → Save.

You can change the language in the studio. Voicebox records the reviewed line text exactly as shown. Automatic shortening is off (`fit_auto: false`), so Narrator does not rewrite your script.

## Tailscale and private connectivity

- Standard setup: Narrator and Voicebox run on the **same Windows laptop**. Voicebox stays on loopback (`127.0.0.1:17493`). Tailscale exposes only Narrator, and only to your tailnet. The phone talks HTTPS to Tailscale Serve, which forwards to Narrator on the laptop.
- Narrator still binds to `0.0.0.0` by default so same-Wi-Fi use continues to work. If you want the tailnet-only path, start Narrator with `$env:HOST="127.0.0.1"; npm start` before running `tailscale serve`. Then only the laptop and Tailscale Serve can reach port 8787.
- If Narrator runs on a **different** computer from Voicebox (advanced), set the Voicebox address to the laptop’s private Tailscale address, for example `http://100.x.x.x:17493`. Voicebox must also accept connections on that address and its Host/Origin guards must allow it. This is not needed for the standard setup.
- Tailscale device keys and account credentials are never handled by Narrator. Keep them in Tailscale. Never paste keys into the studio or the repository.

## Voicebox connection settings

The Voicebox address is configured on the **server**, not in browser JavaScript or the public portal.

1. **Connection dialog (saved on the Narrator server).** Tap the status pill, enter the address under **Voicebox address**, then press **Save address and test**. Narrator saves it in `.narrator/config.json` (mode `0600`, gitignored). The dialog never displays the saved address.
2. **Environment variable.** Set `VOICEBOX_URL` before starting Narrator. This wins over the saved setting; the dialog then shows a note instead of the edit box. Remove the variable and restart to edit from the dialog again.
3. **Default.** `http://127.0.0.1:17493`, which is Voicebox’s local API.

Address rules: use `http://host:port` or `https://host`. Do not put a user name, password, query, fragment, or path in it. For example:

```powershell
$env:VOICEBOX_URL="http://127.0.0.1:17600"; npm start   # Voicebox Docker server
$env:PORT="8788"; npm start                              # Narrator on another port
$env:ACCESS_CODE="your-own-code"; npm start             # choose your own access code
$env:HOST="127.0.0.1"; npm start                         # laptop loopback only, for Tailscale Serve
```

Other server variables: `VOICEBOX_RESPONSE_TIMEOUT_MS` (default 60000; time allowed for Voicebox to start answering a small request), `VOICEBOX_UPLOAD_TIMEOUT_MS` (default 1800000; time allowed for an upload), and `VOICEBOX_STREAM_IDLE_TIMEOUT_MS` (default 120000; stalled download cutoff). Downloads have no total time limit.

## Connection diagnostics

Open **Connection details** from the status pill, the setup banner, or an error screen. **Check again** runs these five checks against the real Voicebox API on the laptop:

| Check | Real Voicebox endpoint | What “Ready” means |
| --- | --- | --- |
| **Backend reachable** | `GET /health` | Narrator reached Voicebox and got Voicebox JSON back. |
| **Voicebox engine available** | `GET /health` | Voicebox reports `status: "healthy"`. A note says whether a GPU is available. |
| **Models available** | `GET /models/status`, `GET /engines` | A Whisper speech model and at least one usable cloned-voice model (`chatterbox-tts`, `qwen-tts-1.7B`, or `qwen-tts-0.6B`) are installed. The dialog lists what is installed and what is missing. |
| **TTS generation available** | Same model list, checked for the selected narration language | An installed cloned-voice model can speak the selected language. If only Qwen is installed and you pick Hindi, it tells you to install Chatterbox or pick another language. |
| **Rendering status** | `GET /dub/capabilities`, `GET /health/filesystem` | FFmpeg is available, the MP4 export stage is present, the data folders are writable, and free disk space is at least 500 MB. |

All checks have short timeouts. If Voicebox does not answer, Narrator stops waiting and says why instead of leaving the dialog spinning.

These are readiness checks. They do not synthesize speech or render a video by themselves. The real acceptance run is: upload a video, review the script, generate narration, render the MP4, preview it, and download it.

The diagnostics reply, health reply, proxy errors, and portal page never include the private backend address. The address stays on the Narrator server, while the chosen private Narrator link stays in the phone browser.

## Long jobs, mobile browsers, and downloads

- Uploading, transcription, generation, and export run as **Voicebox jobs on the laptop**. The phone browser only polls small progress replies, so it stays responsive.
- Polling retries briefly after a dropped reply. A single poll has a 45 second timeout, so a dead network shows an error instead of hanging forever.
- Long uploads, generation jobs, MP4 export, and file downloads are not cut off by a total server timeout. Streaming downloads use backpressure and only stop if the laptop-to-server stream stalls for two minutes.
- Phone preview uses byte-range requests, so seeking and playback work while the MP4 streams from the laptop.
- Download uses a direct same-origin link with an attachment header. It needs no memory copy of the whole video in the browser.
- **Keep the tab open while a job runs.** If the phone locks the screen, the browser may pause its timers; polling resumes when you return to the tab. Do not close the tab or stop Narrator until the download finishes.

## Files and API used

| Step | Narrator server | Voicebox API |
| --- | --- | --- |
| Login | `POST /api/login` with access code, `HttpOnly` cookie | — |
| Connection check | `GET /api/diagnostics?lang=xx` | `/health`, `/models/status`, `/engines`, `/dub/capabilities`, `/health/filesystem` |
| Save backend address | `POST /api/settings/voicebox` | Tests the new address immediately |
| List voices | `GET /api/vb/profiles` | `GET /profiles` |
| Add a voice | `POST /api/vb/profiles`, optional `/transcribe`, `POST /api/vb/profiles/{id}/samples` | `POST /profiles`, `POST /transcribe`, `POST /profiles/{id}/samples` |
| Start a project | `POST /api/vb/dub/projects` (multipart `file` + `payload`) | `POST /dub/projects` |
| Transcribe and split lines | Polls the analyze job | `prepare → separate (if needed) → transcribe → lines` |
| Save the reviewed script | `PATCH /api/vb/dub/projects/{id}/lines` | Sets each kept line’s `translation` (also used for same-language narration) |
| Record your voice | `POST .../generate` and poll | `clone → generate → fit → autofit → mix` |
| Render MP4 | `POST .../export` and poll | `fit → export` |
| Preview / download | `GET /api/vb/dub/exports/{id}/file?inline=1` or `?download=1` | `GET /dub/exports/{id}/file` |

The proxy only accepts requests under `/api/vb/` and checks that each target path stays on the configured Voicebox origin. Browser cookies never go to Voicebox. Only `content-type`, `range`, and `if-range` are forwarded from the browser.

## Security and privacy

- The studio always asks for an access code. It is kept in `.narrator/access-code.txt` (gitignored) or in `ACCESS_CODE`. Sessions use an `HttpOnly`, `SameSite=Lax` cookie; cookies are marked `Secure` behind Tailscale’s HTTPS proxy. Login attempts are rate-limited.
- The saved backend address and access code never appear in page source, status replies, error replies, or front-end JavaScript. No Tailscale credentials exist in this project.
- `.narrator/config.json`, `.narrator/access-code.txt`, and `.env*` are gitignored. Only `.narrator` server configuration holds the backend address.
- Do not port-forward Narrator or use Tailscale Funnel. Use Tailscale Serve (tailnet only) or another private VPN.
- No analytics, fonts, or scripts load from third parties.
- Only clone your own voice, or a voice you have permission to clone. Narrator asks you to confirm this before every project.
- The companion launchpad on Freebuff Sites is public to reach but locked by Freebuff sign-in plus the owner email allowlist (`themantrian@gmail.com`).

## Troubleshooting

| Problem | What to do |
| --- | --- |
| **Status says Voicebox offline** | Open the Voicebox app on the laptop. Check that Tailscale is connected on both devices. Tap the status pill → **Check again**. |
| **Tailscale link will not open on the phone** | Turn on Tailscale on the phone and confirm it is the same account as the laptop. Run `tailscale serve status` on the laptop. Make sure the link starts with `https://` and ends in `.ts.net`. Do not use Funnel. |
| **Connection says Voicebox refused the connection or returned HTTP 403** | Check that Voicebox is on the expected port: desktop `17493`, Docker `17600`. If Narrator runs on another computer, Voicebox must allow that Tailscale address. Standard setup keeps both on the laptop. |
| **Models available is not ready** | In Voicebox → Models, download Whisper base or turbo and Chatterbox or Qwen3-TTS 1.7B. Press **Check again**. |
| **TTS generation is not ready for my language** | Install Chatterbox (it covers more languages), or choose another narration language. Check that a voice profile was cloned from a clear sample. |
| **Rendering status is not ready** | Use the Voicebox desktop installer or install FFmpeg and restart Voicebox. Free disk space on the laptop if it has less than 500 MB. |
| **“Voicebox is downloading a speech model” while adding a voice** | Wait for the model download to finish in Voicebox, or type what you said in the sample box and try again. |
| **A voice model is missing during generation** | Download Chatterbox or Qwen3-TTS 1.7B in Voicebox → Models, then press **Check again** and **Try again**. |
| **No speech found** | Use a clip with clear talking. Music-only clips have nothing to transcribe. |
| **504 or “took too long”** | Keep the laptop awake and on power. Check Tailscale. Run **Check again**. |
| **Phone cannot download the MP4** | Keep the tab open, stay on Tailscale, and check free storage on the phone. If the video opens instead of saving, use the browser menu → Download, or Share → Save. |
| **Port 8787 is already in use** | Start Narrator with `$env:PORT="8788"; npm start`, then use `tailscale serve --bg 8788`. |
| **Forced back to the lock screen** | Sessions last 30 days per Narrator run. Enter the access code from the laptop terminal again. |

## Project layout

```text
public/              Narrator studio (HTML, CSS, JS; no build step)
server.mjs           Access gate, static files, Voicebox proxy, streaming, settings
lib/voicebox.mjs     Backend settings, real Voicebox diagnostics, timeouts
site/                Gated Freebuff portal (Worker + page)
scripts/             Build script for the portal
tests/               Gate, proxy, diagnostics, timeout, and portal tests
tests/helpers/       Mock Voicebox used only by automated tests
site.manifest.json   Manifest for Freebuff Sites
```

## Automated checks

```bash
npm test            # Node test runner, no extra packages needed
npm install         # Only needed for the portal build
npm run build:site  # Bundles site/worker.js into site-dist/
```

The automated tests use a local mock Voicebox server. They prove the gate, proxy, streaming, diagnostics, settings, timeout, and error paths. They do **not** run real Whisper, voice cloning, TTS, or FFmpeg. Run the acceptance workflow on the Windows laptop with the real Voicebox app to verify speech and video output.

The launchpad needs the Freebuff Sites auth variables (`FREEBUFF_CLIENT_ID`, `FREEBUFF_ISSUER`, `APP_ORIGIN`). Freebuff Sites injects them during deploy.

## Private public link

The companion launchpad is already published:

**https://voicebox-narrator-xghvd4.freebuff.site**

It uses **Sign in with Freebuff** and an owner-email allowlist. If you change the owner email, edit `OWNER_EMAILS` in [`site/worker.js`](site/worker.js) and redeploy the site.

## Credits and licences

- Built on the [Voicebox](https://github.com/jamiepine/voicebox) dubbing pipeline by [jamiepine](https://github.com/jamiepine). Voicebox is MIT licensed. Each voice model has its own licence; see the Voicebox README.
- Narrator’s own code is MIT licensed; see [LICENSE](LICENSE).
- “Voicebox” and “Narrator” are used descriptively. This project is a companion app, not an official Voicebox release.
