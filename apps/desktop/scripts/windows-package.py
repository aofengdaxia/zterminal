"""Build the Windows x64 installer including the MCP helper, with optional standalone archives."""
import argparse
import json
from pathlib import Path
import re
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[3]
DESKTOP = ROOT / "apps/desktop"
NATIVE = DESKTOP / "src-tauri"
TOOLS = ("zterminal", "zterminald", "zterminal-mcp", "zterminal-bridge")


def read_executable(path):
    data = path.read_bytes()
    if data[:2] != b"MZ" or len(data) < 64:
        raise ValueError(f"Missing PE header in {path.name}")
    offset = struct.unpack_from("<I", data, 60)[0]
    if data[offset:offset + 6] != b"PE\0\0\x64\x86":
        raise ValueError(f"Expected AMD64 executable for {path.name}")
    return data


def guide(*names):
    parts = []
    for name in names:
        body = (ROOT / "docs" / f"{name}.md").read_text(encoding="utf-8")
        parts.append(re.sub(r"\[([^]\n]+)\]\(([^)]+\.md)(#[^)]+)?\)", r"\1（仓库 docs/\2）", body))
    return "\n\n".join(parts).replace("\n", "\r\n").encode("utf-8-sig")


def archive(path, files):
    with ZipFile(path, "w", compression=ZIP_DEFLATED, compresslevel=9) as out:
        for name, data in files.items():
            out.writestr(name, data)
    with ZipFile(path) as check:
        if set(check.namelist()) != set(files) or any(
            check.read(name) != contents for name, contents in files.items()
        ):
            raise ValueError(f"Failed to verify {path.name}")
    print(f"{path.name} verified ({len(files)} files)")


def notices(path):
    result = path.read_bytes()
    if not result.strip():
        raise ValueError(f"Empty notices file {path}")
    return result


def sign(path, thumbprint):
    # Select an existing signing identity in the current user's certificate store.
    # Never accept a key file, a password, or an arbitrary signing command.
    subprocess.run([
        "signtool", "sign", "/sha1", thumbprint, "/fd", "SHA256",
        "/tr", "https://timestamp.digicert.com", "/td", "SHA256", str(path),
    ], check=True)
    subprocess.run(["signtool", "verify", "/pa", "/all", str(path)], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", required=True, type=Path, help="Workspace release directory")
    parser.add_argument("--desktop", required=True, type=Path, help="Desktop release directory")
    parser.add_argument("--webview2-sdk", required=True, type=Path, help="Matching Microsoft.Web.WebView2 nupkg")
    parser.add_argument("--notices", required=True, type=Path)
    parser.add_argument("--extras", action="store_true", help="Also build standalone and portable archives")
    parser.add_argument("--headless-notices", type=Path, help="Required with --extras")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--sign-thumbprint", help="Windows certificate store identity. Enables Authenticode and RFC 3161 timestamping.")
    args = parser.parse_args()
    if args.extras and not args.headless_notices:
        parser.error("--extras requires --headless-notices")
    if args.sign_thumbprint is not None and (
        sys.platform != "win32" or not re.fullmatch("[0-9a-fA-F]{40}", args.sign_thumbprint)
    ):
        parser.error("Signing requires Windows and a 40-digit certificate thumbprint")
    version = json.loads((NATIVE / "tauri.conf.json").read_text(encoding="utf-8"))["version"]
    label = (DESKTOP / "src/build.ts").read_text(encoding="utf-8")
    match = re.search(rf'zterminal {re.escape(version)} · Build ([0-9]+)"', label)
    if not match or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("Update the desktop version and Build number together")
    build = match[1]
    base = f"zterminal-{version}-build{build}-windows-x64"
    out = args.output.resolve()
    out.mkdir(parents=True, exist_ok=True)
    headless = {f"{tool}.exe": read_executable(args.bin / f"{tool}.exe") for tool in TOOLS}
    headless["LICENSE.txt"] = (ROOT / "LICENSE").read_bytes()
    desktop = dict(headless)
    if args.extras:
        headless["README.txt"] = guide("headless-quickstart", "paired-executor")
        headless["THIRD_PARTY_NOTICES.txt"] = notices(args.headless_notices)
    desktop["zterminal-desktop.exe"] = read_executable(args.desktop / "zterminal-desktop.exe")
    desktop["README.txt"] = guide("build" + build, "build37", "build34", "headless-quickstart", "paired-executor", "database")
    desktop["THIRD_PARTY_NOTICES.txt"] = notices(args.notices)
    dll = "WebView2Loader.dll"
    desktop[dll] = read_executable(args.desktop / dll)
    with ZipFile(args.webview2_sdk) as sdk:
        if desktop[dll] != sdk.read("build/native/x64/" + dll):
            raise ValueError("WebView2 loader differs from the specified SDK")
        for file in ("LICENSE.txt", "NOTICE.txt"):
            desktop["WebView2-" + file] = sdk.read(file)

    with TemporaryDirectory() as tmp:
        payload = Path(tmp).resolve()
        for name, data in desktop.items():
            (payload / name).write_bytes(data)
        definitions = []
        if args.sign_thumbprint:
            definitions.append("-DSIGN_THUMBPRINT=" + args.sign_thumbprint)
            for name in desktop:
                if not name.endswith(".exe"):
                    continue
                sign(payload / name, args.sign_thumbprint)
                desktop[name] = read_executable(payload / name)
                if name in headless:
                    headless[name] = desktop[name]
        size = sum((len(data) + 1023) // 1024 for data in desktop.values())
        setup = payload / f"{base}-setup.exe"
        subprocess.run([
            "makensis", "-INPUTCHARSET", "UTF8", f"-DVERSION={version}", f"-DBUILD={build}",
            f"-DSIZE_KB={size}", f"-DAPP_ICON={NATIVE / 'icons/icon.ico'}",
            f"-DPAYLOAD={payload}", f"-DOUTPUT={setup}",
            *definitions,
            str(DESKTOP / "scripts/windows-installer.nsi"),
        ], check=True)
        if args.sign_thumbprint:
            sign(setup, args.sign_thumbprint)
        (out / setup.name).write_bytes(read_executable(setup))
    if args.extras:
        archive(out / f"{base}-headless.zip", headless)
        archive(out / f"{base}-portable.zip", desktop)


if __name__ == "__main__":
    main()
