#!/usr/bin/env bash
# Build the executable and the .deb from it — the part that runs INSIDE the Ubuntu 22.04
# build image. The package is assembled from the **directory** shape (see the
# `LITEARM_STUDIO_BUNDLE_MODE` step below): dpkg installs a tree anyway.
#
# Who reads this: anyone changing how a package is produced. The host-side entry point is
# `scripts/build-deb.sh`; it mounts the tree at /src and the output directory at /out.
#
# Environment (set by the entry point):
#   VERSION             version to stamp into the executable and the package (required)
#   ARCH                Debian architecture to stamp (default: `dpkg --print-architecture`
#                       inside the container, which is the host's native architecture)
#   SOURCE_DIR          checkout to package (default /src)
#   OUT_DIR             where the .deb lands (default /out)
#   SOURCE_DATE_EPOCH   date for the changelog `deb.py` writes; the entry point forwards
#                       it (defaulting to the checkout's commit time), because a container
#                       cannot see the host environment on its own
#   (both SDKs come from the tree's `sdk/` submodules — see .gitmodules)
#
# This mirrors the `package` job of .github/workflows/release.yml step for step. When that
# job changes, change this too — a release built differently from what we test locally is
# worth less than no local build at all.
set -euo pipefail

VERSION="${VERSION:?VERSION is required}"
SOURCE_DIR="${SOURCE_DIR:-/src}"
OUT_DIR="${OUT_DIR:-/out}"
PY=/venv/bin/python
WORK=/build/studio

if [ ! -x "$PY" ]; then
    echo "[deb] no build venv at $PY — build the image first:" >&2
    echo "      docker build -f packaging/deb.Dockerfile -t litearm-studio-deb-builder:22.04 ." >&2
    exit 2
fi

echo "[deb 1/5] copying the tree (without node_modules/.venv) and installing the pinned SDKs"
rm -rf "$WORK"
mkdir -p "$WORK"
tar -C "$SOURCE_DIR" \
    --exclude=./node_modules --exclude=./.venv --exclude=./.git \
    --exclude=./packaging/build --exclude=./.win-build \
    -cf - . | tar -C "$WORK" -xf -
cd "$WORK"

# 两个 SDK 是本仓的 git submodule, 源码随上面那次复制一起进来 —— 既不需要宿主上另有
# 一份 checkout, 也不需要额外挂载, 装的就是这次提交钉住的那个 tag。
for sdk in litearm-python litegrip-python litearm-tool-trajectory litearm-auto-zero litearm-hand-eye-calibration; do
    if [ ! -d "sdk/$sdk" ]; then
        echo "[deb] sdk/$sdk 不存在 —— 先在仓库根目录跑 'make sdk'（或 git submodule update --init）" >&2
        exit 2
    fi
done
"$PY" -m pip install -q ./sdk/litearm-python ./sdk/litegrip-python ./sdk/litearm-tool-trajectory ./sdk/litearm-auto-zero ./sdk/litearm-hand-eye-calibration

# ⚠ **必须把守护进程本身也装上**, 与发布任务同一条命令 (release.yml 的 package job)。
#   不是"顺手装个包": 生成出来的 spec 里那句 `collect_data_files('litearm_studio_daemon')`
#   要靠包**可导入**才收得到它的包内数据 —— 少了这一步, PyInstaller 只打一条 warning,
#   冻结产物里就没有 `gripper/factory_calibration.json`, 而 `.deb` 恰好因为启动器导出了
#   `LITEGRIP_FACTORY_CALIB` 而看不出来 (丢的是便携形态的产物)。deps 已由构建镜像钉住,
#   这里通常一个包都不用再下载; `[test]`/`[ui]` 与发布任务保持一致, 免得两边多装少装。
"$PY" -m pip install -q -e "./daemon[test,ui,camera]" pyinstaller

echo "[deb 2/5] checking the window backend is GTK, not a silent fallback"
"$PY" -c "import gi; gi.require_version('WebKit2', '4.1'); \
    from gi.repository import WebKit2; print('[deb] PyGObject + WebKit2 4.1 visible')"

# ⚠ Pinned explicitly, exactly as the release job does: a build machine that lost its
# WebKitGTK must fail here rather than quietly ship the 4x larger self-contained Qt build.
export LITEARM_STUDIO_WINDOW_BACKEND=gtk
export LITEARM_STUDIO_VERSION="$VERSION"

# ⚠ The directory shape, exactly as the release job does: dpkg installs a tree anyway, so
# nothing is unpacked at launch and every start is ~300 ms quicker (packaging/build.py's
# `bundle_mode()` has the measurements). The single-file artifact is a separate download
# for people who are not installing a package — it is not what this package is built from.
export LITEARM_STUDIO_BUNDLE_MODE=onedir

# ⚠ The install kind is a **frozen artifact input**: the updater must know it lives in a
# dpkg-owned tree. Without this, a locally built `.deb` embeds `portable`, offers the
# one-file exe manifest, and ends every update in `not-writable` (or, as root, tries to
# replace dpkg-owned files). Release builds set it for the same reason.
export LITEARM_STUDIO_DISTRIBUTION=deb

echo "[deb 3/5] packaging the executable as a directory (version $VERSION)"
"$PY" packaging/build.py

echo "[deb 4/5] building the Debian package"
"$PY" packaging/deb.py \
    --binary packaging/dist/litearm-studio-daemon \
    --version "$VERSION" \
    --arch "${ARCH:-$(dpkg --print-architecture)}" \
    --outdir "$OUT_DIR" \
    --work /tmp/deb-work

echo "[deb 5/5] done"
# The container may run as root while the checkout belongs to the caller's uid.
chown -R "$(stat -c %u "$SOURCE_DIR")":"$(stat -c %g "$SOURCE_DIR")" "$OUT_DIR" 2>/dev/null || true
ls -l "$OUT_DIR"
