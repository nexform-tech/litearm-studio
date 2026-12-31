# LiteArm Studio

**English** | [简体中文](README_ZH.md)

**LiteArm Studio** is the operator console for LiteArm 7-DoF collaborative robotic arms. It is a browser UI served by a local Python daemon: the daemon is the **only** process that touches the hardware, and the UI talks to it over a WebSocket on `127.0.0.1`.

---

## Architecture

```
browser window (React UI)
   │  HTTP  → static assets, /api/health
   │  WS    → state push (down) / commands (up)
   ▼
litearm-studio-daemon  (Python, loopback only, `daemon/`)
   ▼
litearm-python  ──USB CDC (1d50:606f)──>  STM32  ──CAN──>  motors
```

- **The daemon owns the arm.** It auto-discovers the USB CDC device (or takes `--port`), pushes normalised state at 50 Hz from the SDK's cached frames, and runs every SDK call on a single-threaded executor. Emergency stop and disable run on a separate lane so they stay reachable while a motion is in progress.
- **The daemon also owns the window.** It hosts the built assets and opens an **embedded window** (`pywebview`), so there is one process and no browser to install. **Closing the window ends the program** and releases the serial port. The daemon does **not** de-energise the arm on exit — it stays in whatever state it was in, so press **Disable** (or **STOP**) first if you want the motors released. Reloading the page does not end it.
- **Loopback only.** Binding anything else is refused in code — exposing an interface that can drive an arm on a LAN is treated as an incident, not a setting.

---

## Features

- **Single-arm motion control**
  - Real-time 3D digital twin (URDF) with interactive frame axes;
  - Joint space sliders (J1–J7) whose ranges come from the controller's own soft limits (`get_joint_params`), with staged/batched dispatch;
  - Cartesian jogging in base and tool frames, plus linear `movel` to a target pose;
  - Ready pose, firmware homing, zero-gravity drag teaching, enable/disable, fault clearing;
  - High-priority **STOP** (emergency stop) that is reachable during motion.
- **Logs** (the `/log` page)
  - Every daemon decision as a structured record: connections, reconnects, command
    invocations with their arguments and outcome, activation, firmware phases, and
    gripper alerts;
  - One JSONL file per daemon, rotating by size, in OpenTelemetry's field naming —
    readable by `jq`, Loki, Fluent Bit or an OTel Collector with no translation, and
    **not** tied to the browser's origin (so it survives a port change; see
    [issue #80](https://github.com/nexform-tech/litearm-studio/issues/80));
  - A live view over the WebSocket with level, category and text filters, expandable
    raw fields and exceptions, and JSONL export; the daemon's history is read back
    over `/api/logs`, which is how the page still shows earlier records after a reload.
- **Telemetry**
  - 20 Hz joint sampling (angles, velocities, torques, temperatures, driver error codes),
    recorded in the browser with a configurable retention cap and CSV export;
  - 1 Hz state records in the daemon's log file as `kind: "sample"`, so a session's
    numbers sit next to its events.
- **VR teleoperation** (the `/vr` page) — mirrors the VR chain (headset → `litearm-vr-bridge` → IK teleop → follow service → arm) and separates responsibilities by column: the left column is status (VR link summary with full diagnostics in a dialog, and a combined joint-status card listing joint angle, current torque and session peak per motor with temperatures on hover), the middle column is the 3D preview only, and the right column holds the actions (full-width E-STOP, Start / Stop, gripper card and arm mapping); the top bar shows the overall VR state, the current controller and the link-config entry. The daemon talks to the bridge over zenoh, starts the installed bridge on launch and stops only the one it started; `--no-vr` disables the VR channel, `--no-bridge` leaves the bridge alone, `--keep-bridge` keeps it running on exit. When the bridge is available the arm serial and the gripper CAN port reported by the bridge belong to the bridge: manual Connect is refused with the current holder and needs an explicit **Take over** (which stops VR teleop and releases the bridge processes first). When the bridge is unavailable the daemon falls back to normal USB auto-discovery. With a gripper configured the bridge supervises `gripper_server` alongside follow and teleop: it starts with Teleop, the bridge verifies the gripper is actually enabled (sending one open target if limp), the gripper card shows the service state and offers a retry, and handing the gripper back to manual control stops it through `process.stop` before the CAN lease is released. Open/close itself stays on the headset trigger (`effector` → `gripper_server`); manual gripper control remains on the control page behind the same ownership lease.
- **Isomorphic teleoperation** (the `/teleop` page) — supervises the reference leader/follower workers (`litearm-teleop-isomorphic`) as child processes. The page separates responsibilities by column: left — status (compact Leader–Follower Link card, one merged Device Status card for leader/follower arms and grippers with derived health alerts — faults, unmatched follower, high frame age, watchdog trips, rejects, gripper watchdog hold/over-torque/mismatch — and a healthy/alert badge while active, idle or disconnected sides collapsing to compact rows, and a bottom Recent logs card showing recent records from the same structured daemon log stream as the Logs page, category `teleop`, newest first, with a View more link in its header to `/log?kind=teleop`); middle — only the live 3D arm preview card (reusing the control page's single-arm preview, Leader/Follower toggle defaulting to Follower, pose from `teleop_state` q, data-source badge), filling the column; right — actions (full-width E-STOP at the top, then the **Arm Teleop** card with leader/follower serial port selects and refresh, peer address, Link ID, conflict **Take over** and Start/Stop; and the **Gripper Teleop** card with leader/follower CAN channels, peer address, Gripper ID, follower torque limit, Align on start and Start/Stop; simulation keeps only a compact hint line); the top bar shows the overall state, current controller/owner (Teleop / other holder / Idle) and the clock. Starting claims exclusive leases on the selected devices; an explicit **Take over** performs the ordered handover from the current owner without starting the workers (the card shows **Taken over · not started**, Start remains a separate click, and Stop releases the lease), and on first open with exactly two arms detected and no saved configuration the leader/follower ports are prefilled. **Stop** holds with `movej`; the unified **E-STOP** stops arm and gripper teleoperation, disables all axes, ends the session and releases the device leases, and Studio's global STOP routes here while teleop holds the arm or the gripper. `--fake` runs an offline loopback leader/follower session with simulated arms and grippers. The reference implementation and its private SDK copies are vendored under `daemon/src/litearm_studio_daemon/teleop/` (see `VENDORED.md`); re-vendor by updating that commit and copying the same files.
- **LiteGrip gripper** (Linux only) — enable, open, close, grasp and release, with live position, force, torque and temperature readings and a calibration check on the Gripper page. The Windows build shows the panel disabled and labelled; its SDK needs Linux SocketCAN.
- **Settings and activation** — payload, mounting direction (upright / inverted / side ±x / ±y, sent to the firmware as the base-frame gravity vector), per-joint gains and soft limits, the firmware self-test, USB DFU firmware update, and the one-time arm activation.
- **Internationalization** — English / 简体中文.
- **In-app updates** — on startup, and from Settings → About & updates, the daemon reads the release manifest, downloads the new build, verifies its SHA-256, and restarts into it. Portable builds replace themselves through a helper process and roll back automatically if the new process dies before reporting health; the `.deb` installs through `pkexec apt-get`. The banner and settings section warn before restarting with an enabled arm or a holding gripper, and a release can enforce a minimum version. Manifest signing is implemented (RSA/SHA-256, enabled when the release public key is embedded); Authenticode and a self-hosted mirror still depend on external resources (see [docs/OTA.md](docs/OTA.md) §5).

### Not in this build

Trajectory teaching/playback, dexterous-hand panels and per-joint impedance or hold modes are out of scope ([docs/REFACTOR_PLAN.md](docs/REFACTOR_PLAN.md) §5–6). The controller-log page the plan dropped is back, rebuilt on the daemon's own records — see [docs/LOGS.md](docs/LOGS.md). Everything the Settings page exposes (payload, gains, limits, self-test, gripper bus, activation, firmware update, in-app update) *is* wired to the daemon. Manifest signing and portable automatic rollback are implemented; Authenticode and a self-hosted mirror remain external work. See [docs/OTA.md](docs/OTA.md) §5.

---

## Quick Start

### 1. Prerequisites

- **Node.js** `v20.0.0`+ and **pnpm** (`corepack enable` or `npm install -g pnpm`).
  `corepack` ships with Node, so install Node itself first — with
  [nvm](https://github.com/nvm-sh/nvm) or NodeSource's repository — and only run
  `corepack enable` once `node -v` prints `v20.` or later.
- **Python** 3.10+ for the local daemon
- **Network access on the first build.** The robot model (URDF + meshes, about 60 MiB
  upstream) is not in this repository — `pnpm dev`, `pnpm build` and `pnpm test` fetch it from
  [litearm-description](https://github.com/nexform-tech/litearm-description) into
  `.cache/description/` and derive the ~6 MiB decimated preview that ships under
  `public/description/` before they run, then reuse both. See
  [The robot model](#the-robot-model) for the pinning and the offline options.
- **The SDKs and tools** (`litearm-python`, `litegrip-python`,
  `litearm-tool-trajectory`, `litearm-auto-zero`, `litearm-hand-eye-calibration`) — not on
  PyPI: they ship as git submodules under `sdk/`, pinned by tag. `make sdk` fetches and
  installs them; there is nothing to clone by hand. `litearm-tool-trajectory` is the
  daemon's taught-trajectory engine (recording, playback and the trajectory model),
  `litearm-auto-zero` is the joint zero-calibration engine, and
  `litearm-hand-eye-calibration` provides the offline hand-eye calibration workflow.

- **`litegrip` (the LiteGrip gripper SDK) — Linux only**, is one of those submodules
  submodules (`sdk/litegrip-python`), so `make sdk` above is the whole installation — including
  the pinned revision (`git submodule status` prints it), which is the one the daemon and the
  settings page were written against. Running does not strictly require it: on Linux the daemon
  starts without it and simply offers no gripper. **The tests do** — without it the
  `python -m pytest daemon/tests -q` from the Common Commands table at the end of this file stops
  during collection (`ModuleNotFoundError: No module named 'litegrip'`) and not one test runs.
  Details in the [daemon README](daemon/README.md).

**Do not confuse this with the older product of a similar name**: if `dpkg -l` lists
`lite-arm-studio` (described as a Tauri desktop app), that is the old product and neither its UI
nor its behaviour has anything to do with this one. This is a local Python program plus a browser
UI, and its command is `litearm-studio-daemon`.

### 2. Run the whole application

```bash
cd litearm-studio
make sdk                           # fetch the pinned SDK submodules and install them
pip install -e "daemon[test]"     # installs fastapi/uvicorn and the `litearm-studio-daemon` entry point
pnpm install && pnpm build         # build the UI the daemon will serve

litearm-studio-daemon --fake       # offline: full session on the SDK's fake transport, no hardware
# litearm-studio-daemon --fake --fake-unactivated   # no hardware, and the device is UNLICENSED:
#                                                   # the activation panel and its signup form show up
# litearm-studio-daemon            # real arm: auto-discovers the USB CDC device
# litearm-studio-daemon --port /dev/ttyACM1 --http-port 9000 --no-open
# litearm-studio-daemon --no-vr    # no VR channel / bridge management (pre-merge behaviour)
```

VR teleoperation requires `litearm-vr-bridge` installed on the same machine (systemd user unit
`litearm-vr-bridge`, or start it with `--bridge-cmd`).

The fake device is licensed by default, so the activation panel shows a state and no form.
Add `--fake-unactivated` to walk the whole unlicensed path: the signup form, the activation
consent document, and the `ERR{0x10,0x08}` refusal when you press Enable.

To move to a newer SDK: check the tag out inside `sdk/<repo>` and commit the updated
submodule pointer. `.gitmodules` plus that pointer is the only place the pinned versions live,
and every build path — dev, CI, `.deb`, Windows — follows it. (The robot model is the other
external input, and it is **not** pinned that way — see below.)

### The robot model

The 3D viewport's model is a package in a repository we do not own,
[`nexform-tech/litearm-description`](https://github.com/nexform-tech/litearm-description)
(`SE/litearm_description`). It is **not committed here**, and it takes two steps to get from
upstream to the shipped panel:

1. `scripts/fetch-description.mjs` fetches the ten files into `.cache/description/` — the raw
   upstream bytes, which the lock pins and verifies.
2. `scripts/build-description.mjs` decimates those meshes and writes the preview into
   `public/description/` (about 6.5 MiB / 137k triangles, down from 63 MiB / 1.31M). The URDF
   and every file name stay unchanged, so urdf-loader and the daemon need no special case.

Both steps run before every `pnpm dev`, `pnpm build` and `pnpm test`; `dist/` the daemon
serves is built from the derived copy. Three modes, and which one you get depends on who is
building:

| | resolves | use it for |
| :--- | :--- | :--- |
| **track** (default) | the newest upstream tag; rewrites `description.lock.json` when it moved | local dev, `pnpm test` — you see a model change the next time you build |
| **locked** (`LITEARM_DESCRIPTION_MODE=locked`) | exactly the ref `description.lock.json` pins, hash-checked | `make deb`, the release workflow, CI — same tree, same package |
| **check** (`--check`, `make description-check`) | only compares the lock's ref with the newest upstream tag; downloads nothing | the daily freshness job and the release gate — a stale lock blocks a release |

`description.lock.json` pins each file's sha256, not just the tag, so a tag that moves upstream
cannot silently change what a release contains. When tracking moves it, **commit that file** —
it is the only thing that decides what a release ships. A scheduled workflow runs the check
daily and opens an issue when the lock falls behind; the release workflow runs the same check
before it tags a version, so a stale lock cannot ship. That closes the gap #226 left: fetching
the model is automatic, but the lock still needs a commit, so something has to notice when
nobody made it.

Every run re-hashes the ten cached files against the lock, about 1.5 s. The preview step is
cached too: it costs about 2.5 s the first time and under 0.1 s after that. Track mode also
asks upstream for its tag list — one small request — and downloads nothing when the answer has
not moved; locked mode makes no request at all once the files are there. A machine that never
had the model downloads about 60 MiB once — ten files in parallel, ~30 s on a domestic
connection. If GitHub is not reachable, point
`LITEARM_DESCRIPTION_BASE_URL` (the files) and `LITEARM_DESCRIPTION_GIT_URL` (the tag list) at
a mirror, or run the fetch once somewhere that can reach it and copy `.cache/description/`
over.

```bash
make description                # fetch the newest tag now, update the lock, derive the preview
make description-locked         # fetch exactly what the lock pins, verify hashes, derive the preview
make description-check          # fail if the lock is behind the newest upstream tag (no download)
```

⚠ `public/description/` is a derived build artifact in track and locked builds and stays out of git
(`.gitignore`), so do not "fix" the model there by hand: the next build overwrites it, and
`src/description.model.test.ts` fails when what is on disk disagrees with the lock, with the
link and joint names the viewport drives, or with the preview's triangle budget. The pinned
upstream bytes live in `.cache/description/`, which is also gitignored.

The console prints the URL it bound to (default `http://127.0.0.1:49321/`, auto-incrementing if busy) and opens a window.

**Connecting to the arm is triggered by the UI** — the daemon never starts a connection on its own:
it waits for the UI to send a `{"t":"connect"}` frame over the WebSocket. Start it before
`pnpm build`, then, and it looks healthy while nothing is connecting:

- `GET /` returns **404**;
- `/api/health` reports `"ui": null` and `"connected": false`;
- it **never** tries to reach the arm — not a timeout, no attempt at all;
- the only hint is one INFO line: `没有静态目录 (前端未构建?) —— 只提供 /api/health 与 /ws`.

To debug the daemon on its own, run `pnpm build` first, or use the UI dev server from §3.

### 3. UI-only development

```bash
pnpm install
pnpm dev        # http://localhost:5173 — proxies /ws and /api to 127.0.0.1:49321
```

Run `litearm-studio-daemon --fake --no-open` alongside it.

### 4. Prebuilt artifacts

Each release attaches Debian packages and standalone one-file executables for Linux (x86-64 and
arm64), a standalone executable for Windows, and one `SHA256SUMS` file listing their checksums. They bundle the daemon,
the `litearm` SDK and the built UI, so a target machine needs **no Python, no pnpm and no
repository checkout**.

On Ubuntu 22.04+ and Debian 12+, install the package: it makes itself executable, grants the
serial-port permission and adds an entry to the application list. On arm64 machines, including a
Jetson Orin on JetPack 6 (Ubuntu 22.04) or newer, use the `_arm64.deb` file: replace `amd64`
with `arm64` in the commands below. The arm64 build has the same glibc 2.35 floor; Ubuntu 20.04
(JetPack 5) is too old.

```bash
cd ~/Downloads
# replace with the tag of the release you want (drop the leading v);
# v0.17.4 is used as an example, latest tag on
# https://github.com/nexform-tech/litearm-studio/releases
version=0.17.4
base="https://github.com/nexform-tech/litearm-studio/releases/download/v${version}"
curl -LO "$base/litearm-studio_${version}_amd64.deb"
curl -LO "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS   # prints: ...: OK
sudo apt install ./litearm-studio_${version}_amd64.deb
litearm-studio --fake     # offline, no hardware
```

`version` is a number that **goes stale**: copy an old one and nothing fails — `curl` happily
downloads that older build and you only notice after installing that it is several releases
behind. Check the releases page before you install.

Asset names are fixed per release: `litearm-studio_<version>_amd64.deb`,
`litearm-studio_<version>_arm64.deb`, `litearm-studio-<version>-linux-amd64`,
`litearm-studio-<version>-linux-arm64`, `litearm-studio-<version>-windows-amd64.exe`, all listed in
`SHA256SUMS`.

Everywhere else — and on Windows — use the standalone file. It is not executable as downloaded, so
`chmod +x` it first; the Linux one needs glibc 2.35 or newer. On arm64, replace `linux-amd64` with
`linux-arm64` in the commands below:

```bash
mkdir -p ~/Applications && cd ~/Applications
# $base and $version are the ones set above
curl -LO "$base/litearm-studio-${version}-linux-amd64"
curl -LO "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS
chmod +x "litearm-studio-${version}-linux-amd64"
./"litearm-studio-${version}-linux-amd64" --fake     # offline, no hardware
./"litearm-studio-${version}-linux-amd64"            # real arm, USB auto-discovery
```

[docs/INSTALL.md](docs/INSTALL.md) covers the requirements, the serial-port permission and
first-run activation in full.

Release assets are produced by the `package` and `publish` jobs in `.github/workflows/release.yml`. To build
the Debian package yourself, run `make deb` (Docker; it pins the Ubuntu 22.04 toolchain the
frozen runtime has to be linked against — see [daemon/README.md](daemon/README.md#打包phase-5)).
For the bare executable instead, run `pnpm build` and then `python packaging/build.py`.

The Windows executable carries the LiteArm icon from `assets/litearm.ico`. It is committed, so a
normal build never regenerates it; rebuild it only when the brand mark changes, and keep
`assets/icon-source.svg` as the source of truth:

```bash
pnpm icon     # re-renders assets/icon-png/*.png and rewrites assets/litearm.ico
```

Do not point `--icon` at a file outside the repository: the release workflow checks out a clean tree,
so an untracked icon silently falls back to PyInstaller's default executable icon.

---

## Documentation

- **[Installation](docs/INSTALL.md)** — what each release file is, and how to install it on Ubuntu and Windows.
- **[User Manual (English)](docs/USER_MANUAL.md)** — operations, settings, safety and troubleshooting. Its trajectory and end-effector sections still describe the retired server-based build and are being rewritten.
- **[用户操作手册 (简体中文)](docs/USER_MANUAL_ZH.md)** — same caveat.
- **[Quickstart](docs/QUICKSTART.md)** / **[快速开始](docs/QUICKSTART_ZH.md)**
- **[Activation contract](docs/ACTIVATION.md)** / **[激活接口约定](docs/ACTIVATION_ZH.md)** — the firmware, daemon and vendor-signer agreement behind activation. For developers changing any of the three.
- **[Log format](docs/LOGS.md)** — the record schema, where the files live, how to read them, and what is never written to them. For anyone answering "what happened?" after a session.
- **[Refactor plan](docs/REFACTOR_PLAN.md)** — architecture, interface contract and scope decisions.
- **[OTA design](docs/OTA.md)** — the update manifest, per-platform install paths and the shipped in-app update flow. For maintainers and reviewers.
- **[Daemon README](daemon/README.md)**

### On the documentation centre

The installers in each release are also published to the NEXFORM documentation
centre in Feishu, so the download links there always point at the newest build.
A release needs no upload step:

1. Publishing a release starts `.github/workflows/notify-docs.yml`, which mints a
   short-lived token for the `nexform-docs-dispatch` GitHub App and sends a
   `docs-updated` dispatch to
   [nexform-guide](https://github.com/nexform-tech/nexform-guide).
2. That repository's `files.yaml` points at release assets of this repository by
   pattern — `litearm-studio-*-windows-amd64.exe` and
   `litearm-studio_*_amd64.deb` — and its sync copies the newest match into
   `files/`, committing only when the bytes changed.
3. Its `Publish` workflow compares the SHA-256 of the Feishu file block with the
   copy, re-uploads when they differ, then reads the document back and verifies.

A nightly run at 03:00 UTC repeats step 2 for missed events. The asset names are
the contract: keep those suffixes on every release and the site follows along; a
renamed asset needs a matching change in `nexform-guide`.

---

## Common Commands

| Command | Description |
| :--- | :--- |
| `pnpm dev` | Start the Vite dev server (proxies to a local daemon) |
| `pnpm build` | Production UI build into `dist/` (what the daemon serves) |
| `pnpm preview` | Preview the production build locally |
| `pnpm test` | Unit tests (Vitest) |
| `pnpm lint` | Static analysis (oxlint) |
| `pnpm exec tsc -b` | TypeScript typecheck |
| `make deb` | Installable Debian package into `packaging/dist/` (Docker, ~90 s) |
| `make description` | Fetch the robot model at the newest upstream tag, updating `description.lock.json` |
| `make description-locked` | Fetch the model exactly as the lock pins it, hashes checked |
| `python -m pytest daemon/tests -q` | Daemon unit tests (no hardware needed) |

**On a machine with ROS 2 installed, `pytest` dies during collection and none of this repository
is involved**: pytest auto-loads the plugins under `/opt/ros/...` by entry point, and `launch`
needs `lark`, which is not installed (`ModuleNotFoundError: No module named 'lark'`). A
virtualenv does not stop it — `PYTHONPATH` takes priority over the venv's `site-packages`. Either
of these works:

```bash
PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 python -m pytest daemon/tests -q
env -u PYTHONPATH python -m pytest daemon/tests -q
```

`-p no:launch_testing` is **not** enough: the `launch_ros` entry point gets loaded anyway.
