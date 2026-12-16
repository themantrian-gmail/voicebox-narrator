# Narrator for Voicebox

Upload a video of people working. Narrator listens to it, shows you the script, and rebuilds the soundtrack with **your cloned voice** from [Voicebox](https://github.com/jamiepine/voicebox).

![Three steps: choose your voice, upload your video, review and render the narration](https://img.shields.io/badge/voice-your%20own-ff8e63) ![Local first](https://img.shields.io/badge/media-stays%20local-6ee7b7)

## What it does

1. **Clone or pick your voice.** Add a 10–20 second sample (upload or record), or pick a voice you already cloned in Voicebox.
2. **Upload a video.** MP4, MOV, MKV, WEBM, or M4V, up to 8 GB.
3. **Review the script.** Narrator transcribes the speech and lets you edit or uncheck every line before anything is voiced.
4. **Render and download.** Voicebox records your voice line by line, fits each line to its time slot, mixes it with the video, and returns a finished MP4.

By default the original sound stays under your voice (voice-over). Turn **Keep the work sounds** off to remove the original audio completely.

## Requirements

- **[Voicebox](https://github.com/jamiepine/voicebox)** running on the same computer. The desktop app is easiest. Voicebox's Docker server on port 17600 also works.
- At least one voice model downloaded in Voicebox (**Models** → Chatterbox or Qwen3-TTS 1.7B) and Whisper **base** or **turbo** for transcription.
- **Node.js 22 or newer** for Narrator. The local app has no npm dependencies and no build step.
- A modern browser. Use Chrome, Edge, Safari, or Firefox on the same Wi-Fi for phone access.

Voicebox does the heavy work: transcription, voice cloning, speech, fitting, and MP4 muxing. Narrator is the simple studio in front of Voicebox's dubbing API.

## Start locally

```bash
git clone https://github.com/themantrian-gmail/voicebox-narrator.git
cd voicebox-narrator
npm start
```

Open `http://localhost:8787`. On first start Narrator creates an access code and prints it in the terminal. It is also saved in `.narrator/access-code.txt`.

```text
  Voicebox Narrator is running.
  On this computer:  http://localhost:8787
  On your phone:     http://192.168.1.20:8787  (same Wi-Fi)
  Voicebox engine:   http://127.0.0.1:17493
  Access code:       XXXX-XXXX-XXXX
```

Start Voicebox first. Narrator shows **Voicebox connected** when it can reach `http://127.0.0.1:17493`.

### Use it on your phone

1. Keep Voicebox and Narrator running on your laptop.
2. Connect the phone to the same Wi-Fi.
3. Open the **On your phone** address from the Narrator terminal, for example `http://192.168.1.20:8787`.
4. Enter the same access code.

Your phone only controls the studio. Video and voice stay on the laptop.

### Use a different Voicebox address or port

```bash
VOICEBOX_URL=http://127.0.0.1:17600 npm start   # Voicebox Docker server
PORT=8788 npm start                             # Narrator on another port
ACCESS_CODE=your-own-code npm start             # choose your own access code
```

On Windows PowerShell, set variables first: `$env:PORT=8788; npm start`.

## Use the studio

1. **Choose your voice.** Pick a cloned voice from the list, or press **Add my voice**.
   - Upload an audio file or record 10–20 seconds (2–30 seconds allowed).
   - Speak naturally, one voice, no music.
   - The "What you said" box is optional. If it is empty, Narrator asks Voicebox to transcribe the sample.
2. **Upload your video.** Drag it onto the drop zone or browse. Choose the narration language.
3. **Create narration.** Narrator uploads the video, separates speech, transcribes it, and stops at the script review.
4. **Check the script.** Edit any line. Uncheck lines you do not want in your voice. Press **Generate narration**.
5. **Download.** Preview the finished video, then press **Download narrated MP4**.

## Private public link

The companion launchpad is published on Freebuff Sites:

**https://voicebox-narrator-xghvd4.freebuff.site**

It uses **Sign in with Freebuff** and an owner-email allowlist (`themantrian@gmail.com`). Other accounts are turned away. The page is a launchpad: it gives you the commands and a button to open the local Narrator at `http://localhost:8787`.

Why not host the editor itself? Voicebox is a local-first app. It needs your GPU and model files, and your videos and voice should not be uploaded to a cloud server. A hosted page cannot reach `localhost` on your laptop. So the public link guards the door, and the real studio runs on your machine.

If you change the owner email, edit `OWNER_EMAILS` in [`site/worker.js`](site/worker.js) and redeploy the site.

## How it works

Narrator forwards authenticated requests to Voicebox's local API through its own server. The browser never talks to Voicebox directly.

| Step | Voicebox API |
| --- | --- |
| List voices | `GET /profiles` |
| Add a voice | `POST /profiles`, optional `POST /transcribe`, `POST /profiles/{id}/samples` |
| Start a project | `POST /dub/projects` (multipart `file` + `payload`) |
| Transcribe and split lines | Analyze job: `prepare → separate → transcribe → lines` |
| Save the reviewed script | `PATCH /dub/projects/{id}/lines` (sets each line's narration text) |
| Record your voice | `POST /dub/projects/{id}/generate` → `clone → generate → fit → autofit → mix` |
| Render MP4 | `POST /dub/projects/{id}/export` |
| Preview / download | `GET /dub/exports/{id}/file` |

Narrator uses the voice-over background mode (`voice_over`) so original work sounds stay under your voice, or `voice_only` when you turn that off. Automatic shortening is disabled (`fit_auto: false`) so your reviewed script is not rewritten.

## Security and privacy

- The local app always asks for an access code. The code is stored only in `.narrator/access-code.txt` (gitignored) or in `ACCESS_CODE`.
- Sessions use an `HttpOnly`, `SameSite=Lax` cookie. Login attempts are rate-limited.
- The local server binds to `0.0.0.0` so your phone can reach it. Anyone on your network who knows the access code can use it. Do not port-forward it to the internet. For remote access, use a private VPN such as Tailscale, or a tunnel with its own access control.
- Narrator forwards only a small allowlist of request headers to Voicebox. Your browser cookies never go to Voicebox.
- No analytics, fonts, or scripts are loaded from third parties.
- Only clone your own voice, or a voice you have permission to clone. The studio asks you to confirm this before every render.

## Project layout

```text
public/            Local Narrator web app (HTML, CSS, JS; no build step)
server.mjs         Local server: access gate, static files, Voicebox API proxy
site/              Gated launchpad (Cloudflare Worker + page)
scripts/           Build script for the launchpad
tests/             Tests for the proxy, gate, and launchpad worker
site.manifest.json Manifest for Freebuff Sites
```

## Develop the launchpad

```bash
npm install
npm run build:site   # bundles site/worker.js and copies site assets into site-dist/
```

The launchpad needs the Freebuff Sites auth variables (`FREEBUFF_CLIENT_ID`, `FREEBUFF_ISSUER`, `APP_ORIGIN`). Sites injects them during deploy.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| **Voicebox offline** | Start the Voicebox app. Narrator expects its API at `http://127.0.0.1:17493`. Docker uses `17600`; start Narrator with `VOICEBOX_URL=http://127.0.0.1:17600`. |
| **A voice model is missing** | In Voicebox → Models, download Chatterbox or Qwen3-TTS 1.7B, and Whisper base or turbo. Then press **Try again**. |
| **Voice cloning failed** | Use a 2–30 second sample (10–20 is best), one clear voice, steady volume, no music. Type what you said if automatic transcription fails. |
| **No speech found** | Use a video with clear talking. Music-only clips have nothing to transcribe. |
| **This voice cannot speak that language** | Pick another narration language, or add a sample in that language. |
| **Port 8787 is in use** | Run `PORT=8788 npm start`. |
| **Phone cannot connect** | Same Wi-Fi, correct laptop IP, and allow Node through the laptop firewall. Some guest Wi-Fi networks block device-to-device traffic. |
| **Forced back to the lock screen** | Sessions last 30 days per server run. Enter the access code from the terminal again. |

## Credits and licences

- Built on the [Voicebox](https://github.com/jamiepine/voicebox) dubbing pipeline by [jamiepine](https://github.com/jamiepine). Voicebox is MIT licensed. Each voice model has its own licence; see the Voicebox README.
- Narrator's own code is MIT licensed; see [LICENSE](LICENSE).
- "Voicebox" and "Narrator" are used descriptively. This project is a companion app, not an official Voicebox release.
