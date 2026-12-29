---
title: "LiteArm"
subtitle: "Quickstart Guide"
title-meta: "LiteArm Quickstart Guide"
author: "NEXFORM ROBOTICS"
version: "v2.1"
date: "October 6, 2026"
---

# LiteArm Quickstart Guide

## 1. Architecture & Requirements

LiteArm Studio is a local Python program plus a browser UI. The program owns the USB serial link to the arm; the UI is served by that program and talks to it over a loopback WebSocket. There is no server and no IP address to configure.

```
browser window (React UI, served by the daemon)
   │  HTTP  → static assets, /api/health
   │  WS    → state push (down) / commands (up)
   ▼
litearm-studio-daemon  (Python, 127.0.0.1 only)
   ▼
litearm-python  ──USB CDC (1d50:606f @921600)──>  STM32  ──CAN──>  motors
```

### Requirements

- Control host: Linux or Windows with a free USB port; Python 3.10+
- Optional gripper: Linux only, because its SDK needs SocketCAN; the Windows build has no gripper. See [INSTALL.md](INSTALL.md) §6 and [USER_MANUAL.md](USER_MANUAL.md) §3.7.
- Arm controller powered on and connected over USB (USB CDC, VID:PID `1d50:606f`)
- Node.js 20+ and pnpm only if you are building the UI yourself

---

## 2. Installation

There are two routes. To run a released build, download the one-file executable and follow
[INSTALL.md](INSTALL.md) — no Python, no pnpm and no checkout. The commands below build from
source, which is what development needs.

The two SDKs are not published on PyPI — they are git submodules of this repository under
`sdk/`, pinned by tag — so clone with the submodules and install them in one step:

```bash
git clone --recurse-submodules https://github.com/nexform-tech/litearm-studio.git
cd litearm-studio

make sdk                           # fetch + install the pinned SDK submodules
pip install -e "daemon[test,ui]"
sudo apt install python3-gi gir1.2-webkit2-4.1   # Linux only: the window's renderer
```

The `ui` extra is `pywebview`, the window itself. On Linux it still needs a renderer, and
the small one is the system's WebKitGTK (`python3-gi` plus `gir1.2-webkit2-4.1`). Do not
reach for `daemon[ui-qt]` unless those packages are unavailable: it bundles a Chromium and
takes the `.deb` from about 28 MB to about 250 MB. Leave the window out entirely only if you
always run headless with `--no-open`; without a renderer the program exits with an error
rather than opening a window.

Build the UI that the daemon will serve (skip only if `dist/` already exists):

```bash
pnpm install && pnpm build
```

The first build downloads the robot model (about 60 MiB, ten files, ~30 s) from
[litearm-description](https://github.com/nexform-tech/litearm-description) — it is not in this
repository, and `pnpm build` fetches it before it compiles anything — then decimates it into the
~6 MiB preview the 3D panel loads. Later builds reuse both and touch the network only to check
whether upstream moved. **If that download fails**, the 3D panel is what breaks — see the
troubleshooting entry at the end of this document.

---

## 3. Running

```bash
# Offline: a complete session on the SDK's fake transport — no hardware required
litearm-studio-daemon --fake

# Real arm: auto-discovers the USB CDC device
litearm-studio-daemon

# Explicit port, custom HTTP port, no window
litearm-studio-daemon --port /dev/ttyACM1 --http-port 9000 --no-open
```

The daemon prints the address it actually bound to (default `http://127.0.0.1:49321/`; if the port is busy it increments and prints the new one) and opens its own embedded application window. No browser needs to be installed. Closing that window quits the program.

| | |
| --- | --- |
| Console | `http://127.0.0.1:<port>/` |
| WebSocket | `ws://127.0.0.1:<port>/ws` |
| Health check | `http://127.0.0.1:<port>/api/health` |

> [!IMPORTANT]
> The daemon binds `127.0.0.1` only. There is no option to expose it on a LAN — an interface that can drive an arm is not something to publish.

---

## 4. Initial Smoke Test

### Step 1 — Activate

A new arm must be activated once before it can move. Until then, pressing **Enable** does nothing; everything else works. Make sure the computer is online and the arm is connected, then:

1. Click **Settings**, then **Activation**. If it says **Activated**, you are done.
2. If it says **Not activated**, fill in the form. Name, phone, organization, email and region are required; the rest is optional.
3. Tick the consent box.
4. If the arm is enabled, press **Disable** first, and hold the arm steady: it will sag under its own weight.
5. Press **Submit and activate** and wait a few seconds.

When the panel reads **Activated**, you can enable the arm. If the panel says "no credential for this machine", press **Copy** and send the copied machine number to your supplier. Other messages and fixes: user manual §1.4.

### Step 2 — Connect and enable

1. Open the console (the daemon opens it for you).
2. The top bar shows the connection state and, once connected, the **port · firmware** it resolved. Click **Connect** if the session is not up yet.
3. Confirm the 3D model renders and J1–J7 show live values.
4. Click the **Enable** toggle on the control bar.

### Step 3 — Verify motion

> [!WARNING]
> Clear the working envelope of people and obstacles before enabling or commanding motion. **STOP** issues an emergency stop and stays reachable while the arm is moving.

1. **Jog**: pick J1, set speed to 10–20 %, and nudge with the slider; verify a smooth response.
2. **Home**: click the zero/home action to run a synchronized low-speed homing; all joints arrive together.
3. **STOP**: press it once and confirm the arm drops energy immediately.

### Step 4 — Telemetry

Open the **Telemetry** page: a session is created automatically when the arm connects, samples are recorded locally, and **Export CSV** writes the selected session to disk.

---

## 5. Troubleshooting

### The daemon starts but reports no module named `litearm`

`litearm-python` is not on PyPI — it ships as a submodule of this repository. Run `make sdk`
(or `git submodule update --init --recursive && pip install ./sdk/litearm-python`).

### No device found / “未发现 STM32 CDC 设备”

- Check the USB cable and that the controller is powered.
- Verify the device enumerates with VID:PID `1d50:606f`.
- If it shows up under a different path, pass it explicitly: `litearm-studio-daemon --port /dev/ttyACM1`.
- On Linux, make sure your user can open the serial device (`dialout` group).

### "Enable" does nothing

This arm has not been activated yet. Go to **Settings → Activation** and follow step 1 of §4. Nothing except Enable is affected in the meantime.

### The 3D panel shows the ground plane and no arm

The model was not fetched. `pnpm build` downloads it from GitHub first (about 60 MiB), then
derives the ~6 MiB decimated preview the panel loads, and stops with `[description] error: …`
if that fails — so the build usually fails rather than producing a UI without an arm. If you
see the panel empty anyway:

- run `make description` and build again; it prints what it fetched and from where;
- behind a proxy or in a network that cannot reach GitHub, point
  `LITEARM_DESCRIPTION_BASE_URL` (the files) and `LITEARM_DESCRIPTION_GIT_URL` (the tag list) at
  a mirror, or copy `.cache/description/` from a machine that has one;
- `pnpm exec vitest run src/description.model.test.ts` says what is wrong with what is on disk.

The panel drawing the ground plane and the base axes with **no arm** is also what a model whose
link names changed looks like (issue #150) — that is the failure the guard test above exists to
catch before it ships.

### The UI loads but never shows state

- Check `http://127.0.0.1:<port>/api/health` — `connected` must be `true`.
- If `conn.status` is `error`, the `conn.error` field carries the reason (device missing, firmware mismatch, transport failure).

### The default port is already in use

The daemon automatically picks the next free port and prints it; read the printed console URL rather than assuming the default port (49321).

### Closing the window quits the program

That is deliberate: the window belongs to the program, so closing it ends the session and releases the serial port. It does **not** de-energise the arm — the arm stays in whatever state it was in, so press **Disable** or **STOP** first if you want the motors released. Reloading the page does **not** quit; only closing the window does.

Start the program again and you get a clean session. Several instances can run at once: each connects to its own arm and gripper, an automatic arm connection skips a device another instance holds, and an explicitly selected occupied port or channel is refused with a message naming the other instance.

### The window says the port cannot be opened but the arm is connected

Another program — often a second LiteArm Studio instance or the VR bridge — holds the arm. Pick a different port, or disconnect the device in the window that owns it; the status message names the holder. Check `http://127.0.0.1:49321/api/health` for the running instance.
