<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/lockup-horizontal-dark-1920x640.png">
    <img src="assets/brand/lockup-horizontal-light-1920x640.png" alt="SamSUCKS" width="560">
  </picture>
</p>

<p align="center">
  <b>A Plex client for Samsung TVs that doesn't suck.</b><br>
  Smooth scrolling, hardware playback, zero dependencies.
</p>

<p align="center">
  <img src="assets/readme/home.png" alt="SamSUCKS home screen" width="880">
</p>

The official Plex app on Samsung TVs is painfully slow. The same library flies on a
Fire TV or an Apple TV, so the TV isn't the problem; the app is.

On my 75" Samsung Q60B (2022, Tizen 6.5):

| | Official Plex app | SamSUCKS |
| --- | --- | --- |
| Opening the app | about a minute | about a second |
| Typing in search | every letter lags | instant |
| Search results | take forever | appear as you type |

The Plex server answers a search in 30–150 ms, so the server was never the bottleneck.

SamSUCKS is a from-scratch Plex client for Samsung's Tizen TVs, built for speed:

- **Smooth.** About 50 fps while scrolling, with a 17 ms median frame, measured on a 2022 Samsung Q60B.
- **Hardware playback.** It plays files directly through Samsung's video decoder.
  On a real 3,952-item library, 98.7% plays without any transcoding.
- **Quick to start.** Home appears in under a second, and video starts about a second after you press play.
- **Tiny.** Plain JavaScript, no framework, no npm, no build step.

## Install

SamSUCKS targets Samsung consumer Smart TVs from **2019 onward**. The minimum is
**Tizen 5.0 / Chromium 63**. Samsung TV models and firmware differ in which codecs
and sideloading features they support. The original measurements above were made
on a 2022 Q60B. See [Samsung's TV web engine table](https://developer.samsung.com/smarttv/develop/specifications/web-engine-specifications.html).

Keep your TV and computer on the same local network. You'll also need
[Node.js 20 or newer](https://nodejs.org/en/download) on the computer to build the widget
and a Plex account with access to a Plex Media Server.

### Windows 10 and Windows 11

1. Download and extract the [main branch ZIP](https://github.com/Conspiracy2x/samsucks/archive/refs/heads/main.zip).
   Open the extracted folder and double-click **install-windows.bat**.
2. Choose **1. First-Time Setup**. Use the prompts to find Tizen Studio or install
   it from Samsung. In **Package Manager**, install **Web CLI**, **Samsung TV
   Extensions**, and **Samsung Certificate Extension**. Choose an SDK folder you
   can write to. Administrator access is unnecessary for the scripts. If you
   cannot run the Node.js MSI, use the official Windows ZIP and add its extracted
   directory to your user PATH.
3. Pick your TV from the list or enter its IP address. If SDB cannot connect,
   follow the Developer Mode instructions using the **PC address** displayed by
   the installer. Restart the TV and run First-Time Setup again.
4. Select an existing Samsung TV certificate profile or create one using the
   instructions below. If you just installed Node.js, close and reopen the
   installer so it sees the updated PATH.
5. Choose **2. Install SamSUCKS**. The script builds, signs, installs and opens
   the app. The signed package is available at `build\samsucks.wgt`.

Choose **3. Update SamSUCKS** for later builds. Keep the same Samsung author
certificate and package ID so Tizen can retain your Plex session and settings.
**4. Uninstall SamSUCKS** may erase that data. **5. Connect to Samsung TV** can
rediscover TVs and change the saved target. **6. Run Diagnostics** checks the
selected network route, SDK, TCP ports and SDB connection.

Automatic discovery checks the local /24 segment of each eligible IPv4 adapter
(or the smaller configured subnet). Enter the TV's IP manually on larger networks,
or if discovery is blocked. Get it from **Settings → Network → Network Status →
IP Settings** on the TV. To use a custom SDK folder, enter it during setup or run
`powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup.ps1 -SdkPath "D:\Development Tools\tizen-studio"`.

### macOS

1. Install Node.js 20 or newer. Install Tizen Studio for your Mac from the
   [Samsung TV SDK guide](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html)
   if you need the graphical Certificate Manager. Install **Web CLI**, **Samsung TV
   Extensions** and **Samsung Certificate Extension**.
2. In Terminal, change into the extracted repository and run
   `./scripts/setup.sh`. Set `TIZEN_STUDIO` in `.env` if you installed to a custom
   location (quote paths with spaces).
3. Enable Developer Mode and create or select the Samsung TV certificate profile
   as described below. Run `./scripts/deploy.sh` to install and launch.

### Linux

1. Install Node.js 20 or newer, Bash, curl, Perl and the `ip` command. Use an
   Ubuntu version supported by Tizen Studio for the SDK and Certificate Manager.
   The [Samsung TV SDK guide](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html)
   lists the prerequisites and extensions.
2. In the extracted repository run `./scripts/setup.sh`. This can install the
   command-line SDK and extensions if missing. Create your Samsung TV certificate
   in Tizen Studio's graphical Certificate Manager.
3. Enable Developer Mode, select the signing profile, then run
   `./scripts/deploy.sh` to install and launch.

On macOS and Linux, rerun setup after turning on Developer Mode if prompted.
Running deploy again installs in place. The `--no-run` option installs without
launching and `--build-only` builds the unsigned widget contents without a TV.

### Developer Mode and Samsung TV certificates

1. On the TV, press **Home**, open **Apps**, and enter **12345**. Use the remote's
   on-screen number pad if needed.
2. Turn **Developer Mode** on and enter the **computer's** local IPv4 address.
   Select **OK** and restart the TV by holding the Power button until it restarts.
   Look for **Develop mode** at the top of Apps.
3. With the TV connected in Tizen Studio's **Device Manager**, open **Tools →
   Certificate Manager**. Create a **Samsung → TV** profile and sign in to Samsung
   if prompted.
4. Create an author certificate for a first install or import the original author
   certificate for an update. Create a Samsung distributor certificate and add
   the connected TV's **DUID** from Device Manager. Save the profile and back up the
   author certificate securely.
5. In Device Manager use **Permit to install applications** for this TV if the
   option is available. Select the profile in the installer, or set
   `TIZEN_SIGN_PROFILE` in `.env` on macOS and Linux.

Follow [Samsung's certificate guide](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/creating-certificates.html)
for account or DUID registration. On the TV, sign in by scanning the QR code or
entering the code at [plex.tv/link](https://plex.tv/link).

### Opening it later

Press **Home** → **Apps** and scroll to the bottom, where your installed apps are.
To pin it to the home bar, highlight **SamSUCKS**, open its options (hold **OK**) and
choose **Add to Home**.

### Troubleshooting

| Problem | Fix |
| --- | --- |
| Typing 12345 does nothing | Open **Apps** first and use the remote's number pad. |
| TV discovery finds nothing | Check that TV and PC are on the same network and enter the TV IP manually. |
| SDB cannot connect | Check the Developer Mode PC address, restart the TV and verify that VPN, guest Wi-Fi isolation or firewall settings allow the connection. Check TCP 26101 from Windows Diagnostics. |
| Signing or installation fails | Check Web CLI, both Samsung extensions, the Samsung distributor certificate's TV DUID, and **Permit to install applications**. For updates, use the original author certificate. |
| No certificate profiles appear | Run `tizen security-profiles list` with the CLI from the SDK folder printed by First-Time Setup. The Windows installer reads both the `Name` list and the `[Profile Name] [Active]` table. If VS Code shows a Samsung TV profile and that CLI does not, see the profile path setup below. |

If you created your Samsung TV profile in the VS Code Tizen extension, the
Tizen Studio CLI used by the Windows installer may read a different profile
file. If the CLI already lists your profile, continue with First-Time Setup.
Otherwise, use the actual path to the extension's `profiles.xml` file and the
CLI from the SDK selected by the installer. In Windows Command Prompt, run:

```cmd
"C:\tizen-studio\tools\ide\bin\tizen.bat" cli-config -g "default.profiles.path=C:\path\to\profiles.xml"
"C:\tizen-studio\tools\ide\bin\tizen.bat" security-profiles list
```

Once the CLI lists your Samsung TV profile, rerun First-Time Setup and select it.
| The app disappeared | TV firmware updates can remove sideloaded apps. Install it again from the same package identity. |
| Sign-in code expired or plex.tv is unavailable | Press **OK** for a fresh code. Check that the TV can reach the internet and its date and time are correct. |
| Playback fails | Check Plex Media Server's dashboard for a failed conversion and whether transcoding is enabled and supported by the server. |


## Using it

| Remote | What it does |
| --- | --- |
| Arrows / OK | Move around / select |
| Play/Pause | Play whatever is focused, or pause and resume |
| Back | Go back (while watching, the first press hides the controls) |
| ▼ while watching | Audio and subtitle tracks |
| ◀ ▶ while watching | Seek; hold to go faster |
| Yellow | Change the sort order in a library |
| CH ▲ / CH ▼ | Jump by letter in a library |

What's in it: home rows (Continue Watching, On Deck, Recently Added…), full library
grids, search with the TV keyboard, movie and show pages with seasons and episodes,
resume and mark watched, audio and subtitle picker (including external `.srt` files),
up-next autoplay, and watch progress synced back to Plex.

## Why it's fast

Samsung TVs only run web apps, but there's nothing slow about the web engine
if you treat it like a game engine:

- Every animation is a GPU transform or fade. Nothing big is ever repainted.
- Lists reuse a fixed set of tiles instead of creating new ones as you scroll.
- The focus ring never moves. The content slides under it.
- A held-down key can never queue up work: input is applied at most once per frame.
- Plex resizes every image to exactly the pixels on screen before it's sent.
- Video goes straight to Samsung's hardware decoder. Only what the TV can't decode
  (mostly DTS audio) is converted by Plex, and the video itself is never re-encoded.

The biggest win was one line of CSS:

<p align="center">
  <img src="assets/readme/frame-trace.png" alt="Frame times for the same 12 button presses: the old renderer froze for about 2 seconds on every press and took 24.4 s; SamSUCKS finished in 3.7 s and never went above 66 ms" width="760">
</p>

A full-screen CSS gradient behind the UI took **almost two seconds** to repaint on the
TV's CPU. Now the background is a 2×2-pixel WebGL texture that the GPU stretches to
fill the screen: it looks the same and costs nothing. Want to see the difference?
**Settings → Demo: original slow renderer** brings the old one back, and
**Settings → Performance overlay** shows the frame rate.

## For developers

<details>
<summary><b>Dev loop: logs, remote control and benchmarks on the real TV</b></summary>

Chrome DevTools can't attach to a retail TV, so dev builds talk to a small server on
your computer instead. Put your computer's `host:port` in `.env` as `DEV_HOST`, then:

```sh
node tools/devserver.mjs          # receives logs and perf samples from the TV (build/tv.log)
./scripts/deploy.sh --dev         # dev build: performance overlay, logging, remote control

curl 'localhost:8790/send?keys=down,right,right,enter'       # press buttons
tools/tveval.sh 'document.title'                              # run JS on the TV, print the result
tools/tveval.sh '__bench(["right","right","left","left"], 250)'   # frame stats while replaying keys
tools/tveval.sh "__css('.hero-art{display:none}')"           # A/B test a CSS change live
```

With `DEV_SKIP_LOGIN=1` and `PLEX_SERVER_URL` in `.env`, dev builds skip sign-in and
use a server that allows unauthenticated local-network access.

The UI also runs in desktop Chrome: `./scripts/deploy.sh --build-only`, then serve
`build/app/` with any static server. It uses a `<video>` element instead of AVPlay there.
</details>

<details>
<summary><b>How the code is laid out</b></summary>

```
app/            TV web application source
  js/screens/   home, library, detail, player, search, settings, login
  js/ui/        rows, grids, tiles, image loader, backdrop, perf overlay
  js/plex/      plex.tv sign-in and Plex Media Server API
  js/platform/  Tizen keys and device info, AVPlay / <video> player
scripts/        shared build and platform-specific setup/deployment
tools/          dev server, TV eval, network remote
```

The shared build creates one minified classic script targeting Chromium 63.
esbuild is a build-time dependency. Release packages contain no development
remote code. A small classic startup script reports bundle errors before the UI
loads. The app retains compositor transforms, virtualized rows and grids, server-
resized artwork and the Samsung AVPlay hardware playback path.
</details>

<details>
<summary><b>Performance notes</b> (measured on a 2022 Q60B, Tizen 6.5, Chromium 85)</summary>

| Background renderer | fps while navigating | worst frame |
| --- | --- | --- |
| Full-screen CSS `radial-gradient` | 11 | 1,928 ms |
| 2×2 2D canvas, stretched by CSS | 20 | 207 ms |
| 2×2 WebGL canvas, stretched by the compositor | 49–50 | 80 ms (17 ms median) |

Ruled out by A/B testing on the TV: hero image masks, the focus ring's shadow,
poster fade-ins, row opacity changes, and per-tile compositor layers. None made a
measurable difference.
</details>

<details>
<summary><b>Plex server quirks</b></summary>

- Plex Media Server 1.42 returns `400` for `start.m3u8` unless
  `/video/:/transcode/universal/decision` was called for the same session first.
- `X-Plex-Platform=Tizen` selects the server's built-in profile for the official app,
  which rejects these transcode requests, so SamSUCKS identifies itself as `Samsung`.
- When a TV cannot handle the audio or the container, Plex can copy H.264 or
  HEVC video and convert the audio. Unsupported video such as AV1 on a 2019 TV
  uses an H.264/AAC transcode. The app tries full transcoding if remuxed playback fails.
</details>

## Validation

Run `npm ci` and `npm test`. The suite builds release and development widgets,
checks classic-script syntax against ES2017, and exercises startup diagnostics,
Plex request timeouts and codec decisions. To run the additional browser smoke test, build the app and
run `CHROMIUM63=/path/to/chrome node tests/chromium63-smoke.mjs`. It uses Chromium
63 with simulated Plex and Samsung API responses to check QR sign-in, server
discovery, library rendering, remote playback, seeking, and progress.
CI runs the syntax and unit checks on Windows, macOS
and Linux. The Windows job uses Windows PowerShell and a simulated SDK to check
the launcher, both certificate profile list formats, custom paths, updates and
installation failure handling. The macOS and
Linux jobs run equivalent shell deployment checks.

On a physical 2019 Samsung TV, verify a first install and in-place update,
Plex link code and QR sign-in, server selection, library navigation, remote and
search keyboard input, watch progress, direct playback, DTS audio conversion,
AV1 transcoding, seeking, and audio and subtitle changes. Repeat a direct-play
and update check on a newer TV. Real certificate issuance, firmware-specific
sideloading and hardware decoding require the TV and Samsung SDK.

## Credits

Inspired by [plx-native](https://github.com/GLinnik21/plx-native), a native Plex client
for LG TVs. Fonts: [Inter](https://rsms.me/inter/) and
[Barlow Condensed](https://fonts.google.com/specimen/Barlow+Condensed) (SIL Open Font
License). QR codes: [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator)
by Kazuhiko Arase (MIT).

SamSUCKS is an independent project, not affiliated with Plex or Samsung.

## License

Copyright © 2026 rfaile313. SamSUCKS is free software, released under the
[GNU General Public License v3.0](LICENSE): you can use, study, change and share it,
and anything you distribute that's built on it must stay open source under the same
license.
