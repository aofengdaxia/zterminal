#!/bin/sh
# Preflight for the portable desktop. Do not install packages or start a daemon.
set -eu
case "${1-}" in
  ""|--check) ;;
  *) echo "用法：zterminal-start [--check]" >&2; exit 2 ;;
esac
fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

[ "$(uname -m)" = x86_64 ] || fail '请使用 Linux x86_64 系统。'
base=$(dirname "$(readlink -f "$0")")
desktop=$base/zterminal-desktop
[ -x "$desktop" ] || fail '未找到可执行的 zterminal-desktop。请先完整解压并保留执行权限。'
[ -x /bin/bash ] || fail '本地终端需要 /bin/bash，请安装 Bash。'
loader=/lib64/ld-linux-x86-64.so.2
[ -x "$loader" ] || fail '需要 glibc 2.34 或更新版本的 Linux x86_64 系统。'
version=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
if [ -n "$version" ]; then
  value=${version#glibc }
  [ "$(printf '%s\n' "$value" 2.34 | sort -V | head -1)" = 2.34 ] ||
    fail "当前为 $version，需要 glibc 2.34 或更新版本。"
fi
if ! missing=$(LC_ALL=C "$loader" --list "$desktop" 2>&1); then
  printf '%s\n' "$missing" >&2
  fail '请检查 GTK 3、WebKitGTK 4.1、libsoup 3、D-Bus、libgcc 和 zlib。Debian 或 Ubuntu 可使用随附的 .deb 包安装依赖。'
fi
if [ "${1-}" = --check ]; then
  printf '桌面动态库检查通过 · %s · Bash\n' "${version:-glibc}"
  exit 0
fi
exec "$desktop"
