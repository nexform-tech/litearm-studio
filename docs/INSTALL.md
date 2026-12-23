How to install LiteArm Studio from a release. Read this if you downloaded a release
instead of building the project from source.

# Installing LiteArm Studio

Every release publishes the same program for Linux (x86-64 and arm64) and Windows
(x86-64). The program is self-contained: it carries the Python runtime, the arm SDK, the
USB DFU engine and the web UI. The Linux build also carries the gripper SDK; the Windows
build cannot load it (see §6). You need no Python, no Node.js and no repository checkout.

## 1. What the release files are

| File | Platform | What it is |
| :--- | :--- | :--- |
| `litearm-studio-<version>_amd64.deb` | Ubuntu 22.04+, Debian 12+, x86-64 | the package to install; see § 2 |
| `litearm-studio-<version>_arm64.deb` | Ubuntu 22.04+, Debian 12+, arm64 | the package to install; see § 2 |
| `litearm-studio-<version>-linux-amd64` | other Linux, 64-bit x86 | the program as a plain one-file executable; see § 3 |
| `litearm-studio-<version>-linux-arm64` | other Linux, 64-bit arm64 | the program as a plain one-file executable; see § 3 |
| `litearm-studio-<version>-windows-amd64.exe` | 64-bit x86 Windows | the same program with an `.exe` suffix; see § 4 |
| `SHA256SUMS` | — | SHA-256 checksums of every file in the release |

The release also carries `latest*.json` update manifests for the in-app updater; you do
not need to download them.

Only x86-64 and arm64 Linux builds are published. Pick the file that matches `uname -m`:
`x86_64` uses `amd64`, `aarch64` uses `arm64`. Running a file built for the other
architecture fails with `Exec format error`.

The arm64 build has the same Ubuntu 22.04+ / Debian 12+ (glibc 2.35) floor as the x86-64
build. On a Jetson Orin, use JetPack 6 (Ubuntu 22.04) or newer; Ubuntu 20.04 (JetPack 5)
is too old.

**On Ubuntu and Debian, install the `.deb`.** It is the only artifact that can do the
three things the standalone file cannot: make itself executable, grant access to the
arm's serial port, and put an entry in the application list.

The standalone Linux file deliberately has **no extension**, which has two consequences:

- GitHub serves it with mode `0644`, so it is **not executable** until you run
  `chmod +x`. Running it first gives `Permission denied`.
- Double-clicking it in a file manager either fails with "Untrusted application
  launcher" or opens it as text. Run it from a terminal instead, as § 3.3 shows.

## 2. Install on Ubuntu or Debian with apt

### 2.1 Download and verify

Run these commands in your download directory. This example uses release 0.12.0; change
`version` for a newer release.

```bash
mkdir -p ~/Downloads
cd ~/Downloads
version=0.12.0
base="https://github.com/nexform-tech/litearm-studio/releases/download/v${version}"
curl -LO "$base/litearm-studio_${version}_amd64.deb"
curl -LO "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS
# litearm-studio_0.12.0_amd64.deb: OK
```

`SHA256SUMS` lists every file in the release; `--ignore-missing` checks the files you
downloaded and skips the rest.

On an arm64 machine, use the `_arm64.deb` file: replace `amd64` with `arm64` in the
commands in § 2.1 and § 2.2. The rest of § 2 is the same.

### 2.2 Install

```bash
cd ~/Downloads
sudo apt install ./litearm-studio_0.12.0_amd64.deb
```

Use `apt install ./file.deb` rather than `dpkg -i`: apt resolves the dependencies, and it
refuses the install on a distribution older than Ubuntu 22.04 / Debian 12 instead of
leaving you with a program that dies on a missing `GLIBC_2.35`.

The package draws its window with the **system's** GTK 3 and WebKitGTK 4.1: apt installs
`gir1.2-webkit2-4.1` (and, through it, GTK, GLib, the gdk-pixbuf loaders and the GIO
modules) as a dependency. Bundling a second copy of that stack is what made the window fail
to open on Ubuntu 24.04, so there is exactly one copy on the machine and it is the system's.

### 2.3 Start it

`litearm-studio` is now on `PATH`, and **LiteArm Studio** appears in the application
list. Either one starts the program.

```bash
litearm-studio
litearm-studio --fake     # offline: a complete session with no hardware
```

The program prints the address it listens on, `http://127.0.0.1:49321/` by default, and
opens a window. If that port is taken it picks the next free one, prints it, and **the
printed address is the one to use**. The window is the whole interface, and it belongs to
the program: **closing it quits the program** and releases the serial port. The daemon does
**not** de-energise the arm on exit — it stays in whatever state it was in, so press
**Disable** first if you want the motors released. Reloading the page does not quit — only
closing the window does.

Starting `litearm-studio` again while an instance is already running **raises that
instance's window** instead of starting a second program. This matters: a second program
cannot reach the arm, because the first one holds the serial port. Options that ask for a
specific session — `--port`, `--fake`, `--can-channel`, `--ui-dir` and the other session
flags — start a separate instance instead, since reusing the running one would silently
discard them. A running instance of a *different* version is not reused either, so after a
package upgrade the new launch starts normally. Run `litearm-studio --no-open` to start
without a window (the UI is then reachable in a browser at the printed address).

### 2.4 What the package sets up

| Path | Purpose |
| :--- | :--- |
| `/usr/bin/litearm-studio` | the command that starts the program |
| `/usr/lib/litearm-studio/litearm-studio-daemon` | the program itself; its `_internal/` directory sits beside it — keep the two together |
| `/usr/share/applications/litearm-studio.desktop` | the application-list entry |
| `/usr/share/icons/hicolor/*/apps/litearm-studio.png` | the icon |
| `/usr/lib/udev/rules.d/60-litearm-studio.rules` | lets the logged-in desktop user open the arm's serial port, so you never join the `dialout` group |

The udev rule works through a systemd-logind ACL (`TAG+="uaccess"`), which covers a
desktop login. Over SSH, use § 5 instead.

### 2.5 Uninstall

```bash
sudo apt remove litearm-studio
```

Settings stay in `~/.config/litearm-studio/` and saved trajectories and waypoints stay in `~/.local/share/litearm-studio/` — see § 8.

## 3. Install the standalone executable on Linux

Use this on any Linux that is not Ubuntu or Debian, or when you have no root access.

### 3.1 Download

Run these commands in the directory where you want to keep the program.

```bash
mkdir -p ~/Applications
cd ~/Applications
version=0.12.0
base="https://github.com/nexform-tech/litearm-studio/releases/download/v${version}"
curl -LO "$base/litearm-studio-${version}-linux-amd64"
curl -LO "$base/SHA256SUMS"
```

On an arm64 machine, use the `-linux-arm64` file: replace `amd64` with `arm64` in the
commands above and in § 3.2 and § 3.3.

### 3.2 Verify the checksum

```bash
cd ~/Applications
sha256sum -c --ignore-missing SHA256SUMS
# litearm-studio-0.12.0-linux-amd64: OK
```

`SHA256SUMS` lists every file in the release, so keep it in the same directory as the
files you verify. `--ignore-missing` skips the entries for files you did not download.

### 3.3 Make it executable and run it

```bash
cd ~/Applications
chmod +x litearm-studio-0.12.0-linux-amd64
./litearm-studio-0.12.0-linux-amd64
```

The program prints the address it listens on, `http://127.0.0.1:49321/` by default, and
opens a window. Use the printed address if that port was taken.

### 3.4 Requirements

| Requirement | Why it matters |
| :--- | :--- |
| glibc 2.35 or newer | Ubuntu 22.04+, Debian 12+. On Ubuntu 20.04 the program fails to start and the shell reports a missing `GLIBC_2.35` |
| GTK 3 and WebKitGTK 4.1 | The window is drawn by the system's WebKitGTK, so the executable does not carry one. On Ubuntu or Debian: `sudo apt install gir1.2-webkit2-4.1`. Without a usable backend the program prints `无法打开应用窗口: 没有可用的 webview 后端` plus three ways to supply one, and exits with status 3 instead of opening a window |
| An executable `$TMPDIR` | Every start unpacks the whole bundle — around 40 MB for this build — into `$TMPDIR` (default `/tmp`) and runs from there. A `/tmp` mounted `noexec` breaks the start; point `TMPDIR` at a normal directory instead |
| A browser (optional) | Only if you prefer one over the built-in window: run `litearm-studio --no-open` and open the address it prints |
| Access to the serial port | Real arm only. See § 5 |

Starting the program takes a few seconds, because of that unpack. That is expected.

### 3.5 Useful command-line flags

| Flag | What it does |
| :--- | :--- |
| `--fake` | Runs a complete session against a simulated arm, with no hardware |
| `--fake-unactivated` | With `--fake`: simulates an unlicensed arm, so the activation panel shows its signup form |
| `--port /dev/ttyACM1` | Uses a serial device the automatic discovery did not pick |
| `--http-port 9000` | Binds a different HTTP port |
| `--no-open` | Does not open a browser window |
| `--no-gripper` | Does not start the gripper session |
| `--can-channel can0` | Names the SocketCAN interface the gripper is on |
| `--no-can-setup` | Does not try to bring the CAN interface up with `pkexec` |
| `--verbose` | Prints debug logging |

The full list is in `litearm-studio --help`, or
`./litearm-studio-0.12.0-linux-amd64 --help` for a standalone install.

## 4. Install on Windows

Download `litearm-studio-<version>-windows-amd64.exe` from the same release and
double-click it. Nothing else is needed; the same window opens.

Only the application window appears. The executable is built for the graphical
subsystem, so Windows opens no console alongside it. Expect a few seconds between the
double-click and the window: the single-file build unpacks itself into `%TEMP%` on every
launch, and the embedded browser initialises after that. If the program cannot start, the
reason arrives as a dialog box; the full record is the log file named in
[docs/LOGS.md](LOGS.md). To read those messages as text instead, start the executable from
`cmd` or PowerShell — it attaches to that terminal.

To verify the download, run this in the directory holding the file and compare the
value with the line for the file in `SHA256SUMS`:

```powershell
certutil -hashfile litearm-studio-0.12.0-windows-amd64.exe SHA256
```

The executable is not code-signed, so Windows shows "Windows protected your PC" the
first time. Choose **More info** and then **Run anyway**; without that, the file never
starts. Do not work around it by disabling SmartScreen for the whole machine.

## 5. Let the program use the serial port (standalone installs)

If you installed the `.deb`, skip this section: its udev rule already grants access.

The arm appears as a USB CDC device with VID:PID `1d50:606f`, owned by the `dialout`
group. Without access to it the UI opens but never connects.

```bash
sudo usermod -aG dialout "$USER"   # takes effect after you log out and back in
```

Logging out and back in is required; a new terminal is not enough. Alternatively, add a
udev rule that grants the desktop user access — this is the same rule the `.deb`
installs:

```bash
sudo tee /etc/udev/rules.d/60-litearm-studio.rules >/dev/null <<'EOF'
SUBSYSTEM=="tty", ATTRS{idVendor}=="1d50", ATTRS{idProduct}=="606f", ENV{ID_MM_DEVICE_IGNORE}="1", TAG+="uaccess"
EOF
sudo udevadm control --reload-rules && sudo udevadm trigger --subsystem-match=tty
```

Reconnect the arm after either change.

## 6. Gripper (Linux, optional)

The gripper shares the arm's CAN bus and needs a SocketCAN interface. Before
connecting, check the interface:

```bash
ip -details link show can0
```

It should report `UP` and `bitrate 1000000`. If the interface is missing, the adapter
or its driver is not loaded.

By default the program asks to bring it up through `pkexec`, which shows a graphical
authorisation prompt; that prompt needs a running polkit agent, so it does nothing over
a plain SSH session.

- Bring the interface up yourself and pass `--no-can-setup` to skip the prompt.
- Pass `--no-gripper` to run without the gripper entirely.
- Pass `--can-channel <device>` to name the interface if it is not the one the program
  remembers.

The gripper is present in the Linux build only, because its SDK needs Linux SocketCAN
(`PF_CAN`) and cannot import on Windows. The Windows build shows the gripper panel and
settings section disabled, labelled **Linux only**; the rest of the control page is
unchanged.

## 7. First run: activation

A new arm must be activated once before it can move. Until then, pressing
**Enable** does nothing, while everything else works. Make sure the computer is
online and the arm is connected, then:

1. Click **Settings**, then **Activation**. If it says **Activated**, you are done.
2. Fill in the form. Name, phone, organization, email and region are required.
3. Tick the consent box.
4. If the arm is enabled, press **Disable** first and hold the arm steady, because it
   will sag under its own weight.
5. Press **Submit and activate** and wait a few seconds.

Activation is the only feature that needs the internet. It applies to this one arm
only, so a second arm needs its own activation, and it cannot be undone from the
software. If the panel says "no credential for this machine", press **Copy** and send
the copied machine number to your supplier, then submit again.

## 8. Where settings live

The program stores the few settings it remembers (currently the SocketCAN channel it
last used) under `$XDG_CONFIG_HOME/litearm-studio/`, which is
`~/.config/litearm-studio/` by default.

Saved trajectories (`trajectories.json`) and waypoints (`waypoints.json`) are user data,
not settings, so they live under the platform data directory:

- Linux: `$XDG_DATA_HOME/litearm-studio/`, default `~/.local/share/litearm-studio/`
- macOS: `~/Library/Application Support/litearm-studio/`
- Windows: `%LOCALAPPDATA%\litearm-studio\`

On first load, `trajectories.json` and `waypoints.json` left in the old config directory
(`$XDG_CONFIG_HOME/litearm-studio/`, default `~/.config/litearm-studio/`) are migrated
automatically. `LITEARM_STUDIO_TRAJECTORIES_PATH` and `LITEARM_STUDIO_WAYPOINTS_PATH`
override the respective trajectory and waypoint paths; when an override is set, the
legacy file is not migrated.

Removing the program does not remove them:

```bash
sudo apt remove litearm-studio                          # package install
rm ~/Applications/litearm-studio-0.12.0-linux-amd64     # standalone install
rm -rf ~/.config/litearm-studio ~/.local/share/litearm-studio
```

## 9. Troubleshooting

| Symptom | Cause and fix |
| :--- | :--- |
| `bash: ./litearm-studio-0.12.0-linux-amd64: Permission denied` | The standalone file is not executable. Run `chmod +x` on it (see § 3.3), or install the `.deb` |
| `cannot execute binary file: Exec format error` | The file was built for the other CPU architecture (`amd64` vs `arm64`), or the download was truncated by a proxy. Download the file matching `uname -m` and check the checksum |
| `version 'GLIBC_2.35' not found` | The distribution is older than Ubuntu 22.04 / Debian 12. Build the program from source instead |
| `apt install` refuses with `libc6 (>= 2.35)` | The same thing, reported by apt before anything is installed. Build from source |
| The program exits immediately, mentioning extraction | `$TMPDIR` (usually `/tmp`) is mounted `noexec`. Run it with `TMPDIR=~/tmp litearm-studio` after creating that directory |
| The UI loads but the badge stays "Connect failed" | The serial device is missing or not readable. Check § 5, then pass `--port` explicitly |
| The UI loads but never shows state | The WebSocket is blocked. Same-origin handshakes are required; a proxy or a browser extension that rewrites origins breaks it |
| Nothing opens; the terminal prints `无法打开应用窗口: 没有可用的 webview 后端` | No usable webview backend, so the window cannot be created. The message names three remedies: install the system WebKitGTK (`sudo apt install python3-gi gir1.2-webkit2-4.1`), install the self-contained Qt backend (`pip install "litearm-studio-daemon[ui-qt]"`), or run without a window (`litearm-studio-daemon --no-open`) and open the printed address. The program exits with status 3 — there is no silent headless fallback, by design |
| **Enable** does nothing | The arm is not activated. See § 7 |
| The activation panel reads **Not supported** | The firmware predates 1.8.0. Update the firmware first (see [user manual](USER_MANUAL.md) §5.6) |
