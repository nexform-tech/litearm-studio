#!/usr/bin/env bash
# Build the Debian package — the one command, on any machine with Docker.
#
# Who reads this: anyone who wants a `.deb` to install or test, without setting up an Ubuntu
# 22.04 toolchain by hand.
#
#     scripts/build-deb.sh                       # version: <latest tag>~local.<short sha>
#     scripts/build-deb.sh --version 0.17.5      # a specific version
#     scripts/build-deb.sh --no-ui               # reuse the existing dist/ build
#     scripts/build-deb.sh --rebuild-image       # after editing packaging/deb.Dockerfile
#
# Output: packaging/dist/litearm-studio_<version>_<arch>.deb
#         (arch is the build machine's: amd64 on x86-64, arm64 on arm64)
#
# ⚠ Why a container instead of the host toolchain: see packaging/deb.Dockerfile. Short
# version — the frozen runtime links against the build machine's glibc, so a package built
# on a newer distro will not start on the Ubuntu releases we ship to.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${LITEARM_DEB_BUILDER_IMAGE:-litearm-studio-deb-builder:22.04}"
DOCKERFILE="$ROOT/packaging/deb.Dockerfile"
VERSION="${LITEARM_STUDIO_VERSION:-}"
BUILD_UI=1
REBUILD_IMAGE=0

while [ $# -gt 0 ]; do
    case "$1" in
        --version) VERSION="${2:?--version needs a value}"; shift 2 ;;
        --no-ui) BUILD_UI=0; shift ;;
        --image) IMAGE="${2:?--image needs a value}"; shift 2 ;;
        --rebuild-image) REBUILD_IMAGE=1; shift ;;
        -h|--help) sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "[deb] unknown argument: $1" >&2; exit 2 ;;
    esac
done

if ! command -v docker >/dev/null 2>&1; then
    echo "[deb] docker is required to build a package: it pins the Ubuntu 22.04 toolchain" >&2
    echo "      the frozen runtime must be linked against (see packaging/deb.Dockerfile)." >&2
    exit 2
fi
# The two SDKs are git submodules of this repository (sdk/), pinned by tag — the same
# source every other build path uses (`make sdk`, CI, the Windows build). Materialize
# them here so a fresh clone can go straight to `make deb`.
git -C "$ROOT" submodule update --init --recursive sdk/litearm-python sdk/litegrip-python

if [ -z "$VERSION" ]; then
    # ⚠ `~local.<sha>` and not `+local.<sha>`: Debian sorts `1.2.3~x` BELOW `1.2.3`, so the
    # next real release still upgrades over this test build. `+` would sort above it and turn
    # installing the released package into a downgrade.
    tag="$(git -C "$ROOT" describe --tags --abbrev=0 2>/dev/null || echo v0.0.0)"
    sha="$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)"
    VERSION="${tag#v}~local.${sha}"
fi

if [ "$REBUILD_IMAGE" = 1 ] || ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    echo "[deb] building the build image $IMAGE (once; ~4 min)"
    docker build -f "$DOCKERFILE" -t "$IMAGE" "$ROOT"
fi

if [ "$BUILD_UI" = 1 ]; then
    echo "[deb] building the UI (pnpm build)"
    # ⚠ 锁住机器人模型: 本地构建会自动跟随上游最新 tag, 发布产物不能 —— 同一个 commit
    #   的两次构建必须装进同一份模型 (description.lock.json 钉的就是这个)。
    (cd "$ROOT" && LITEARM_DESCRIPTION_MODE=locked pnpm build >/dev/null)
fi
if [ ! -f "$ROOT/dist/index.html" ]; then
    echo "[deb] no UI build at dist/index.html — run without --no-ui" >&2
    exit 2
fi

mkdir -p "$ROOT/packaging/dist"
echo "[deb] version $VERSION"
started=$(date +%s)
# Keep the build output: the artifact's **name** is decided by `deb.py` inside the
# container (it strips a leading `v` from the version), so it is read back from there
# rather than reconstructed here. Naming it in two places is what produced "the script
# hashes a file the packager never wrote".
build_log="$(mktemp)"
trap 'rm -f "$build_log"' EXIT
# ⚠ `SOURCE_DATE_EPOCH` decides the date in the changelog `deb.py` writes, and `deb.py`
# runs **inside** the container — `docker run` does not pass the host environment, so
# without an `-e` here the variable never reaches the process that reads it and the
# changelog stamps the build clock on every run. Default it to the commit's own timestamp
# so "same tree, same changelog" holds for a plain `make deb`, and stays overridable.
epoch="${SOURCE_DATE_EPOCH:-$(git -C "$ROOT" log -1 --format=%ct 2>/dev/null || date +%s)}"
# ⚠ `LITEARM_ACTIVATION_URL` is forwarded with `:-` so "set but empty" travels too: the
# container cannot see the host's environment otherwise, and `build.py` treats an empty
# value exactly like an unset one. Without this line a staging build succeeds and ships a
# package that still points at the production activation service.
# The update inputs follow the same rule: a staging/mirror build must embed its own
# manifest base and (optionally) the release public key, not the production defaults.
docker run --rm \
    -v "$ROOT":/src:ro \
    -v "$ROOT/packaging/deb_build.sh":/deb_build.sh:ro \
    -v "$ROOT/packaging/dist":/out \
    -e "VERSION=$VERSION" \
    -e "ARCH=${ARCH:-}" \
    -e "SOURCE_DATE_EPOCH=$epoch" \
    -e "LITEARM_ACTIVATION_URL=${LITEARM_ACTIVATION_URL:-}" \
    -e "LITEARM_STUDIO_UPDATE_BASE_URL=${LITEARM_STUDIO_UPDATE_BASE_URL:-}" \
    -e "LITEARM_STUDIO_UPDATE_PUBKEY=${LITEARM_STUDIO_UPDATE_PUBKEY:-}" \
    "$IMAGE" bash /deb_build.sh | tee "$build_log"

artifact_name="$(sed -n 's|^\[deb\] artifact: /out/\(.*\) ([0-9.]* MB)$|\1|p' "$build_log" | tail -1)"
if [ -z "$artifact_name" ]; then
    echo "[deb] the build did not report an artifact path — see the output above" >&2
    exit 2
fi
artifact="$ROOT/packaging/dist/$artifact_name"
echo "[deb] $(($(date +%s) - started))s -> $artifact"
sha256sum "$artifact"
