#!/usr/bin/env bash
# Package prebuilt x86_64 GNU/Linux binaries. No maintainer scripts or automatic services.
set -euo pipefail
umask 022
cd "$(dirname "$0")/../../.."

extras=false
if [[ ${1:-} == --extras ]]; then
  extras=true
  shift
fi
if [[ $# -lt 2 || $# -gt 3 || ( $extras == true && $# != 3 ) ]]; then
  echo "Usage: $0 [--extras] output-directory desktop-notices.txt [headless-notices.txt]" >&2
  exit 2
fi
out=$(realpath -m "$1")
mkdir -p "$out"
version=$(sed -n 's/^version = "\(.*\)"/\1/p' apps/desktop/src-tauri/Cargo.toml)
build=$(sed -n 's/^export const appBuild = ".*Build \([0-9]*\)";/\1/p' apps/desktop/src/build.ts)
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$build" =~ ^[0-9]+$ ]]
[[ -s "$2" ]]
if $extras; then [[ -s "$3" ]]; fi
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
name="zterminal-$version-build$build-linux-x86_64"
desktop=apps/desktop/src-tauri
bin="${ZT_HEADLESS_BIN:-target/release}"
gui="${ZT_DESKTOP_BIN:-$desktop/target/release}"
d="$root/bundle"
mkdir -p "$d/bin" "$d/docs"
install -m 755 "$bin"/{zterminal,zterminal-bridge,zterminal-mcp,zterminald} "$d/bin/"
install -m 644 LICENSE "$d/"
install -m 644 docs/{headless-quickstart,headless-tasks,paired-executor,build22,build25}.md "docs/build$build.md" "$d/docs/"
# The old Build 22 source link is only meaningful in a source checkout.
sed -i 's|\[界面测试\](../apps/desktop/lab/discovery.test.mjs)|界面测试（仓库 `apps/desktop/lab/discovery.test.mjs`）|' "$d/docs/build22.md"

archive() {
  local filename=$1 max=$2
  (
    cd "$d"
    for file in bin/*; do
      [[ "$file" == bin/zterminal-start ]] && continue
      readelf -h "$file" | grep -q 'Advanced Micro Devices X86-64'
      use=$(objdump -T "$file" | grep -Eo 'GLIBC_[0-9.]+' | sort -Vu | tail -1)
      [[ $(printf "%s\n" "$use" "$max" | sort -V | tail -1) == "$max" ]] || {
        echo "$file requires $use. Inspect dependencies before packaging." >&2
        exit 1
      }
    done
    if ! $extras; then exit 0; fi
    sha256sum bin/* > BIN-SHA256SUMS
    tar --owner=0 --group=0 --sort=name -czf "$out/$filename.tar.gz" \
      bin docs LICENSE README.md THIRD_PARTY_NOTICES.txt BIN-SHA256SUMS
  )
}

if $extras; then
  install -m 644 "$3" "$d/THIRD_PARTY_NOTICES.txt"
  printf '# zterminal %s · Build %s · Linux x86_64\n' "$version" "$build" >"$d/README.md"
  cat >>"$d/README.md" <<'EOF'

需要 glibc 2.34 或更新版本和 libgcc。无需图形环境。请先运行
`sha256sum -c BIN-SHA256SUMS` 验证解压内容。将 bin 中的四个程序
安装到由管理员控制的可信目录，不要给助手写入程序目录的权限。

[无头快速上手](docs/headless-quickstart.md)介绍独立账号、主机录入、固定操作、
手册审批和第一次 MCP 调用。另见[文件和审计](docs/headless-tasks.md)
与[跨机配对](docs/paired-executor.md)。安装不会自动启动服务或修改系统账号。
EOF
  archive "$name-headless" GLIBC_2.34
fi

install -m 755 "$gui/zterminal-desktop" "$d/bin/"
install -m 644 "$2" "$d/THIRD_PARTY_NOTICES.txt"
install -m 755 apps/desktop/scripts/linux-start.sh "$d/bin/zterminal-start"
install -m 644 docs/{build35,build34,build32,database}.md "$d/docs/"
cat >"$d/README.md" <<'EOF'
# zterminal 桌面版

运行 `bin/zterminal-start`。如只检查依赖，运行 `bin/zterminal-start --check`。
桌面需要 glibc 2.34、GTK 3、WebKitGTK 4.1 和 Bash。
使用桌面版时将 bin 内文件放在同一可信目录。个人主机不需要后台服务。
在「设置 → MCP 接入」选择 IDE，点击「一键登记」。现有和新增的个人主机确认指纹后即可使用。
详见[本版说明](docs/build@BUILD@.md)、[使用指南](docs/build34.md)和[数据库操作](docs/database.md)。
EOF
sed -i "s/@BUILD@/$build/g" "$d/README.md"
archive "$name" GLIBC_2.34

deb="$root/deb"
share="$deb/usr/share"
doc="$share/doc/zterminal"
mkdir -p "$deb/DEBIAN" "$deb/usr/bin" "$share/applications" "$doc"
install -m 755 "$d"/bin/* "$deb/usr/bin/"
install -Dm644 "$desktop/icons/icon.png" "$share/icons/hicolor/512x512/apps/zterminal.png"
install -m 644 "$d/THIRD_PARTY_NOTICES.txt" "$doc/"
cat >"$doc/README.md" <<'EOF'
# zterminal

在应用菜单启动 zterminal 或运行 `/usr/bin/zterminal-desktop`。命令行客户端是
`/usr/bin/zterminal`。使用[个人主机](docs/build34.md)不需要启动服务。

通过[个人主机接入](docs/build@BUILD@.md)即可在 Codex、Claude Code 中使用保存的 SSH 主机。
如需独立账号或执行机，另见[无头快速上手](docs/headless-quickstart.md)。
本包使用 `/usr/bin/zterminal-bridge`。跨机配对时，请管理员核对并按实际位置
修改受限公钥行中的程序路径，保留全部限制。
EOF
sed -i "s/@BUILD@/$build/g" "$doc/README.md"
install -m 644 LICENSE "$doc/copyright"
cp -r "$d/docs" "$doc/"
cat >"$share/applications/zterminal.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=zterminal
Comment=Terminal, SSH, SFTP and database workspace
Comment[zh_CN]=本地终端、SSH、文件传送与数据库
TryExec=/usr/bin/zterminal-desktop
Exec=/usr/bin/zterminal-desktop
Icon=zterminal
Terminal=false
Categories=System;TerminalEmulator;
StartupWMClass=Zterminal
EOF
desktop-file-validate "$share/applications/zterminal.desktop"
cat >"$deb/DEBIAN/control" <<EOF
Package: zterminal
Version: $version-$build
Architecture: amd64
Maintainer: zterminal <local-build@zterminal.invalid>
Section: utils
Priority: optional
Installed-Size: $(du -sk "$deb/usr" | cut -f1)
Depends: bash, libc6 (>= 2.34), libgcc-s1, libgtk-3-0t64 | libgtk-3-0, libwebkit2gtk-4.1-0, libjavascriptcoregtk-4.1-0, libsoup-3.0-0, libdbus-1-3, zlib1g
Recommends: ca-certificates
Description: Terminal, SSH, SFTP and database workspace
 Desktop terminal with integrated MCP for approved SSH hosts.
 No service starts automatically.
EOF
dpkg-deb --root-owner-group -Zxz -z4 --build "$deb" "$out/${name}.deb"
