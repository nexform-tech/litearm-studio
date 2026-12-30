---
title: "LiteArm Studio"
subtitle: "User Manual"
title-meta: "LiteArm Studio User Manual"
author: "NEXFORM ROBOTICS"
version: "v1.1"
date: "October 6, 2026"
---

# LiteArm Studio User Manual

## 1. Introduction & Connection

> [!IMPORTANT]
> The robotic arm moves with inertia and force. Before enabling, commanding motions, or applying parameters, ensure the working envelope is clear of personnel and free of obstacles.

### 1.1 Overview

LiteArm Studio is the graphical host software for LiteArm 7-DoF (J1–J7) robotic arms. It provides real-time motion control, status monitoring, and system management.

The software is **one local program** (`litearm-studio-daemon`) plus **one browser UI**: the program owns the arm's USB serial port and serves the UI, which talks to it over the loopback interface. **There is no backend server, and no IP address to configure.**

```
Browser window (React UI, served by the local program)
   │ HTTP → static assets, /api/health
   │ WS   → state push / commands
   ▼
litearm-studio-daemon (listens on 127.0.0.1 only)
   ▼
STM32 firmware ──USB CDC (1d50:606f)──> CAN ──> motors
```

| Core Module | Key Features |
| :--- | :--- |
| Control | 3D pose monitoring & simulation, joint angle control, Cartesian jog & linear interpolation, mode switching, one-click homing |
| Logs | The daemon's event log, plus joint telemetry sampling & recording, session details, CSV export |
| Settings | End-effector payload, mounting direction, diagnostics, gripper & bus, activation |
| Activation | Fill in a registration form once, before first use, to unlock the arm |

### 1.2 Install and run

Download the executable for your platform and verify it against the `SHA256SUMS` file published with the release:

| Platform | File | How to run |
| :--- | :--- | :--- |
| Ubuntu / Debian (x86-64) | `litearm-studio-<version>_amd64.deb` | `sudo apt install ./litearm-studio-<version>_amd64.deb` |
| Ubuntu / Debian (arm64) | `litearm-studio-<version>_arm64.deb` | `sudo apt install ./litearm-studio-<version>_arm64.deb` |
| Windows (x86-64) | `litearm-studio-<version>-windows-amd64.exe` | Double-click |
| Other Linux (x86-64) | `litearm-studio-<version>-linux-amd64` | `chmod +x`, then run |
| Other Linux (arm64) | `litearm-studio-<version>-linux-arm64` | `chmod +x`, then run |

The `.deb` also installs a desktop entry and the udev rule that lets the logged-in user open the
arm's serial port. The standalone Linux file is not executable as downloaded, and it needs glibc
2.35 or newer (Ubuntu 22.04+, Debian 12+) on both x86-64 and arm64. On arm64, use the file that
matches `uname -m` (`aarch64`); for example, a Jetson Orin needs JetPack 6 (Ubuntu 22.04) or
newer.
[INSTALL.md](INSTALL.md) has the download commands, the checksum verification, the serial-port
permission and the first-run activation in full.

The program is self-contained: it needs no Python install and no browser — it opens its own embedded application window. That window belongs to the program, so **closing it quits the program** and releases the serial port. The daemon does **not** de-energise the arm on exit — it keeps whatever state it was in, so press **Disable** (or **STOP**) first if you want the motors released; reloading the page does not quit. It prints the address it listens on, `http://127.0.0.1:49321/` by default; if that port is taken it picks the next free one and prints it — **use the printed address**.

> [!IMPORTANT]
> **On Linux the current user must be allowed to open the serial port** (the device node normally belongs to the `dialout` group), otherwise the UI opens but cannot reach the arm:
> ```bash
> sudo usermod -aG dialout "$USER"   # takes effect after you log in again
> ```
> Alternatively add a udev rule for VID:PID `1d50:606f` with mode `0666`.

### 1.3 Connecting to the arm

On start, the console opens a session by itself: the page asks for one, and the local program enumerates the serial ports — the arm's USB CDC device (VID:PID `1d50:606f`) first — and opens the first candidate. The local program **never connects on its own**: the page is what asks, and after **Disconnect** the session stays closed until you press **Connect**. The badge on the left of the top bar reports the state:

| Badge | Display | Meaning |
| :--- | :--- | :--- |
| Connected | Green dot · `<port> · <firmware>` | Session established; control and monitoring available |
| Connecting / Reconnecting | Gray / flashing · `Connecting…` | Session being established; the link retries automatically after a drop |
| Connect failed | Red dot · `Connect failed` | Device not found, firmware version mismatch, or link failure |

The **Connect / Disconnect** buttons on the top bar open or close the session by hand. **There is no IP address or port to fill in**; if the device appears at a non-default path, pass `--port`.

### 1.4 Activating the arm (required before first use)

> [!IMPORTANT]
> A new arm must be activated before it can move. Until then, pressing **Enable** does nothing. Everything else works.

Activation takes about a minute and is done once. Before you start, make sure the computer is online and the arm is connected.

1. Click **Settings**, then **Activation**.
2. If the page says **Activated**, this arm is already done.
3. If it says **Not activated**, fill in the form. Name, phone, organization, email and region are required; the rest is optional.
4. Tick the box to accept the *Activation Registration Consent*.
5. If the arm is enabled, press **Disable** on the control bar first. **The arm will sag under its own weight**, so hold it steady.
6. Press **Submit and activate** and wait a few seconds.

When the page says **Activated**, you can enable the arm.

**If something goes wrong:**

| Message | What to do |
| :--- | :--- |
| No credential for this machine | Press **Copy**, send the copied machine number to your supplier, and submit again once they confirm |
| Disarm first | Press **Disable** on the control bar, then submit again |
| Cannot reach the activation service | Check that the computer is online, then try again |
| Too many requests | Wait a few minutes and try again |
| Cannot read the device's license record | Check the USB cable and the arm's power, press **Refresh**, and try again |
| Firmware has no license feature | The arm's firmware is too old; upgrade it first (see §5.6) |
| Anything else | Press **Refresh** and see whether it now says **Activated**; if not, contact your supplier |

**Good to know:**

- Activation applies to this one arm. A second arm needs its own activation.
- Activation cannot be undone from the software.
- Activation is the only action in the application that uses the internet. It sends only what you typed into the form.

#### Real-time Health Metrics

The right side of the top bar continuously displays three live values, all read from the controller's state broadcast:

- Enable: Whether the joint drives are enabled (green "Enabled" / "Disabled");
- Run State: The controller's current state — "Ready", "Moving", "Zero Gravity", "Stopped", "Fault". A state string the firmware reports but the UI does not know is shown verbatim;
- Fault: System health indicator (green "None" / red "Yes").

Payload is not here: configure it under **Settings → Payload**. It is not part of the state broadcast.

---

## 2. User Interface Overview

LiteArm Studio consists of the left navigation rail, top status bar, and central workspace. Use the navigation rail to switch between functional modules.

---

## 3. Solo Control

The Solo Control page provides real-time 3D pose monitoring, state readouts, joint and Cartesian motion control, and LiteGrip gripper operation.

### 3.1 3D Robot Pose Viewport

![3D Pose Viewport](images/en/03_solo_3d_preview.png)

- Mode Switching:
  - Real Mode: Model strictly reflects live joint positions broadcast from the robot;
  - Sim Mode: Preview motions in the interface without issuing commands to the arm;
- Motion Indicator: While the real arm is moving, a "Moving" badge appears at the top-right of the viewport and a pulsing dot appears before the top bar's run state; both disappear when the arm stops;
- Fault Highlighting: Active joint driver error codes, firmware `joint_fault` axes, and gripper driver error codes are highlighted on the 3D model (red for faults, orange for warnings) with a label naming the target and decoded meaning; arm-level alerts (controller flags and gripper CAN link errors) are not mapped onto a joint, and all highlights clear when the faults clear;
- Navigation Controls: Left-drag to rotate view 360°, scroll wheel to zoom, right-drag to pan;
- Toolbar Actions (on the title row, next to the Real/Sim switch):
  - Axes: Toggle the axis overlay; the adjacent `Base / Joint` switch chooses between the base and end-effector XYZ axes or the J1–J7 rotation axes with their `+` / `−` directions;
  - Focus: Recenter camera on the robot;
  - Top View: Jump to top-down orthographic view;
  - Fullscreen: Open enlarged high-resolution viewport dialog.

### 3.2 Pose Monitor

Joint and Cartesian readings share one "Status" card, with both columns visible at once and four decimals each (0.0001 rad on the joints, 0.1 mm on the TCP):

- Joint Space (left column): Real-time angles for joints 1–7 (rad);
- Cartesian Space (right column): Tool Center Point (TCP) spatial coordinates (`X:`, `Y:`, `Z:` in meters) and Euler angles (`RX:`, `RY:`, `RZ:` in radians) relative to the base coordinate frame;
- When the firmware has no Cartesian planner the right column says so instead of showing an invented pose.

### 3.3 Live Telemetry Curve

Shows one real-time waveform at a time; you pick which metric it plots:

![Telemetry Curve](images/en/06_solo_telemetry.png)

- Placement: the panel sits under "Current Pose" in the left column at a fixed height (about 10rem, scaling with the window's font size), enough for one readable chart. The `Hide joint metrics / Show joint metrics` control at the right end of the title row collapses it to the title row, and the choice is remembered across reloads;
- Metric Tabs: Switch between Coil temperature (°C), Velocity (rad/s), and Torque (Nm). The panel draws only the selected metric; the tabs are how you look at the others, instead of squeezing three charts together. The three tabs share the title row with the title and "Pause/Resume".
- Remembered Choice: The selected metric is restored the next time you open the control page; coil temperature is the default.
- Channel Filters: The joint list has its own row under the title row, one checkbox per joint. Tick a box to plot that joint, clear it to hide the curve; the checkbox accent matches the curve colour. "Select All" closes the row on the right.
- Hover Readout: Hovering the chart floats that moment's per-joint values and unit next to the cursor, two columns wide and colour-matched to the curves; it disappears when the pointer leaves. The readout floats above the panel, so the card never clips it.
- Current Readings: The J1–J7 numbers above the chart are the latest sample for the selected metric.

---

### 3.4 Control Bar & Modes

Consolidates global robot controls and operating mode selection:

#### Primary Controls

The first row of the control bar holds six buttons ordered by kind: the two state switches first (Enable / Zero Gravity), then the two fault-recovery commands (Reset / Clear Fault), then the two motion commands (Go Home / Ready Pose). Each button carries an icon from the gripper panel's set — power, feather, rotate, warning triangle, house, target — beside its label. Six across needs a wide window, so on a 1440-wide window the row folds into two rows of three; the buttons themselves do not change:

- Enable / Disable: Controls motor power and holding state. The label states what the next press does: **Enable** while the arm is released, **Disable** while it is energised. An energised arm turns that button into the row's only solid green (label and icon reversed out), so the current state is visible at a glance; the other five, Reset included, are outline buttons.
  - Click Enable: Energizes motors and locks current pose into ready state. While the arm is released or faulted, this press clears the drives' latched faults first, then energises;
  - Click Disable (the same button reads "Disable" while the arm is energised): cuts motor holding torque immediately; the arm will drop under gravity. Always support the arm or rest it on a secure surface before disabling;
- Zero Gravity: Press once to enter zero gravity (the button turns blue), press again to leave it and return to position mode. Support the arm before entering; on exit it re-locks the current pose at high stiffness;
- Reset: Resets the controller (firmware `0x14 reset`) — clears latched faults and re-anchors the trajectory reference to the current measured pose. It is not a full reboot, and it does not also send Clear Fault;
- Clear Fault: Clears the latched fault bits in each drive's RAM (firmware `0x13 clear_faults`: overcurrent, overtemperature, overvoltage, undervoltage). It does not write flash. Press it first once the obstruction or overheating is resolved and the drives have cooled;
- Fault reasons: On firmware 1.12.3 and newer the console queries the firmware's per-axis fault reasons and the arm-wide rigid-hold reason on demand while a fault is latched, and lists each latched axis with its cause and recommended action in the top-bar fault alert (for example `J4: CAN feedback lost`). On older firmware it falls back to the joint fault bitmap / driver status code;
- Go Home: Moves all axes to the upright zero point (all joints at 0 rad) together, at a fixed low synchronized speed. Typically used for initial calibration or recovery. If the current pose is outside the soft limits, it falls back to the firmware's low-speed home (not synchronized) and explains why on screen;
- Ready Pose: Moves all axes to the current ready/folded pose together (synchronized), serving as an ideal baseline for operations. The factory default is `[0, 0.5, 0, -1, 0, 0.6, 0]` rad (trimmed or padded to the arm's joint count). The chevron beside the button opens the ready/folded pose options:
  - Set current pose as ready/folded pose: Saves the arm's current measured joint angles as the ready/folded pose. It asks for confirmation before overwriting, validates that the angle count matches the arm's joint count, that every value is finite and that each angle is inside the soft limits (read from the controller via `get_joint_params`, falling back to the built-in limits), and rejects invalid poses with a clear message. The pose is persisted by the local daemon in `ready-pose.json` under its config directory, independent of the webview port/origin, so it survives a restart or a fallback daemon port (49321 busy → 49322/49323); browser local storage is kept as a fallback/cache, and an existing local-storage pose is migrated on first load. Missing, corrupt or invalid stored data falls back to the default. Saving sends no motion command. The action is disabled while the arm is not connected or enabled, while it is in zero gravity, moving or faulted, and while a trajectory replay is active; the dialog shows the reason as visible text rather than only a tooltip;
  - Restore default: Asks for confirmation, then restores the factory pose `[0, 0.5, 0, -1, 0, 0.6, 0]` rad and sends no motion command. It stays available whenever a custom pose is stored locally, including a stale custom pose that no longer matches the arm's joint count or soft limits (such a pose is ignored and shown as default with a note until cleared);
  - A dot beside the button label and the button tooltip show whether the active ready/folded pose is custom or the default. Moving to it still uses the synchronized `movej_sync` path (all joints arrive together), the global speed factor and the takeover path, and STOP remains available. There is one customizable ready/folded pose (not separate ready and folded poses);
- STOP (Emergency Stop): A unified E-stop: one click sends `estop` to the arm (when connected) and `gripper.stop` to the gripper (when connected). It immediately aborts all ongoing motions and locks the arm in place, and stops and latches the gripper. STOP stays enabled during zero gravity, trajectory replay and while the gripper E-stop is latched; only sim mode or neither device connected disables it (with only the gripper connected it stops only the gripper). If either device's stop is not delivered, an error toast names the device. In case of personnel danger or equipment collision, cut main power immediately.

**Do not** use Reset or Clear Fault as a stop button: the firmware counts both `0x13` and `0x14` as commands that discard the in-flight Cartesian plan (`cart_invalidate_before_motion()`), so pressing either silently drops the linear move that is currently running. Use STOP to stop; the two fault commands only exist to clear a latched alarm after its cause is gone.

#### Operational Modes

- Position Mode: Standard closed-loop servo control mode, high-stiffness position hold, precisely executing joint micro-stepping or Cartesian trajectory commands. This is the mode whenever zero gravity is off;
- Zero Gravity Mode: Enables dynamic gravity compensation and zero-force teaching algorithms; motors cancel arm gravity in real time, allowing smooth manual lead-through by hand. The control bar's Zero Gravity button toggles it, and the badge at the bottom-left of the 3D preview shows the active mode (for example "Zero Gravity · Real");
- Speed: On its own card to the right of the Joint / Cartesian mode switch card; the `−` / `+` stepper at the right end of the slider nudges it by 1% per click; press and hold to adjust continuously. Range 1%–100%; it sets the speed factor of each motion command. It is a **per-motion** multiplier, not the global governor. TCP speed depends on the pose, so the UI does not show a fixed mm/s value. Go Home uses a fixed low synchronized profile and ignores it.

---

### 3.5 Joint Motion Control

- Joint / Cartesian mode switch: the top of the jog area switches the control set; the bottom of the control area follows the mode — Joint mode shows Taught trajectories and Cartesian mode shows the multi-point waypoint list, each filling the remaining height;
- Joint direction buttons: each J1–J7 row has its own `−` / `+` pair, 14 buttons total. A click steps that joint by 1%; press and hold to move continuously, and release to stop. The hold speed is the lower of the global slider and 10% of rated speed, so even a 100% slider cannot exceed 10%; the active cap is shown next to the Joint Motion title. In staging mode (Send on Release unchecked), holding only adjusts the staged target quickly; nothing moves until Send;
- J1–J7 Independent Sliders: Mapped to the joint limits. While a move is in flight the slider shows the **commanded target** (percentage and radians), while the Status card keeps showing the **measured** joint angle; once the move lands the slider follows the measurement again;
- Send on Release:
  - Checked (default): Command is issued immediately when releasing the slider; the "Send" button in the panel header is greyed out but stays in place;
  - Unchecked: Staging mode; adjust multiple sliders and click "Send" to execute a coordinated multi-joint motion.

---

### 3.6 Cartesian Motion (Cartesian Space)

Supports spatial pose adjustments referenced to the end-effector tool:

#### Directional Jog

![Cartesian Jog Controls](images/en/08_solo_cartesian_jog.png)

- Reference Frame:
  - Base: Grounded to the robot mounting base;
  - Tool: Dynamic reference aligned with tool TCP orientation;
- Translation Pad (a cross): the top pair is `Z+ / Z−` (up/down), the vertical axis is `X+ / X−` (forward/back) and the horizontal axis is `Y+ / Y−` (left/right). Long-press for continuous linear moves; stop on release. Step size 1 / 5 / 10 / 25 / 50 mm, chosen on the title row;
- Rotation Pad (the same cross): the top pair is `RZ+ / RZ−`, the vertical axis is `RY− / RY+` and the horizontal axis is `RX+ / RX−`. Long-press to rotate around the TCP; stop on release. Step size 0.2 / 1 / 5 / 10 / 15 / 30°;
- Two cards side by side: the Cartesian Motion card on the left holds the jog pads and the linear-motion card on the right holds the absolute pose inputs, with no sub-mode tabs to switch between;
- Reference frame: `Base Frame / Tool Frame` lives on the title row and already says which frame is in use, so the separate origin badge is gone.

#### Linear Motion to a Target Pose

![Cartesian Linear Motion](images/en/09_solo_cartesian_movel.png)

- Target Pose Input: Enter target `X, Y, Z` coordinates (m) and `Roll, Pitch, Yaw` angles (rad);
- Sync Current: Populate inputs with live TCP pose for precision fine-tuning;
- Execute: the end effector travels the **straight line** from its start to the target (firmware `0x3A`, a Cartesian straight move) and the orientation is interpolated along the shortest arc; the start is the live measured TCP, not the values in the fields;
- ⚠ The firmware accepting the command does not mean the arm stopped on the target: a later motion can supersede the trajectory, so read the live TCP in the Status card for the real landing point.

#### Multi-point waypoints

- Preconditions: the arm must be connected, enabled, not in zero gravity and free of faults, and the firmware must support Cartesian planning. Otherwise Record current, Replace selected and Run waypoints are disabled, and their tooltip explains why;
- Record current: append the live TCP pose to the waypoint list at the bottom of the Cartesian control area. Up to 32 points; at the limit the button is disabled and says so;
- List: shows the index and pose; hover a row for the full 4-decimal pose. Click a row to load it into the target fields (rounded to 4 decimals), then use Replace selected to edit it; `↑` / `↓` reorder and the trash-can delete button removes the row after confirmation;
- Run waypoints: opens a confirmation dialog showing the point count, the global speed (up to 100%) and a warning that the arm first moves to waypoint #1. On confirm the firmware executes `move_path` through the list in order. It is a single blocking command with no per-point feedback, so the panel shows an indeterminate progress bar while running. When it returns, the panel reports completion, a warning if the arm did not confirm settling at the last waypoint, or failure; the STOP button stops the path. Editing and other motion controls are locked while the path is running;
- Clear: asks for confirmation, then removes every waypoint. The waypoint list is persisted by the local daemon in `waypoints.json` under the platform data directory (`$XDG_DATA_HOME/litearm-studio/`, default `~/.local/share/litearm-studio/` on Linux; `~/Library/Application Support/litearm-studio/` on macOS; `%LOCALAPPDATA%\litearm-studio\` on Windows), independent of the webview port/origin. A `waypoints.json` left in the old config directory is migrated automatically on first load. Browser local storage is a fallback/cache, and existing local waypoints are migrated on first load. Waypoints survive a refresh, restart or port change, and switching between Joint and Cartesian mode.

---

### 3.7 LiteGrip Gripper

The LiteGrip two-finger parallel gripper shares the arm's CAN bus and fills the control page's right column below the E-stop. It is available in the Linux build only: its SDK needs Linux SocketCAN (`PF_CAN`), which the Windows build cannot load. On Windows the panel stays in place, disabled and labelled **Linux only**; the rest of the page is unchanged. It has its own connection and enable controls plus a local Stop button (the same `gripper.stop` as the top-right unified STOP); the CAN channel, mounting, calibration and travel are configured in **Settings → Gripper & bus** (§5.3), and the panel repeats the channel and CAN ID as one line of monospace text at the bottom.

- Connect / Disconnect: open or close the gripper session. **Connect** is available only when the daemon runs a gripper session. The Windows build never has one; on Linux, start without `--no-gripper` and with the `litegrip` SDK installed;
- Enable / Disable: energise or release the gripper drive. Opening, closing and calibration need the drive enabled;
- Opening: the slider sets the target opening in millimetres and sends it on release; the live reading sits next to the panel title;
- Open / Close: drive to the open or closed mechanical stop;
- Grasp: close with the **target force** limit, so a fragile part is not crushed;
- Zero gravity: release the drive so the jaws can be moved by hand;
- Stop / Release Stop / Clear Fault: stop immediately (the same `gripper.stop` as the top-right unified STOP), release a latched stop, and clear a drive fault;
- Gripper parameters (collapsed by default): **target force** (0–40 N) and **move speed** (5–150 mm/s);
- Calibration: the panel names the calibration in effect — a measured file, or a nominal template — and warns when the numbers are the program's own bundled default. With the nominal template it refuses millimetre targets until you run the zero calibration.

### 3.8 Taught trajectories

The **Taught trajectories** card at the bottom of the control area, below the joint card (shown in Joint mode; Cartesian mode shows the waypoint list in the same slot), records a zero-gravity drag as a replayable joint trajectory. Each row shows its sequence number, name, sample count, recorded duration and creation date.

- Start recording: support the arm, then click **Start recording** once the arm is ready. If the arm is not in zero gravity yet, it enters zero-gravity mode automatically first (the button shows **Entering zero gravity…**) and recording starts once that succeeds; if entering fails, recording does not start and a notice is shown. The daemon records the SDK's 100 Hz state frames with their frame timestamps, joint angles (`q`) and joint velocities (`dq`); the header shows a live recording indicator with the sample count and elapsed time;
- Stop recording: click **Stop recording**. Once the stop is confirmed, the console automatically leaves zero gravity, so the trajectory is ready to replay. A take with fewer than 2 samples is discarded; every other sample is kept as recorded — no reduction to a fixed point count and no resampling of the timing. A single trajectory holds at most 60000 samples (about 10 minutes): once full, the daemon stops recording automatically and the console saves the take directly into the library with a notice; if the library is full at that moment, the take stays pending with a notice;
- Name and save: enter a name and click **Save**. The library holds up to 500 trajectories. When the limit is reached, recording cannot start and a notice asks you to delete or export a trajectory first. The library is persisted by the local daemon under the platform data directory (`$XDG_DATA_HOME/litearm-studio/`, default `~/.local/share/litearm-studio/` on Linux; `~/Library/Application Support/litearm-studio/` on macOS; `%LOCALAPPDATA%\litearm-studio\` on Windows), independent of the webview port/origin: `trajectories.json` is the metadata manifest, and each trajectory's samples live in a separate file under `trajectories.json.d/` beside it. A `trajectories.json` left in the old config directory, as well as the old single-array library format, is migrated automatically on first load. Browser local storage is kept as a fallback/cache, and existing local-storage libraries are migrated on first load;
- Trajectory manager: the **Manage trajectories** button in the header opens a separate dialog (disabled while recording or replaying) where you can search by name, select one or all shown trajectories, export the selection, the whole library, or a single row as JSON, import JSON, and delete the selection after confirmation;
- Export / import: JSON export is lossless and re-importable. In the desktop app the daemon shows a native save dialog and streams each trajectory from disk directly into the chosen file (whole-library export is not capped by the 128MB API limit and is bounded only by disk space); without a window it falls back to browser download. While exporting or importing, the manager dialog shows a busy state and, on the fallback path, per-trajectory progress. Import picks a JSON file (the exported `litearm-studio.trajectories` wrapper or an old `trajectories.json` array); the daemon validates every sample and the trajectory limit first, and rejects the whole batch if any entry is invalid or the limit would be exceeded; colliding ids receive fresh ids;
- Edit: click the sliders button on a trajectory row to open the point editor (disabled while a replay is active). It lists samples page by page with index, timestamp and J1–Jn angles in rad; use the jump field to reach any sample of a long 100 Hz recording. Select a sample to change its joint values and click **Apply change** — values must be finite and within the joint soft limits, otherwise the edit is rejected with a message — delete that sample, or trim a number of samples from the start and/or end. Opening and editing never moves the arm. Remaining samples keep their recorded timestamps; when a sample's joint values are edited, its recorded velocity (`dq`, used as replay feed-forward) is recomputed from neighbouring samples, while untouched samples keep their recorded `dq`. **Save changes** validates the result (at least 2 and at most 60000 samples, finite numbers, consistent joint counts, strictly increasing timestamps) and persists it through the daemon trajectory store and local-storage cache, keeping the trajectory's id, name and creation date; closing with unsaved edits (Cancel, the close button, Escape or clicking outside) asks for confirmation before discarding them;
- Replay: click the play button on a trajectory row. If zero gravity is active, the confirmation dialog explains why replay cannot run in that state — replay streams joint-follow commands in position control, which the zero-gravity hold rejects — and its confirm button becomes **Exit zero gravity and replay**: the console exits zero gravity first (re-locking the current pose at high stiffness), then starts replay once that succeeds. If leaving zero gravity fails, replay does not start and a notice is shown; the dialog closes before the transition so STOP stays reachable. The confirmation dialog shows the sample count, recorded duration and date, and lets you choose a replay speed multiplier (0.25×, 0.5×, 0.75× or 1×, default 1×) with the estimated replay time. Playback can only be slowed down, never sped up: faster playback deforms the trajectory because the firmware joint-follow speed table cannot track the accelerated reference. Replay follows the recorded timestamps at the chosen multiplier and streams joint-follow commands (no per-point blocking move or arrival gate); the global speed slider does not cap it. A progress bar tracks the current sample, elapsed and recorded time. Click the stop button on the row to cancel — it shows **Stopping…** until the controller confirms the stop. STOP, disable, a fault, entering zero gravity, or a lost connection also stops it;
- Failures and locking: a replay failure keeps the last progress visible and reports the failure stage, sample index/total and error message; while a replay is active (including the transition that exits zero gravity before replay), other motion controls (home, ready pose, zero gravity, joint jog, Cartesian jog/movel and waypoint run) are locked;
- Rename / delete: the pencil opens a rename dialog; the trash button asks for confirmation before deleting;
- ⚠ Recording and replay need opposite zero-gravity states: clicking **Start recording** enters zero gravity automatically when needed and leaving zero gravity discards the current take; replay asks for confirmation and exits zero gravity first, and the next recording re-enters it automatically. Confirm the path is clear and keep STOP reachable before replaying.

### 3.9 VR teleoperation (`/vr`)

The VR page mirrors the VR control chain (headset → `litearm-vr-bridge` → IK teleop → follow service → arm). The daemon talks to the bridge over zenoh (`--vr-endpoint`, default `tcp/127.0.0.1:7447`), starts the installed bridge (`litearm-vr-bridge` user unit, or `--bridge-cmd`) on launch, and stops only the bridge it started (unless `--keep-bridge`).

- **Layout**: left — status: VR link summary (full diagnostics in **Link details**) and a combined **Joint status** card with one row per motor showing joint angle, current torque and session peak (MOS/coil temperatures on hover); middle — the live 3D preview only; right — actions: the full-width **E-STOP** (sends `stop` to the follow service and stops forwarding), **Start / Stop**, the gripper card and **Arm Mapping**; the top bar shows the overall VR state, the current controller and **Link config**;
- **Arm Mapping**: which serial port belongs to which arm and which CAN bus to its gripper, saved on the bridge and editable only while teleoperation is not running;
- **VR Link**: the summary shows the five hops (headset → bridge → IK → follow → arm); full diagnostics (rates, latency, frames, bridge processes and recent events) open from **Link details**;
- **Gripper**: open/close is driven by the **headset trigger** through the bridge (`effector` → `gripper_server`); this page has no open/close buttons. `gripper_server` (TCP 9003) is supervised by the bridge when its endpoint is local: it starts with Teleop, the bridge verifies it is enabled (sending one open target if limp), and the gripper card shows the service state, the unreachable reason and a **Retry / Recheck** button. Taking the gripper back to manual control stops it through the bridge before the CAN lease is released;
- **Link configuration**: the bridge's editable settings (machine, mounting, following, bridge service, safety) with source and when each change takes effect;
- **Device ownership**: while the bridge is available the arm serial and the gripper CAN port reported by the bridge belong to VR (the daemon holds the lease on the bridge's behalf; the gripper port is claimed as soon as a bridge snapshot reports it). Manual **Connect** is refused with the current holder and needs an explicit **Take over**; taking over stops VR teleoperation, releases the bridge processes and hands the device to manual control. Starting VR teleoperation while manual control holds the arm or the gripper likewise needs **Take over & start**. If the bridge is unavailable the daemon falls back to normal USB auto-discovery; `--no-vr` disables the VR channel and bridge management.

### 3.10 Isomorphic teleoperation (`/teleop`)

The Teleop page runs the leader/follower (isomorphic) teleoperation stack inside Studio. The daemon supervises the reference workers as child processes and keeps exclusive device leases, so no other page or standalone process can open the same CDC port or CAN bus. Opening this page does not auto-connect the manual arm session; if a manual connection already holds a device, starting teleop requires an explicit **Take over** first (handover only; Start stays a separate click).

- **Layout**: left — status: the compact **Leader–Follower Link** card (no duplicate endpoint descriptions or Running/Stopped badge), one merged **Device Status** card combining leader/follower arms and grippers (per-joint tables still show q, dq, torque, MOS/coil temperature and err; `err != 1` is highlighted; a healthy/alert badge while active, with derived alerts for faults, follower not matched, high frame age, watchdog trips, rejects, and gripper watchdog hold, over-torque and mismatch; idle or disconnected sides collapse to compact rows), and a bottom **Recent logs** card showing recent records from the same structured daemon log stream as the Logs page (category `teleop`, newest first), with a **View more** link in the card header to `/log?kind=teleop`; middle — only the live 3D arm preview card (reuses the control page's single-arm preview with a Leader/Follower toggle, defaulting to Follower; pose comes from `teleop_state` q, with a data-source badge; toggling resets when the selected side has no snapshot), filling the column; right — actions: the full-width **E-STOP** at the top, then the **Arm Teleop** card (leader/follower CDC port selects and **Refresh**, peer address, Link ID, Start/Stop, conflict **Take over** and error; on first open with exactly two arms detected and no saved configuration the leader/follower ports are prefilled one leader / one follower) and the **Gripper Teleop** card (leader/follower CAN channels, peer address, Gripper ID, follower torque limit, Align on start, Start/Stop, conflict banner and error); operation cards no longer show boxed simulation warnings (a single compact hint line instead) and field hints are condensed; the top bar shows the overall state, current controller/owner (Teleop / other holder / Idle, matching the VR page) and the clock;
- **Arm Teleop**: click **Start** to start the selected side(s); **Stop** stops forwarding and holds the follower in place with `movej` (never disables);
- **Gripper Teleop**: independent from the arm link, with its own **Start** / **Stop**;
- **E-STOP**: one unified action — stops arm and gripper teleoperation, disables all arm axes, ends the teleop session and releases the device leases. While teleop holds the arm or the gripper, Studio's global STOP also routes here;
- **Logs**: worker structured logs (watchdog trips, link state, faults and start/stop events) go to the daemon log stream (category `teleop`); the bottom **Recent logs** card in the left column shows the most recent records from that same stream (newest first), and its header's **View more** link opens the Logs page filtered to teleoperation (`/log?kind=teleop`). Operation errors stay inline or appear as toasts;
- **Device ownership**: if manual control or another owner holds a selected device, starting is refused with the current holder; use **Take over** to release it safely first. Take over only hands the lease to teleop and leaves the card at **Taken over · not started**; press **Start** to launch the workers, or **Stop** to release the lease without starting. Stopping teleop, E-STOP or exiting Studio stops the workers in order and releases their leases.
### 3.11 Joint zeroing (Settings → Zeroing)

The **Settings → Zeroing** tab writes new zero points to the motors, for example after replacing an encoder or motor, or when the mechanical zero has drifted. It is distinct from **Go Home**: Go Home moves the joints to their saved zero position, while zeroing drives them into their hard stops and writes a new zero. Zeroing requires a real 7-joint arm on firmware 1.14.2 or later; simulation and older firmware are refused with the reason shown on the tab.

- **Safety** — Secure the arm and clear the workspace. The arm moves through a wide range during automatic zeroing. Before confirming, check that the surrounding area is safe, the end effector is fully removed, and the arm is near its zero position. Each zero write releases the whole arm for about 2 seconds and it may drop — support the arm first. A written zero cannot be undone.
- **Speed** — Automatic zeroing (seek and return), manual jog and Go Home share the **Speed** setting (0.02–3.0 rad/s). Press Enter or leave the field to save the speed. Studio restores it after a reload or restart in the same browser profile at the same address and port. If the port changes, check the speed before starting. Studio uses 0.30 rad/s when the current port has no valid saved value.
- **Auto zeroing**: multi-select the joints under **Scope** (J1–J7 buttons, all selected by default, run in J7 → J1 order; at least one required), confirm the warning dialog and start. The table shows each joint's live angle and status. **Stop and disable** releases the arm immediately; joints already written keep their new zero. When the run finishes, the arm stays held (see **Continuing while held** below). Power-cycle the arm and read back the zero to confirm.
- **Manual zeroing**: J1 is selected by default; choose any joint J1–J7 and confirm to start. That joint is released while the other joints hold. Move it by hand or hold **− Jog** / **+ Jog**, then click **Write zero** and confirm the shown angle. **Cancel and disable** abandons the manual zero and disables the arm. Writing the manual zero uses the same ~2-second release.
- **Go home**: click **Go home** and confirm; all joints move to 0 rad at the current speed and stay held (no zero is written). Refused with a reason when a joint is outside its soft limits.
- **Continuing while held**: after auto or manual zeroing the arm stays enabled and held; there is no need to disable first — start manual zeroing on another joint, run auto zeroing again, or go home directly in the same holding session. While held, the controller soft limits are restored, so the control page reads the real soft limits and the tuning page can read and apply parameters. Sending a joint/Cartesian move, home, or zero gravity from another page ends the zeroing holding session and that command takes over the enabled arm directly. **STOP**, **Disable**, or the result card's **Disable** ends the session and releases the arm.
- **Result and locking**: the result card lists every processed joint with its status and failure reason, and offers **Disable** while the arm is still held or **Dismiss result** once it is disabled. While a zeroing job is active, other arm commands are refused; **STOP** and disable remain available.

---

## 4. Logs

The Logs page carries two kinds of record, one tab each: **Log Records** (the daemon's structured event log) and **Samples** (motion telemetry).

### 4.1 Log Records

The daemon writes every event to a JSONL file of its own, and this tab is a view of that file — the records outlive the page, so they are still there after a restart or from another machine. Filter by level and category, search the messages, and expand a row for its sequence number, trace ids, source and raw fields. **Load Earlier** widens the window, **Export JSONL** saves what is loaded, and **Clear local cache** drops this browser's copy (the daemon's file is untouched). The header line reports whether the stream is live, and counts what the link had to drop.

### 4.2 Telemetry Sampling & Session History

The Samples tab keeps two different records, and they are worth telling apart:

- **Daemon samples** — one row per second: run state, peak temperature, peak speed, peak torque and the fault axes, written by the daemon's own log at DEBUG — and that log defaults to INFO, so they are recorded only when the daemon runs with `--log-level DEBUG`;
- **Browser sessions** — while the console is connected it records the state stream at 20 Hz into this browser's local storage:
  - Session list: chronologically displays recording sessions with start time, duration, sample count, and storage size;
  - Detailed inspection: select any session to inspect per-timestamp joint angles, velocities, torques, and driver temperatures;
  - Storage retention limit:
    - Click the "Retention: N MB" edit button at the top;
    - Configure storage quota between 10 MB and 500 MB;
    - Oldest sessions are pruned automatically upon reaching quota.

### 4.3 CSV Data Export

Click "Export CSV" to download the selected session's time-series data as a `.csv` file for analysis in MATLAB, Python (Pandas), or Excel. A save dialog opens with `telemetry-session-<id>.csv` as the suggested name, starting in your Downloads folder; pick any location. After it is written, a message states the full path. **Export JSONL** on the Log Records tab works the same way. Timestamps in both exports follow **Settings → Display** (§5.7): the CSV `ts` column and the JSONL `ts` field are written in the chosen time zone with their UTC offset, while the stored values stay UTC/epoch.

### 4.4 Link Diagnostics

For link health, use **Settings → Diagnostics → Firmware self-test**: it runs a kinematics self-test and reports the link diagnostic counters (CRC errors, dropped FIFO frames) — those are the first numbers to move when the USB link misbehaves. Overall runtime metrics live in the top bar (enable, run state, fault state).

---

## 5. System & Algorithm Settings

The Settings page is organised into nine tabs: **Payload / Mounting / Diagnostics / Gripper & Bus / Activation / Firmware update / Zeroing / Display / About & updates** (activation is covered in §1.4, the firmware update in §5.6, the display settings in §5.7, zeroing in §3.10).

### 5.1 Payload

Configure the tool/workpiece mass and centre of mass used by the firmware's gravity feed-forward.

- **Mass** (kg) and **centre of mass X / Y / Z** (metres, relative to the tool flange), corresponding to feed-forward items 4 and 5;
- ⚠ The firmware **silently clamps** these values (mass to ≥ 0, centre of mass to ±1 m) instead of rejecting them, so the "effective" line on the panel is the truth — it is what was read back after writing.

---

### 5.2 Mounting

How the base is mounted (upright / inverted / side ±x / ±y). The firmware has no separate mounting-pose command — it only takes the **gravity vector** in the base frame (m/s², feed-forward scalar item 6) — so this tab lets you pick the mounting and works out the vector.

- **Choose the mounting direction**: six presets, each with its base_rpy and gravity vector; the button names the three numbers that will be sent;
- **Mounting pose and vector**: `g = R(base_rpy)ᵀ·(0,0,-9.81)`, the same expression as the firmware's `kin.c`. Editing rpy recomputes the vector; editing the vector marks rpy as "Custom" (the inverse is not unique, so it is not solved). Each axis accepts the firmware's range for item 6 (±50 m/s²);
- **Read current / Send (arm must be disabled) / Save to flash**: read the effective value back, write it to RAM, write it to flash;
- **Three gates (if any one fails, not a single frame is sent)**:
  1. **Never write what you have not read**: until the device's current direction has been read back successfully, Send and Save stay greyed out — otherwise the form's defaults (`[0,0,0]`) get written to the device as if they were a mounting;
  2. **The arm must be disarmed**: sending is blocked while the drives are enabled **or while the state is unknown** (not one state frame has arrived). Changing the gravity vector steps the gravity feed-forward within a single cycle, and the three components are **not atomic** — halfway through, the magnitude is 13.87 (1.41 g) with the direction 45° off. This page will **not** disarm the arm for you: disarming has physical consequences (the arm loses its holding torque), and that is a decision made on the control page;
  3. **A `|g|` more than 1% away from 9.81 asks for confirmation**: it catches the plausible-looking mistake of editing one component only (upright→side with z left at -9.81);
- **Post-write self-check**: once the write is done, the tab reports three things — the **read-back delta** (the three numbers read back vs what was written; only a difference within f32 rounding counts as a match), **`|g|`** (is the read-back magnitude still near 9.81), and **`G(q)` before/after** (the firmware model's gravity term: writing the same value must not move it, a changed value must). The first two only show that the bytes landed — **only the `G(q)` leg shows the value actually reached the model**. On firmware without that command (0x39) the line says "skipped" rather than pretending it passed;
- ⚠ A preset only fills the draft; nothing reaches the firmware until you press Send. The "Device now" line reads the firmware, not the draft you are editing.

---

### 5.3 Gripper & Bus

Configure the LiteGrip gripper on this CAN channel: **channel, CAN ID, mounting orientation, calibration file and measured travel**. On a build without a gripper session (Windows, or Linux started with `--no-gripper`), the section stays in place but is disabled and states the reason.

- Calibration comes from one of two sources: the **nominal template** (shipped with the SDK; it only declares the mounting orientation and nominal geometry and has never been measured on this machine — so millimetre targets are refused until you run a zero calibration) or a **measured calibration**;
- The mounting orientation must match the actual wiring; the panel says so explicitly when the declared and actual orientations disagree;
- The per-channel **travel record** is what every millimetre reading on screen is computed from; it must survive a restart;
- To import a measured calibration you can type its path, or press **Browse…**, which has the local program open a **native** open dialog over the **control machine's** filesystem (the machine running the local program, not the one in front of you). It starts in the folder of the path you typed (or the platform default folder), lists only `*.json`, and fills the path box with the absolute path you pick. Browsing needs no connection; importing does.

---

### 5.4 Diagnostics

- **Firmware self-test**: runs a kinematics self-test and reports the **link diagnostic counters** (CRC errors, dropped FIFO frames) — the first numbers to move when the USB link misbehaves;
- Overall runtime metrics live in the **top bar**: enable, run state and fault state.

---

### 5.5 Activation

See §1.4 for the activation steps.

---

### 5.6 Firmware update

> [!IMPORTANT]
> The arm is disabled during an upgrade and the emergency stop is unavailable. Before you start, make sure the arm is supported and nobody is within reach.

Get the firmware file (`.hex` or `.bin`) from your supplier first, and check that:

- the computer is connected to the arm over USB and the top bar reads Connected;
- the status badge at the top of the page reads Ready;
- you will not unplug USB or cut power during the upgrade.

**Steps:**

1. Click **Settings**, then **Firmware update**.
2. Click **Choose a firmware file** and pick the file from your supplier.
3. Check the version in the **Image summary**.
4. Read the confirmation notes and tick **I confirm the arm is in a safe state**.
5. Click **Start update** and wait for the progress bar to finish.

The page then reports that the update finished and shows the device's current version. You can press **Cancel update** before the firmware starts being written; after that it cannot be cancelled.

**If the board is already stuck in the bootloader:**

After a failed flash or a power cut, the controller can end up in the ROM bootloader (DFU). It has
no application then, so **no serial port appears** and the top bar cannot connect — which looks
exactly like an unplugged cable or a dead board, although the two need opposite things. The page
calls this state out separately:

1. Open **Settings → Firmware update**;
2. the page reports "a controller is sitting in the bootloader (DFU)" instead of "no controller connected", together with the **USB location** it found (e.g. `1-3.2`) — check that this is the board you plugged in: a second STM32 in DFU on the same computer would be found instead, and flashing it writes the controller firmware into the wrong board;
3. pick the firmware file, tick the safety confirmation and press **Flash and restart into the application** — **no connection is needed first**, and the board restarts into the application when flashing finishes.

Flashing is optional: power-cycling the board makes it try to boot the application; if the
application area is incomplete it stays in the bootloader, and then the steps above get it back.

**If something goes wrong:**

| Message | What to do |
| :--- | :--- |
| Controller not connected | Connect the arm, then upgrade |
| A controller is sitting in the bootloader (DFU) | The board has no application, so the top bar not connecting is expected. Flash it with **Flash and restart into the application**; power-cycling is the other option |
| A controller is sitting in the bootloader (top bar / toast) | Same as above: stop pressing **Connect** (it cannot succeed), flash the board from **Settings → Firmware update**, or power-cycle it |
| Flashing engine unavailable | This machine has no usable USB flashing engine. pyusb and libusb are required, and Windows also needs ST's WinUSB driver; if they are all present, contact your supplier |
| This firmware image cannot be used | Wrong file; get the correct one from your supplier |
| The arm is not disabled; aborted | Press **Disable** on the control bar and retry. The arm will sag under its own weight, so hold it steady |
| DFU device not found | Check the USB cable and retry; Windows also needs ST's WinUSB driver |
| Cannot open the DFU device (permission denied) | Linux only. Add the udev rule `SUBSYSTEM=="usb", ATTR{idVendor}=="0483", ATTR{idProduct}=="df11", MODE="0666"`, replug USB, and retry |
| Flashing failed | Retry; if it keeps failing, contact your supplier |
| Firmware written but the controller did not reconnect | Replug the USB cable and click **Connect** on the top bar |

**Good to know:**

- An upgrade does not change activation or factory calibration data.
- Use only firmware files supplied by your supplier.

---

### 5.7 Display

- **Current time and time zone**: the top of the page shows the live date and time in the selected zone, together with the zone name and its UTC offset; the same clock is shown on the right of the top bar on every page (with the `UTC±HH:MM` suffix when a custom zone is selected; hover for the full date and zone name);
- **Time zone**: defaults to **Follow system**; choose **Custom time zone**, type an IANA zone name (e.g. `Asia/Shanghai`; the field offers common zones as suggestions) and press **Apply**. The choice takes effect immediately and is saved by the local daemon in `display-settings.json` under its config directory, independent of the webview port/origin, so it survives a restart or a fallback daemon port (49321 busy → 49322/49323); browser local storage is kept as a first-paint cache and offline fallback, and an existing local-storage choice is migrated on first load;
- **Hour format**: 24-hour (default) or 12-hour;
- **Where it applies**: the Logs page time column, telemetry session list and sample details, CSV and JSONL exports (timestamps are written in the chosen zone as ISO 8601 with the real offset, e.g. `2026-12-19T14:03:05.123+08:00`; JSONL `ts_ns` stays UTC epoch nanoseconds), the update page's last-checked time, live chart axes, and the log export file name;
- **Invalid zone**: an unknown zone name — entered or stored — falls back to the system zone with a message on the Settings page;
- This only changes display and export formatting; it does not change the controller or the stored UTC/epoch timestamps.

---

## 6. Operational Safety Rules & Troubleshooting

### 6.1 Operational Safety Rules

1. Pre-Motion Check: Confirm the arm is connected (the top bar shows **port · firmware**), **already activated** (see §1.4), and free of faults, before enabling;
2. Drop Prevention: Always support the arm manually before disabling power;
3. Zero-Gravity Drag: Guide smoothly without violent whipping; keep hands clear of joint pinch points;
4. Emergency Stop (STOP): Use software STOP for immediate motion abort of the arm and gripper; cut power supply immediately in critical danger;
5. Configuration Integrity: Do not modify low-level system configuration files or firmware without authorization.

---

### 6.2 Troubleshooting Matrix

| Issue | Probable Cause | Recommended Action |
| :--- | :--- | :--- |
| Top bar shows "Connect Failed" | 1. Arm not powered, or the USB cable is loose<br>2. The device did not enumerate as `1d50:606f`<br>3. On Linux the current user lacks serial permission<br>4. Another process holds the serial port | 1. Check the USB cable and controller power<br>2. Confirm enumeration: `lsusb` should list `1d50:606f` on Linux, a COM port on Windows<br>3. On Linux, add the user to `dialout` and log in again (see §1.2)<br>4. Close the other program, or pass `--port` explicitly |
| **"Enable" does nothing** | The arm has not been activated yet | Follow §1.4. Everything except Enable works in the meantime |
| Activation shows an error | The message and its fix are listed in the table in §1.4 | Follow that table; if the consent box was not ticked, tick it and submit again |
| "Arm is moving, please wait" | In-flight motion in progress; mutex guard active | Normal safety behavior; wait for move completion or click STOP |
| Red fault indicator: "Joint N Fault" | Collision obstruction, overcurrent, or driver overtemperature (>80°C) | 1. Clear physical obstructions and allow cooling<br>2. Click **Clear Fault** on the control bar<br>3. If it does not clear, click **Reset**<br>4. Still faulted: support the arm, disable, and re-enable |
| "Controller in fault state" | Safety protection triggered (overspeed, boundary limit, communication timeout) | Clear Fault only clears latched drive alarms and Reset only resets the controller; neither guarantees a release. Support the arm, disable and re-enable. If it does not recover, restart the local program |
| Gripper shows "Disconnected" | Cable loose, device offline, or power drop | 1. Check the end-effector connector<br>2. Click **Connect** in the gripper panel<br>3. Click **Clear Fault** once the cause is gone |
| Gripper panel says **Linux only** and every control is disabled | This process has no gripper session. The Windows build cannot load the gripper SDK; on Linux, `--no-gripper` or a missing `litegrip` has the same effect | Windows: use a Linux control host for the gripper. Linux: start without `--no-gripper` and install the SDK (`make sdk` in a source checkout) |
| No telemetry recorded | Arm is not in "Connected" status | Telemetry starts automatically upon live connection |
