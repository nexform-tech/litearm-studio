English | [简体中文](OTA.zh-CN.md)

# LiteArm Studio OTA: research and shipped design

This document records the research, the design, and the shipped behavior of
over-the-air (OTA) updates in LiteArm Studio. It is for the maintainers who
release the feature, and for the reviewers who need to judge its security and
safety trade-offs. It explains why the updater lives in the daemon, what the
release manifest and the per-platform install paths look like, and how the
first OTA-capable version fits the current packaging and safety guarantees.

The facts about the current code and the external projects are sourced. The
install paths below are implemented in `daemon/src/litearm_studio_daemon/updates.py`
and covered by `daemon/tests/test_update_install.py`; the remaining hardening
items in §5 are still recommendations.

**Status.** P1 — the manifest generator, the startup check, and the UI prompt —
P2 — the portable self-update, download, verification, helper, and restart —
and P3 — the Debian package path through `pkexec apt-get` — are implemented.

P4 is implemented for the code-side items: **RSA/SHA-256 manifest signing** (the
daemon verifies with the standard library), **automatic rollback for portable
builds** when the new process dies before reporting health, and
**forced-update enforcement** through `minimumVersion` (motion commands are
refused; emergency stop, disable, reads, and firmware operations stay
reachable). Two P4 items are not code: **Authenticode** needs a purchased
code-signing certificate and Windows signing tooling, and a **self-hosted
mirror / China CDN** is deployment work; the base URL and asset URL overrides
are already in place for it.

## 1. Current state and constraints

The relevant facts come from the repository at the time of writing:

| Fact | Effect on OTA |
| :--- | :--- |
| The application is a Python daemon plus a React UI. The daemon owns the window through pywebview and is the only process that touches the arm. | The updater must run in the daemon. The UI cannot replace the executable or release the serial port. |
| The application is not a Tauri application. The old `lite-arm-studio` Tauri product is a different program. | The Tauri updater does not apply; it cannot be reused without a shell rewrite. |
| Windows ships a PyInstaller one-file executable (about 21.9 MB in v0.26.1) and no installer. | Self-replacement is practical, but Windows cannot overwrite a running executable. A helper process is required. |
| Linux ships a `.deb` (directory-shaped PyInstaller build, about 21.0 MB) and a portable one-file executable (about 23.6 MB). | The `.deb` is owned by dpkg and needs the package manager. The portable file can replace itself. |
| The version is injected at build time from the git tag into `_build_version.py`; `/api/health` reports it as `daemon`. | The update check can compare `__version__` with the manifest version. |
| A second launch always starts a new instance; two instances may run at once when they hold different devices (cross-process device locks). | A restart must wait for the old process to exit; otherwise the old version keeps its serial port and devices, and the new one cannot use them. |
| Closing the window exits the program. Exit releases the serial port and does not disable the arm, but it always disables the gripper (`server._teardown`). | Restarting during a grasp drops the object. Restarting mid-motion is unsafe. |
| `activation.py` is currently the only module that makes outbound requests, and its documentation says so. | The updater adds a second outbound path. The security and privacy documentation must change with it. |
| The release workflow builds on `ubuntu-22.04`, `ubuntu-22.04-arm` and `windows-latest` in a matrix. | The build legs hand their artifacts to one `publish` job, which writes the checksums and the update manifest once. |
| The Windows executable is not code-signed; `docs/INSTALL.md` documents the SmartScreen prompt. | An automatic update can launch an unsigned executable. Code signing is a separate decision and is recommended. |
| The repository and its releases are on GitHub, which may be slow or unreachable in some customer networks. | The default manifest can be on GitHub, but the updater must support a mirror base URL. |

Versions up to 0.26.2 (the last pre-OTA release) have no updater. The first
OTA-capable release must be installed manually once. After
that release is on the machine, later updates can be offered automatically. The
release notes for the first OTA release must say this explicitly.

## 2. Options considered

| Option | Verdict | Reason |
| :--- | :--- | :--- |
| Custom updater inside the daemon | Recommended | It handles the portable executable, the `.deb`, single-instance restart, and motion safety in one place. It needs only the standard library, which matches the repository's packaging scripts and its small dependency surface. |
| PyUpdater | Rejected | The last release was 4.0 on 2021-04-19. The GitHub repository was archived on 2022-09-26 and is read-only. |
| tufup | Fallback | It uses The Update Framework for signed metadata, which is attractive, but it is pre-1.0, depends on `python-tuf` and `cryptography`, and its README targets Windows and macOS primarily, suggesting native packaging for Linux. It does not handle a `.deb`. |
| Tauri updater | Rejected | The current application is not Tauri. Rewriting the shell to gain an updater would trade a working Python and pywebview stack for a Rust toolchain and a different packaging pipeline. |
| APT repository or winget | Complementary | Good for managed fleets and for users who already update through a package manager. It does not provide an in-app prompt or a one-click update on its own. |
| UI-only update | Rejected | The UI and the daemon are one versioned product. Updating only the static files creates version skew between the protocol peers, which is worse than downloading the full bundle. |
| Delta updates | Deferred | A 22 MB full download is acceptable for v1. Binary patches would add a patch format, a server, and a rollback story before the basic path is proven. |

## 3. Recommended design

The recommendation is a small updater in the daemon, one manifest attached to
every GitHub release, a startup check through the `releases/latest/download`
route, and platform-specific installers.

### 3.1 Update flow

```
startup
  └─ daemon.updates.Updater (background thread)
       ├─ GET {base}latest.json over HTTPS, 5 s timeout
       │    (on HTTP 404: GET {base}latest-<platform>.json)
       ├─ validate the manifest and compare versions
       ├─ keep the state in memory and expose it through /api/update
       └─ optionally broadcast one update notification frame over the WebSocket
UI
  ├─ GET /api/update on mount
  ├─ if a new version exists, show a banner or a dialog with the version,
  │  size, and a release-notes link
  ├─ POST /api/update/download → the daemon streams the asset to disk and
  │  computes SHA-256 while downloading
  └─ POST /api/update/apply → the daemon checks the safety gates, starts the
     helper or pkexec, and exits
```

The update check must not delay the window, the HTTP server, or the serial
session. It runs in a daemon thread after the server starts. A failed check is
silent: it writes a log record and leaves the UI without an update notice.

### 3.2 Release manifest

Each release carries one manifest, `latest.json`, covering every platform:

```json
{
  "schema": 2,
  "channel": "stable",
  "version": "0.27.0",
  "tag": "v0.27.0",
  "notesUrl": "https://github.com/nexform-tech/litearm-studio/releases/tag/v0.27.0",
  "minimumVersion": null,
  "platforms": {
    "windows-amd64": {
      "kind": "exe",
      "asset": {
        "name": "litearm-studio-0.27.0-windows-amd64.exe",
        "url": "https://github.com/nexform-tech/litearm-studio/releases/download/v0.27.0/litearm-studio-0.27.0-windows-amd64.exe",
        "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "size": 21897752
      }
    },
    "linux-amd64-deb": {
      "kind": "deb",
      "asset": {
        "name": "litearm-studio_0.27.0_amd64.deb",
        "url": "https://github.com/nexform-tech/litearm-studio/releases/download/v0.27.0/litearm-studio_0.27.0_amd64.deb",
        "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "size": 21897752
      }
    }
  }
}
```

The `platforms` map has one entry per platform key:

| Platform key | Used by |
| :--- | :--- |
| `windows-amd64` | Windows one-file executable |
| `linux-amd64` | Linux portable one-file executable, x86-64 |
| `linux-amd64-deb` | Debian package installed under `/usr/lib/litearm-studio`, x86-64 |
| `linux-arm64` | Linux portable one-file executable, arm64 |
| `linux-arm64-deb` | Debian package installed under `/usr/lib/litearm-studio`, arm64 |

The client derives `platform` from `sys.platform` and `platform.machine()`. It
must reject an unknown platform and an entry whose `kind` does not match the
running installation.

**Per-platform manifests and the transition.** Releases up to v0.33.x carry
only schema 1 manifests, one file per platform (`latest-<platform>.json`),
with `platform`, `kind` and `asset` at the top level. The client tries
`latest.json` first and falls back to `latest-<platform>.json` only on HTTP
404, so it keeps updating from old releases and from a mirror that has not
synced the combined file yet. The release workflow publishes both shapes
during the transition; once clients older than the combined-manifest support
have been upgraded, the per-platform files are dropped from new releases.
Dropping them earlier would strand the clients that only know schema 1.

**Signing keys.** A signed manifest carries an optional `signature` object:

```json
"signature": {
  "schema": 1,
  "algorithm": "rsa-sha256",
  "keyId": "litearm-2026",
  "value": "<base64 RSA signature>"
}
```

The signature covers the canonical JSON of the manifest without the
`signature` field (`sort_keys`, no whitespace, UTF-8). Generate the key once in
a secure environment:

```bash
python packaging/sign_update_manifest.py \
  --generate-key update-signing-key.pem --key-id litearm-2026
```

Store the private key as the `LITEARM_STUDIO_UPDATE_SIGNING_KEY` secret, the
printed public-key JSON as the `LITEARM_STUDIO_UPDATE_PUBKEY` repository
variable, and the key id as `LITEARM_STUDIO_UPDATE_SIGNING_KEY_ID`. The release
workflow signs every manifest when the secret exists. A build with the public
key variable embedded rejects an unsigned manifest with `signature-missing`;
without the variable it keeps the HTTPS + SHA-256 behavior.

**Do not use `api.github.com/repos/.../releases/latest` for the check.** The
unauthenticated API allows 60 requests per hour per IP, shared by every tool on
the machine, and a fleet behind one NAT address can exhaust it. The
`https://github.com/<owner>/<repo>/releases/latest/download/<asset>` route
resolves the newest release and redirects to the asset without consuming the
API quota. It also skips drafts and prereleases, which is the desired stable
channel.

`minimumVersion` drives the forced-update policy. When it is present and the
running version is lower, the daemon marks the update as `required` and refuses
energy-up and motion commands with `UpdateRequiredError`; `estop`, `disable`,
`stop_jog`, reads, and firmware operations stay reachable. The last successful
manifest keeps the gate on across failed checks. The gate is only as strong as
manifest reachability: `--no-update-check` or an offline machine disables it by
construction. `minimumVersion` must not exceed the manifest's own `version`:
otherwise installing the offered release would still leave the client below the
minimum, with motion blocked and no update left to install. The generator
rejects such a manifest, and the daemon ignores an unsatisfiable minimum rather
than enforcing it.

The manifest must stay backward compatible. The manifest generator on the
release branch may be newer than the updater installed on a customer machine.
Schema 1 stays accepted: add only optional fields to it, and remove or rename
a required field only after every supported client has been forced past the
old schema. A new schema, such as 2 for the combined manifest, is a separate
document; clients that do not know it are served the old file during the
transition.

### 3.3 Daemon changes

Add `daemon/src/litearm_studio_daemon/updates.py`. The module has four jobs:

1. Parse and validate the manifest. Reject a non-HTTPS URL, a malformed
   version, a short or non-hex `sha256`, a non-positive `size`, an unknown
   `schema`, a platform or kind mismatch, and a combined manifest that has no
   entry for this platform.
2. Own the state machine:
   `disabled | idle | checking | up-to-date | available | downloading | ready |
   applying | error`.
3. Download the asset with a size cap, stream it to disk, compute SHA-256, and
   delete the partial file on any failure.
4. Apply the update through the installer for the running distribution.

The daemon gains these HTTP endpoints:

| Endpoint | Purpose |
| :--- | :--- |
| `GET /api/update` | Current state, latest version, progress, and error code |
| `POST /api/update/check` | Manual check; the startup check also runs automatically |
| `POST /api/update/download` | Start the download |
| `POST /api/update/cancel` | Cancel the download and remove the partial file |
| `POST /api/update/apply` | Install and restart |

The POST endpoints use the same origin check as `/api/export` and
`/api/pick-file`. `GET /api/update` is read-only and can be served without an
origin check, like `/api/health`.

The command-line interface gains:

| Flag | Behavior |
| :--- | :--- |
| `--update-base-url URL` | Manifest base. An empty value disables the check. Defaults to `LITEARM_STUDIO_UPDATE_BASE_URL`, then the build-time value, then the production GitHub base. |
| `--no-update-check` | Explicitly disables the check for air-gapped machines. |
| `--update-allow-insecure` | Allows an `http://` manifest for local testing only. Production must refuse it. |
| `--apply-update <config>` | Hidden helper mode. It does not start a session or a window. |

The build injects the distribution and the optional mirror base the same way
it injects the version:

| Build input | Generated module | Value |
| :--- | :--- | :--- |
| `LITEARM_STUDIO_VERSION` | `_build_version.py` | The release tag without the leading `v` |
| `LITEARM_STUDIO_DISTRIBUTION` | `_build_distribution.py` | `portable` (default) or `deb` |
| `LITEARM_STUDIO_UPDATE_BASE_URL` | `_build_update_base_url.py` | Optional mirror base, ending with `/` |

A source checkout reports `source` and does not check for updates. The
distribution marker matters because the running file location determines the
install path, and the `.deb` build is a second PyInstaller build in the same
release job.

**Portable installer (Windows and Linux one-file).**

1. Check that the directory containing `sys.executable` is writable. If it is
   not, stop with `not-writable` and show the release URL and the downloaded
   file path.
2. Download the asset to `<target>.new` in the same directory, so the final
   replacement is an atomic `os.replace`. The download writes
   `<target>.new.part` first and only renames it after the size and SHA-256
   match.
3. Copy the current executable to a temporary directory. On Windows this copy
   is mandatory: the running executable is mapped and cannot be replaced, and
   the helper must not run from the same file it is about to replace. A
   directory-shaped PyInstaller build (the `.deb` payload) also copies its
   `_internal/` tree, because the helper would otherwise start without its
   runtime.
4. Write a JSON helper config with the parent PID, the target path, the source
   path, the expected SHA-256 and size, the original arguments, and the launch
   command. Spawn the copy with `--apply-update <config>`.
5. The old process responds to the UI, closes the window cleanly, and exits.
6. The helper waits for the parent PID to exit. It re-verifies the source file,
   moves the old target to `<target>.old`, replaces the target with
   `os.replace`, and launches the target. It keeps the old process's arguments,
   so `--fake` and other session-shaping flags survive the restart. The
   `.old` file is left in place as a manual rollback path; the helper also
   restores it automatically when the new process dies before reporting health
   (see "Automatic rollback" below).

Clean the PyInstaller private environment before spawning the helper and before
launching the new process:

- Remove `_PYI_APPLICATION_HOME_DIR`, `_PYI_ARCHIVE_FILE`,
  `_PYI_PARENT_PROCESS_LEVEL`, `_PYI_SPLASH_IPC`, `_MEIPASS`, and `_MEIPASS2`.
- Set `PYINSTALLER_RESET_ENVIRONMENT=1`.
- On Windows, pass `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP`. On POSIX,
  pass `start_new_session=True`.

PyInstaller 6.10 introduced `PYINSTALLER_RESET_ENVIRONMENT` and the `_PYI_*`
tracking variables. Without the reset, a spawned `sys.executable` is treated as
a worker subprocess of the old application, inherits the old `_MEI` directory,
and fails with `Failed to load Python DLL` after the old directory is gone.

The helper removes its temporary copy directory when it finishes; a successful
`.deb` install also removes the download directory. The helper log is kept at
`update-helper.log` under the platform state/log directory, so it survives the
cleanup. Windows cannot delete a running image, so outdated helper/download
directories (older than 24 hours) are swept before the next update.

**Do not replace the running executable from the parent process.** Windows
locks the image file. The helper copy is the portable pattern that works on
both platforms without a separate compiled updater.

**Automatic rollback (portable).** The helper passes
`LITEARM_STUDIO_UPDATE_HEALTH_FILE` to the new process. In headless mode the
daemon writes that file once the HTTP server is listening; in windowed mode it
waits until the GUI backend reports the window as actually shown
(`Window.events.shown`). Creating the window object is not enough: `run_window`
calls `on_ready` before `webview.start()`, and a backend that fails to
initialize (for example a missing WebKit or a `CXXABI` mismatch) never reaches
the shown event. If the new process exits before writing the marker (a missing
glibc symbol, a corrupt bundle, or a window that cannot open), the helper
restores `<target>.old`, starts the old build again, and exits with a failure
code. A process that is merely slow does not trigger rollback: after
`HEALTH_WAIT_S` the helper keeps the new build and leaves a log. The `.deb` path
has no automatic rollback; reinstalling the previous package is a manual
operation.

**Debian package installer.**

1. Download the `.deb` to a temporary directory under `/tmp`, directory mode
   `0755`, file mode `0644` — readable by root and by apt-get's sandbox user.
2. Verify the SHA-256 and size from the manifest before asking for privileges.
3. Read the package metadata with `dpkg-deb -f` and check that `Package` is
   `litearm-studio` and `Version` matches the manifest. This catches a manifest
   that points at the wrong asset.
4. Run a `pkexec` shell that copies the file to a root-owned directory,
   re-computes its SHA-256 there, and only then runs
   `apt-get install -y <copy>`. The user-level check and the authentication
   dialog are separated by an arbitrarily long window; without the root-side
   re-check, a same-user process could swap the `.deb` while the operator is
   typing their password and get an arbitrary package installed as root. The
   copy is verified after it is made, so the bytes apt-get reads are the bytes
   that were checked. `apt-get` resolves any new dependency from the configured
   repositories; `dpkg -i` would leave the package in a broken state if a
   dependency is missing.
5. Map the exit status: 126 is a dismissed authentication dialog, 127 is an
   authorization failure, 125 is a pkexec error, and 43 is the root-side
   checksum refusing the copy. Report these as distinct reasons; do not report
   a cancelled authorization as a failed download.
6. Restart through `/usr/bin/litearm-studio` after the old process exits, so
   `LITEGRIP_FACTORY_CALIB` is set by the installed launcher.

Every program executed through pkexec — `pkexec` itself, `sh`, `sha256sum`,
and `apt-get` — is resolved from root-owned system directories, and the
resolved target and its parent must be root-owned and not group/other
writable. The daemon's `PATH` is never consulted: a binary in a user-writable
directory such as `~/.local/bin` must not run as root.

**Do not overwrite files under `/usr/lib/litearm-studio` directly.** dpkg owns
them; a silent replacement leaves the package database describing the old
version. Use the package manager even when the download succeeded.

If `pkexec` or a polkit agent is unavailable, return `needs-privilege` with the
downloaded file path and the exact command the operator can run. A headless
machine without a polkit agent cannot show the authentication dialog, and a
silent failure would leave the operator waiting.

**Safety gates.**

`POST /api/update/apply` refuses the request in these cases:

| Condition | Response |
| :--- | :--- |
| A motion is in flight (`session.motion_in_flight()`) | `arm-busy` |
| A firmware upgrade is running (`session.firmware_running()`) | `firmware-busy` |
| The arm is enabled | Accept only with an explicit confirmation flag; the UI must warn that the arm stays energized across the restart and must be supported |
| The gripper is holding an object | Accept only with an explicit confirmation flag; the UI must warn that the restart disables the gripper and drops the object |
| The gripper is moving (`open`/`close`/`move` in flight) | Accept only with an explicit confirmation flag; the restart cuts the action short |
| The portable target is not writable | `not-writable` |
| The download is not complete or the hash is not verified | `not-ready` |

`firmware_running()` covers both the running upgrade thread and an upgrade
that has been admitted but is still validating its image and enumerating USB,
so the gate cannot open inside that window.

The daemon checks the gates again when the apply request arrives. It reserves
the install (`applying`) **before** the authoritative safety read; a command
that already passed the server-level check is stopped by the same gate inside
the admission critical section of `Session` (arm) and `GripperSession`. The UI
check is a convenience; the
daemon owns the safety decision, in the same way that the daemon owns the
activation and command gates.

Once the install is accepted, the gate does not stop at the request boundary:
the daemon refuses motion, energy-up, writes that the restart would cut short
(`activate`, `firmware_upgrade`, `save_params`, `reset_factory_params`), and
control-parameter writes that could disturb the still-energized arm
(`set_payload`, `set_gravity_*`, `set_inertia_scale`, `set_joint_param`,
`set_joint_limits`) with `UpdateInProgressError` until the process restarts.
This matters most for the `.deb` path, where `pkexec`/`apt-get` can stay open
for minutes: a motion started in that window would be interrupted when the
install finishes and the window closes. `estop`, `disable`, `stop_jog`, and
reads remain reachable.

**Forced updates (`minimumVersion`).** When the running version is below the
manifest's `minimumVersion`, `/api/update` reports `required: true`. The daemon
then refuses `enable`, `home`, `movej`, `movej_sync`, `movel`, `move_path`, `reset`, `zero_g_start`, and
the gripper motion/energy commands with `UpdateRequiredError`. `estop`,
`disable`, `stop_jog`, `zero_g_stop`, reads, and every firmware command remain
available, so an operator can always safe the machine before updating. The UI
shows the required-update warning in the banner, dialog, and settings section.

### 3.4 UI changes

Add a `useUpdate` hook that fetches `/api/update` on mount and polls while the
state is `checking` or `downloading`. The existing WebSocket stays unchanged;
polling a local endpoint is cheap and keeps the device protocol free of update
frames.

User-facing surfaces:

- A global banner or a top-bar badge when a new version is available. Clicking
  it opens a dialog with the current version, the new version, the download
  size, a release-notes link, and two actions: **Download and install** and
  **Later**.
- A settings tab named **About and updates** with the current version, SDK
  version, installation kind (`Portable` or `Debian package`), the last check
  time, and a **Check now** button. The startup check is always on when the
  daemon is enabled; `--no-update-check` and an empty base URL turn the whole
  feature off.
- A progress state during the download and an explicit error code when the
  install cannot proceed.

**Do not open the release-notes URL inside the application window.** The UI is
the control surface for the arm. Use a normal external link (the activation
consent page already uses `target="_blank"`) or show the URL as copyable text.

All new strings go into both `en` and `zh` locale files. The existing
`src/i18n/__tests__/keys.test.ts` fails when the two key sets differ or when a
literal key used in the source is missing.

**As shipped.** The global banner shows the available version and opens a
dialog with the release notes and the download action; the settings section
uses the same action component so the arm/gripper warnings cannot be missed in
either place. Download progress and cancel stay visible in both. A separate
"auto-check" toggle was not added: the startup check is on whenever the daemon
is enabled, and `--no-update-check` or an empty base URL turns the whole
feature off. The settings tab is **About & updates**, showing the state and the
same actions.

### 3.5 Release workflow changes

The `package` job builds the artifacts on a three-leg matrix and hands each
leg's files to a single `publish` job as workflow artifacts. The `publish` job
sees every artifact, so it writes the release metadata once:

1. `packaging/checksums.py upload` writes one `SHA256SUMS` file with one
   `<hex>  <name>` line per artifact. Users verify a download with
   `sha256sum -c --ignore-missing SHA256SUMS`. Earlier releases published a
   `.sha256` sidecar next to each artifact because the matrix legs raced to
   overwrite a shared file; one publish job removes the race.
2. `packaging/update_manifest.py` writes one schema 1 manifest per platform into
   a scratch directory and then merges them into the schema 2 `latest.json`:

```bash
# Working directory: repository root, with every artifact in upload/.
python packaging/update_manifest.py \
  --version "$VERSION" \
  --platform windows-amd64 \
  --kind exe \
  --asset "upload/litearm-studio-${VERSION#v}-windows-amd64.exe" \
  --out "$legacy/latest-windows-amd64.json"

python packaging/update_manifest.py --merge "$legacy"/latest-*.json \
  --out upload/latest.json
```

3. `packaging/sign_update_manifest.py --sign` signs `upload/latest.json` and,
   while the transition lasts, the per-platform manifests copied into `upload/`.
4. `gh release upload "$VERSION" upload/* --clobber` attaches the artifacts,
   `SHA256SUMS` and the manifests together.

The `package` job's second build, the one used for the `.deb`, sets
`LITEARM_STUDIO_DISTRIBUTION: deb`. The default `portable` covers the Windows
and Linux one-file builds. The manifest generator must not run before the
artifact it hashes exists; the publish job runs it after all legs finish.

While old clients are still in the field, the publish job copies the five
per-platform manifests into `upload/` so they are signed and published.
Removing that `cp` line leaves each release with five artifacts,
`SHA256SUMS` and `latest.json`.

## 4. Security, privacy, and safety

The update path executes downloaded code on a machine that can drive a robot
arm. It deserves stricter treatment than the average desktop updater.

- **Transport.** Require HTTPS for the manifest and every redirect and for the
  asset. Refuse a plain `http://` URL in production; the
  `--update-allow-insecure` escape hatch is for loopback tests only.
- **Integrity.** Verify the SHA-256 and the byte size from the manifest after
  the download. Verify the hash again in the helper before replacing the file,
  which closes the window between the download and the replacement.
- **No downgrade.** Refuse a manifest version lower than or equal to the
  running version. The only exception is a future explicit rollback feature.
- **Schema strictness.** Reject an unknown `schema`, a bad hash, a bad size,
  a platform mismatch, and an asset name that is not a single safe file name
  (no `/`, `..`, or leading punctuation). The name is joined into the download
  directory and the helper config, so it is path input, not just a label.
- **Package identity.** On Debian, `dpkg-deb -f` must report
  `Package: litearm-studio` and the manifest's version before `pkexec` runs.
  The hash proves the bytes; the control fields prove which package they are.
- **Manifest signing.** TLS plus the manifest hash protects against network
  tampering, not against a compromised GitHub release. The release can now sign
  each manifest with RSA/SHA-256 (`packaging/sign_update_manifest.py`), and a
  build that embeds `LITEARM_STUDIO_UPDATE_PUBKEY` refuses an unsigned or
  altered manifest. The daemon verifies with `pow()` and a fixed
  PKCS#1 v1.5/SHA-256 comparison — no compiled `cryptography` dependency in the
  shipped app. The signing key is a release secret; the public-key JSON is a
  repository variable. A build without the public key keeps the previous
  behavior (HTTPS + SHA-256 only), so rollout is backward compatible.
- **Authenticode.** Signing the Windows executable is a separate procurement
  decision; it also improves the SmartScreen experience. There is no
  certificate in this repository, so the release workflow does not sign the
  Windows binary yet.
- **Privacy.** The check is an anonymous `GET` for a small JSON file. Send a
  `User-Agent` such as `litearm-studio/0.26.1 (windows-amd64)` and no device
  UID, license, contact fields, hostname, or log data. The source IP is visible
  to GitHub or the mirror, as with any download. Document this next to the
  activation privacy text, and update `activation.py`'s claim that it is the
  only outbound module.
- **Logging.** Record the check result, the available version, the download
  attempt, the install attempt, and the result as structured events. Never log
  a full URL with a token, a user path that is not needed, or anything
  personal. The existing `obs` schema is the place for the new event names.
- **Server-side compromise.** The updater trusts the manifest host. A mirror
  must be under the vendor's control; do not accept an arbitrary URL from the
  UI. The base URL is a build-time or administrator setting, not a user
  preference.

## 5. Implementation phases

| Phase | Deliverables | Status |
| :--- | :--- | :--- |
| P1: manifest, check, prompt | `packaging/update_manifest.py`, release-workflow steps, `updates.py` check and state API, UI banner, settings section, tests | Implemented |
| P2: portable self-update | Download and verification, helper mode, Windows and Linux replacement, restart, safety gates, progress and cancel | Implemented |
| P3: Debian self-update | `pkexec apt-get`, package identity check, fallback message | Implemented; the release workflow still smoke-tests Ubuntu 24.04 and 26.04 |
| P4: hardening | Manifest signing, automatic portable rollback, forced-update enforcement implemented; Authenticode, a self-hosted service/China mirror still external | Partially implemented |

The repository's test standard is high: daemon unit tests, packaging tests,
Vitest component tests, and a release workflow that runs on every pull
request. Add 30–50% to the estimates above for tests and review.

## 6. Risks and edge cases

- **The first OTA release needs a manual install.** No version before it has an
  updater. Plan the announcement and the support instructions.
- **GitHub availability.** The default GitHub route may be slow or blocked in
  some customer networks. The base URL override is the escape hatch; a
  self-hosted manifest and a China CDN are the longer-term answer. The manifest
  can point at a mirror while the manifest itself stays on the vendor's domain.
- **`releases/latest` and a partially published release.** `latest` returns the
  newest release. The release itself is created before the package legs finish;
  the `publish` job attaches the artifacts and manifests only after all three
  legs succeed, so a failed leg leaves the release without assets rather than
  with a manifest for only some platforms. A self-hosted manifest that is
  updated only after all assets are uploaded removes the remaining window.
- **Windows SmartScreen and antivirus.** The executable is unsigned. A
  downloaded file written by Python may not carry the Mark of the Web, but
  antivirus can still quarantine it. Re-check that the file exists and matches
  the hash before replacing, and retry the replacement for a short period.
- **PyInstaller environment inheritance.** PyInstaller 6.10 and later treat a
  spawned `sys.executable` as a worker unless
  `PYINSTALLER_RESET_ENVIRONMENT=1` is set. Without the reset, the new process
  can fail with `Failed to load Python DLL`.
- **Single-instance restart.** The helper must wait for the old process to
  exit. If it launches the new version too early, the old process still holds
  the serial port and the HTTP port, and the new version starts a second
  daemon.
- **Read-only install locations.** A portable executable under `Program Files`
  or `/opt` cannot be replaced by the user. Report `not-writable` and give the
  operator the release URL instead of failing silently.
- **`.deb` privileges.** `pkexec` needs a polkit agent. A headless machine or a
  plain SSH session cannot show the dialog. Return the command and the file
  path.
- **Restart during a session.** A motion in flight or a firmware upgrade is a
  hard no. An enabled arm stays enabled across the restart; a gripper is
  disabled by the exit path and drops its object. The UI must say both things.
- **A bad release.** The portable helper restores `<target>.old` and restarts
  the old build when the new process exits before reporting health. Problems
  that appear after startup are not detected automatically, but the operator
  can still rename `<target>.old` back manually. The `.deb` path has no
  automatic rollback.
- **A newer glibc floor on Linux.** A new release can require a newer glibc
  than the running machine. The download succeeds and the new binary fails
  before Python starts. Keep the `glibc 2.35` floor in the release notes and
  the manifest's future requirements metadata.
- **Manifest schema drift.** A manifest generated by a newer release workflow
  must remain readable by older installed clients. Add optional fields only.
- **Signing-key rotation.** A build embeds one public key id. To rotate, first
  ship a build whose embedded key is the new one while the old key still signs,
  then switch the release secret; otherwise installed clients reject the first
  manifest signed with the new key. This version does not embed a key set.
- **Network failure.** The check is silent and the download can be retried by
  the operator. Do not show a startup error dialog for an offline machine.

## 7. Decisions required

These defaults are the recommendation; confirm or change them before
implementation:

1. **Manifest hosting.** Use GitHub Releases for the first version, with
   `LITEARM_STUDIO_UPDATE_BASE_URL` available to a mirror or an enterprise
   deployment. Do not build a separate update service yet.
2. **Debian update method.** Accept the `pkexec` authentication dialog and
   fall back to a printed command when no polkit agent is available. Do not
   install a privileged update daemon.
3. **Update mode.** Default to **download and restart now**, with **Later**.
   Do not install silently. Refuse while a motion or a firmware upgrade is in
   flight; warn about an enabled arm and a holding gripper.
4. **Forced updates.** Shipped: `minimumVersion` drives `required`, the UI
   warning, and the daemon command gate. The release workflow takes the policy
   from the `LITEARM_STUDIO_MINIMUM_VERSION` repository variable.

## 8. Sources

- PyInstaller changelog, including `PYINSTALLER_RESET_ENVIRONMENT` in 6.10:
  <https://pyinstaller.org/en/stable/CHANGES.html>
- A 2026 post-mortem of a PyInstaller one-file self-updater on Windows:
  <https://www.cnblogs.com/ztn195/p/23843828>
- PyUpdater on PyPI, last release 4.0 on 2021-04-19:
  <https://pypi.org/project/PyUpdater/>
- PyUpdater on GitHub, archived on 2022-09-26:
  <https://github.com/Digital-Sapphire/PyUpdater>
- tufup on GitHub:
  <https://github.com/dennisvang/tufup>
- GitHub changelog on unauthenticated rate limits:
  <https://github.blog/changelog/2025-05-08-updated-rate-limits-for-unauthenticated-requests/>
- A report on the API rate limit and the `releases/latest` fallback:
  <https://dev.to/ashwar_sadh_f7abe6f82c8e9/the-github-api-rate-limit-broke-my-self-updater-for-20-minutes-falling-back-to-the-releaseslatest-42db>
- The `latest.json` manifest pattern as documented by an updater library:
  <https://docs.rs/nsh-updater/0.6.1/nsh_updater/>
