"""Package a universal or single-architecture Mac desktop app and its matching MCP helper."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[3]
DESKTOP = ROOT / "apps/desktop"
NATIVE = DESKTOP / "src-tauri"
RUST_ARCHES = {"arm64": "aarch64", "x86_64": "x86_64"}
CLIENTS = ("zterminal", "zterminal-bridge", "zterminal-mcp")


def verify_arch(path, arch):
    expected = set(RUST_ARCHES) if arch == "universal" else {arch}
    lipo = os.environ.get("LIPO", "lipo")
    actual = subprocess.check_output([lipo, "-archs", path], text=True).split()
    # -verify_arch only checks inclusion. A universal file in the arm64
    # download would silently restore the option to launch under Rosetta.
    if sorted(actual) != sorted(expected):
        raise ValueError(f"{path.name}: expected {arch}, found {actual}")


def assemble_binary(target, name, path, arch):
    def binary(cpu):
        return target / f"{RUST_ARCHES[cpu]}-apple-darwin/release" / name

    if arch == "universal":
        lipo = os.environ.get("LIPO", "lipo")
        subprocess.run([lipo, "-create", *map(binary, RUST_ARCHES), "-output", path], check=True)
    else:
        copy(binary(arch), path)
    path.chmod(0o755)
    verify_arch(path, arch)


def sign(path, identity):
    if sys.platform == "darwin":
        flags = ["--options", "runtime", "--timestamp"] if identity else []
        subprocess.run(["codesign", "--force", "--sign", identity or "-", *flags, path], check=True)
        subprocess.run(["codesign", "--verify", "--strict", "--verbose", path], check=True)
    elif not identity:
        flags = [] if path.is_dir() else ["--binary-identifier", path.name]
        subprocess.run(["rcodesign", "sign", "-C", os.devnull, "--timestamp-url", "none", *flags, path],
                       check=True)
    else:
        raise ValueError("Developer ID signing requires macOS")


def copy(source, dest):
    if not source.stat().st_size:
        raise ValueError(f"Empty resource {source.name}")
    shutil.copyfile(source, dest)
    dest.chmod(0o644)


def package_client(args, folder, label, build, arch):
    client = folder / "client"
    bin_dir = client / "bin"
    bin_dir.mkdir(parents=True)
    for name in CLIENTS:
        assemble_binary(args.client_target, name, bin_dir / name, arch)
        sign(bin_dir / name, args.identity)
        verify_arch(bin_dir / name, arch)
    checks = "".join(f"{hashlib.sha256(f.read_bytes()).hexdigest()}  bin/{f.name}\n"
                     for f in sorted(bin_dir.iterdir()))
    (client / "BIN-SHA256SUMS").write_text(checks, encoding="ascii")
    (client / "docs").mkdir()
    for name in ["headless-quickstart", "headless-tasks", "paired-executor", "build22", "build25", "build37", f"build{build}"]:
        body = (ROOT / f"docs/{name}.md").read_text(encoding="utf-8")
        body = body.replace("[界面测试](../apps/desktop/lab/discovery.test.mjs)",
                            "界面测试（仓库 `apps/desktop/lab/discovery.test.mjs`）")
        (client / f"docs/{name}.md").write_text(body, encoding="utf-8")
    (client / "README.md").write_text(
        f"# {label} · macOS 13.3+\n\n"
        "解压后运行 `shasum -a 256 -c BIN-SHA256SUMS`。请将 bin 中的三个程序安装在助手不可写的目录。"
        "此包用于向已配对的 Linux 或 Windows 执行机提交任务。参阅[无头快速上手](docs/headless-quickstart.md)。\n",
        encoding="utf-8")
    copy(ROOT / "LICENSE", client / "LICENSE")
    copy(args.client_notices, client / "THIRD_PARTY_NOTICES.txt")
    archive = folder / f"{label}-cli.tar.gz"
    with tarfile.open(archive, "w:gz") as out:
        for file in sorted(client.iterdir()):
            out.add(file, arcname=file.name)
    with tarfile.open(archive) as check:
        for file in sorted(client.rglob("*")):
            if file.is_file() and check.extractfile(file.relative_to(client).as_posix()).read() != file.read_bytes():
                raise ValueError(f"Client verification failed for {file.name}")
    return archive


def package_desktop(args, folder, label, cfg, build, arch):
    app = folder / "zterminal.app"
    contents = app / "Contents"
    resources = contents / "Resources"
    executables = contents / "MacOS"
    resources.mkdir(parents=True)
    executables.mkdir()
    copy(args.icon, resources / "icon.icns")
    copy(ROOT / "LICENSE", resources / "LICENSE")
    copy(args.notices, resources / "THIRD_PARTY_NOTICES.txt")
    info = dict(
        CFBundleName=cfg["productName"], CFBundleDisplayName=cfg["productName"],
        CFBundleExecutable="zterminal", CFBundleIdentifier=cfg["identifier"],
        CFBundleInfoDictionaryVersion="6.0", CFBundleIconFile="icon.icns",
        CFBundleDevelopmentRegion="zh_CN", CFBundleLocalizations=["zh-Hans", "en"],
        CFBundleVersion=build, CFBundleShortVersionString=cfg["version"],
        CFBundlePackageType="APPL", CFBundleSupportedPlatforms=["MacOSX"],
        LSApplicationCategoryType="public.app-category.developer-tools",
        LSMinimumSystemVersion=os.environ.get("MACOSX_DEPLOYMENT_TARGET", "13.3"),
        NSPrincipalClass="NSApplication", NSHighResolutionCapable=True,
        NSHumanReadableCopyright="Copyright © 2026 Shiyu Zhang",
    )
    (contents / "Info.plist").write_bytes(plistlib.dumps(info))
    main = executables / info["CFBundleExecutable"]
    assemble_binary(args.desktop_target, "zterminal-desktop", main, arch)
    # The app is self-contained even when no optional CLI archive is built.
    helper = executables / "zterminal-mcp"
    assemble_binary(args.client_target, "zterminal-mcp", helper, arch)
    sign(helper, args.identity)
    sign(app, args.identity)
    # A ZIP can faithfully preserve broken modes left behind by a signing
    # tool. Verify the signed bundle as well as the encoded ZIP attributes.
    verify_arch(main, arch)
    verify_arch(helper, arch)
    for path in (app, contents, executables, main, helper):
        metadata = path.lstat()
        correct_kind = stat.S_ISREG if path in (main, helper) else stat.S_ISDIR
        if not correct_kind(metadata.st_mode) or stat.S_IMODE(metadata.st_mode) != 0o755:
            raise ValueError(f"Unsafe packaged type or permissions for {path.name}")
    if main.samefile(helper) or main.stat().st_uid != helper.stat().st_uid:
        raise ValueError("Invalid desktop and MCP executable pair")
    archive = folder / f"{label}.zip"
    entries = [app, *sorted(app.rglob("*"))]
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as out:
        for file in entries:
            out.write(file, file.relative_to(folder))
    with zipfile.ZipFile(archive) as check:
        if check.testzip() or len(check.infolist()) != len(entries):
            raise ValueError("Invalid archive")
        for entry in check.infolist():
            file = folder / entry.filename
            if stat.S_IMODE(file.stat().st_mode) != stat.S_IMODE(entry.external_attr >> 16):
                raise ValueError(f"Mode mismatch for {file.name}")
            if file.is_file() and check.read(entry) != file.read_bytes():
                raise ValueError(f"Content mismatch for {file.name}")
    return archive


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--arch", choices=["universal", *RUST_ARCHES, "split"], default="universal",
                        help="Default: universal. Use split for separate arm64 and x86_64 downloads.")
    parser.add_argument("--desktop-target", type=Path, default=NATIVE / "target")
    parser.add_argument("--client-target", type=Path, default=ROOT / "target")
    parser.add_argument("--icon", type=Path, required=True, help="icon.icns generated by Tauri")
    parser.add_argument("--notices", type=Path, required=True)
    parser.add_argument("--extras", action="store_true", help="Also package the standalone CLI archive")
    parser.add_argument("--client-notices", type=Path, help="Required with --extras")
    parser.add_argument("--output", type=Path, required=True)
    signing = parser.add_mutually_exclusive_group(required=True)
    signing.add_argument("--adhoc", action="store_true", help="Local testing without a Developer ID")
    signing.add_argument("--identity", help="Installed Developer ID Application signing identity")
    args = parser.parse_args()
    if args.extras and not args.client_notices:
        parser.error("--extras requires --client-notices")
    if not args.adhoc and (sys.platform != "darwin" or not args.identity or args.identity.strip() in ("", "-")):
        parser.error("Use an installed Developer ID identity on macOS, or explicitly select --adhoc")
    cfg = json.loads((NATIVE / "tauri.conf.json").read_text(encoding="utf-8"))
    source = (DESKTOP / "src/build.ts").read_text(encoding="utf-8")
    build = re.search(rf'zterminal {re.escape(cfg["version"])} · Build ([0-9]+)"', source)
    if not build or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", cfg["version"]):
        parser.error("Check the version and build number")
    arches = tuple(RUST_ARCHES) if args.arch == "split" else (args.arch,)
    args.output.mkdir(parents=True, exist_ok=True)
    os.umask(0o022)
    with tempfile.TemporaryDirectory(dir=args.output) as tmp:
        archives = []
        for arch in arches:
            label = f'zterminal-{cfg["version"]}-build{build[1]}-macos-{arch}'
            folder = Path(tmp) / arch
            archives.append(package_desktop(args, folder, label, cfg, build[1], arch))
            if args.extras:
                archives.append(package_client(args, folder, label, build[1], arch))
        # Publish only after both signed bundles have passed verification.
        for path in archives:
            path.replace(args.output / path.name)
            print(f"{path.name} verified")


if __name__ == "__main__":
    main()
