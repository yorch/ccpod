#!/bin/sh
set -e

REPO="yorch/ccpod"
BINARY="ccpod"

# ── Platform detection ────────────────────────────────────────────────────────

OS=$(uname -s | tr '[:upper:]' '[:lower:]')
ARCH=$(uname -m)

case "$OS" in
  darwin|linux) ;;
  *)
    echo "error: unsupported OS: $OS" >&2
    exit 1
    ;;
esac

case "$ARCH" in
  x86_64)        ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *)
    echo "error: unsupported architecture: $ARCH" >&2
    exit 1
    ;;
esac

ASSET="${BINARY}-${OS}-${ARCH}"

# ── Version resolution ────────────────────────────────────────────────────────

if [ -n "${CCPOD_VERSION:-}" ]; then
  TAG="$CCPOD_VERSION"
else
  LATEST_URL="https://api.github.com/repos/${REPO}/releases/latest"
  if command -v curl >/dev/null 2>&1; then
    RELEASE_JSON=$(curl -fsSL "$LATEST_URL") || RELEASE_JSON=""
  elif command -v wget >/dev/null 2>&1; then
    RELEASE_JSON=$(wget -qO- "$LATEST_URL") || RELEASE_JSON=""
  else
    echo "error: curl or wget required" >&2
    exit 1
  fi
  TAG=$(printf '%s\n' "$RELEASE_JSON" \
    | grep '"tag_name"' \
    | sed 's/.*"tag_name": *"\([^"]*\)".*/\1/')
  if [ -z "$TAG" ]; then
    echo "error: could not determine latest release tag" >&2
    exit 1
  fi
fi

DOWNLOAD_URL="https://github.com/${REPO}/releases/download/${TAG}/${ASSET}"

# ── Install destination ───────────────────────────────────────────────────────

if [ -n "${CCPOD_INSTALL_DIR:-}" ]; then
  INSTALL_DIR="$CCPOD_INSTALL_DIR"
elif [ -w "/usr/local/bin" ]; then
  INSTALL_DIR="/usr/local/bin"
else
  INSTALL_DIR="${HOME}/.local/bin"
fi

mkdir -p "$INSTALL_DIR"
INSTALL_PATH="${INSTALL_DIR}/${BINARY}"

# ── Download and install ──────────────────────────────────────────────────────

echo "Downloading ccpod ${TAG} (${OS}/${ARCH})..."

# Private staging dir (0700 via mktemp -d) beside the destination so the final
# mv is same-filesystem; removed on any exit, including failures and signals.
STAGE=$(mktemp -d "${INSTALL_DIR}/.ccpod-install.XXXXXX") || {
  echo "error: cannot create a staging directory in ${INSTALL_DIR}" >&2
  exit 1
}
trap 'rm -rf "$STAGE"' EXIT
trap 'exit 1' HUP INT TERM
TMP_PATH="${STAGE}/${BINARY}"

if command -v curl >/dev/null 2>&1; then
  curl -fsSL "$DOWNLOAD_URL" -o "$TMP_PATH"
elif command -v wget >/dev/null 2>&1; then
  wget -qO "$TMP_PATH" "$DOWNLOAD_URL"
else
  echo "error: curl or wget required" >&2
  exit 1
fi

# ── Checksum verification ─────────────────────────────────────────────────────
# Verify the download against SHASUMS256.txt from the same release (matches the
# in-app updater). Returns: 0 verified, 1 release predates the checksum asset
# (definite HTTP 404), 2 mismatch, 3 could not verify (network/HTTP error, no
# sha256 tool, or asset missing from the file). Only 1 may proceed; set
# CCPOD_INSTALL_SKIP_VERIFY=1 to override 3 explicitly.
verify_checksum() {
  sums_url="https://github.com/${REPO}/releases/download/${TAG}/SHASUMS256.txt"
  sums_file="${TMP_PATH}.sums"

  if command -v curl >/dev/null 2>&1; then
    code=$(curl -sSL -o "$sums_file" -w '%{http_code}' "$sums_url" 2>/dev/null) || code=000
  else
    out=$(wget -S -qO "$sums_file" "$sums_url" 2>&1) || true
    code=$(printf '%s\n' "$out" | awk '/HTTP\//{c=$2} END{print c}')
  fi
  if [ "$code" = "404" ]; then
    rm -f "$sums_file"
    return 1
  fi
  if [ "$code" != "200" ]; then
    rm -f "$sums_file"
    echo "error: could not download SHASUMS256.txt (HTTP ${code:-unknown})" >&2
    return 3
  fi

  # sha256sum prints "<hash>  <name>" (text) or "<hash> *<name>" (binary).
  expected=$(grep -E "[ *]${ASSET}\$" "$sums_file" | awk '{print $1}' | head -n1)
  rm -f "$sums_file"
  if [ -z "$expected" ]; then
    echo "error: ${ASSET} not listed in SHASUMS256.txt" >&2
    return 3
  fi

  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$TMP_PATH" | awk '{print $1}')
  elif command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 "$TMP_PATH" | awk '{print $1}')
  else
    echo "error: no sha256sum/shasum found to verify the download" >&2
    return 3
  fi

  if [ "$expected" != "$actual" ]; then
    echo "  expected: $expected" >&2
    echo "  actual:   $actual" >&2
    return 2
  fi
  echo "✓ checksum verified"
  return 0
}

# Capture the status without `set -e` aborting on the non-zero returns — all
# are handled explicitly below.
set +e
verify_checksum
VERIFY_RC=$?
set -e
if [ "$VERIFY_RC" = "2" ]; then
  rm -f "$TMP_PATH"
  echo "error: checksum mismatch for ${ASSET}; refusing to install" >&2
  exit 1
elif [ "$VERIFY_RC" = "3" ]; then
  if [ "${CCPOD_INSTALL_SKIP_VERIFY:-}" = "1" ]; then
    echo "warning: could not verify checksum; proceeding because CCPOD_INSTALL_SKIP_VERIFY=1" >&2
  else
    rm -f "$TMP_PATH"
    echo "error: could not verify ${ASSET}; refusing to install (set CCPOD_INSTALL_SKIP_VERIFY=1 to override)" >&2
    exit 1
  fi
elif [ "$VERIFY_RC" = "1" ]; then
  echo "warning: ${TAG} predates checksum files (no SHASUMS256.txt); proceeding unverified" >&2
fi

chmod +x "$TMP_PATH"

if ! mv "$TMP_PATH" "$INSTALL_PATH" 2>/dev/null; then
  rm -f "$TMP_PATH"
  echo "error: cannot write to ${INSTALL_DIR}" >&2
  echo "       try: CCPOD_INSTALL_DIR=~/.local/bin sh install.sh" >&2
  echo "       or:  sudo sh install.sh" >&2
  exit 1
fi

# ── PATH hint ─────────────────────────────────────────────────────────────────

echo "✓ ccpod ${TAG} installed to ${INSTALL_PATH}"

case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    printf "\n  Add to your PATH:\n    export PATH=\"%s:\$PATH\"\n" "$INSTALL_DIR"
    ;;
esac

printf "\n  Get started: ccpod init\n"
