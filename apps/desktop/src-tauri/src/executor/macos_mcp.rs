//! Register the MCP inside the running application. Finder may rename the
//! outer bundle and there may be several installations on the same Mac.
use rustix::fs::{Access, access};
use std::{
    fs::Metadata,
    os::unix::fs::MetadataExt,
    path::{Component, Path, PathBuf},
};
use zterminal_bridge::{Result, uid};

const HELPER: &str = "zterminal-mcp";
const UNSAFE: &str = "mac_unsafe";
const PERMISSIONS: &str = "mac_permissions";

fn executable(file: &Path, missing: &'static str) -> Result<Metadata> {
    let meta = file.symlink_metadata().map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => missing,
        _ => PERMISSIONS,
    })?;
    if !meta.is_file() || meta.mode() & 0o6022 != 0 {
        return Err(UNSAFE);
    }
    // A private installation can legitimately be 0700 or 0750. Check
    // execution as the current account, not the "other" execute bit.
    if meta.mode() & 0o111 == 0 || access(file, Access::EXEC_OK).is_err() {
        return Err("mac_not_executable");
    }
    Ok(meta)
}

fn directory(dir: &Path, system: &Path, owner: u32) -> Result<()> {
    let meta = dir.symlink_metadata().map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => "mac_relaunch",
        _ => PERMISSIONS,
    })?;
    let mask = if dir == system { 0o002 } else { 0o022 };
    if !meta.is_dir()
        || meta.mode() & mask != 0
        || (meta.uid() != 0 && meta.uid() != owner && meta.uid() != uid())
    {
        return Err(UNSAFE);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn standalone(path: &Path) -> bool {
    executable(path, "mac_missing").is_ok_and(|m| m.uid() == 0 || m.uid() == uid())
}

fn locate(exe: &Path, system: &Path, personal: Option<&Path>) -> Result<(PathBuf, Metadata)> {
    if exe.iter().any(|p| p == "AppTranslocation") {
        return Err("mac_translocated");
    }
    if !exe.is_absolute()
        || exe.components().any(|p| matches!(p, Component::ParentDir))
        || !exe
            .to_str()
            .is_some_and(|s| !s.contains(['$', '%', '`']) && !s.chars().any(char::is_control))
    {
        return Err("mac_path");
    }
    if !exe.ends_with("Contents/MacOS/zterminal")
        || !exe
            .ancestors()
            .nth(3)
            .and_then(Path::extension)
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
    {
        return Err("mac_bundle");
    }
    let (root, shared) = if exe.starts_with(system) {
        (system, true)
    } else if let Some(local) = personal.filter(|dir| exe.starts_with(dir)) {
        (local, false)
    } else {
        return Err("mac_location");
    };

    let main = executable(exe, "mac_relaunch")?;
    if !shared && main.uid() != 0 && main.uid() != uid() {
        return Err("mac_owner");
    }
    // /Applications itself is normally group-writable by administrators.
    // A separate assistant may use the desktop account's system installation.
    for dir in exe
        .ancestors()
        .skip(1)
        .take_while(|dir| dir.starts_with(root))
    {
        directory(dir, system, main.uid())?;
    }
    Ok((exe.with_file_name(HELPER), main))
}

fn verify(helper: &Path, main: &Metadata) -> Result<()> {
    let sibling = executable(helper, "mac_missing")?;
    if main.uid() != sibling.uid() {
        return Err("mac_owner");
    }
    if (main.dev(), main.ino()) == (sibling.dev(), sibling.ino()) {
        return Err(UNSAFE);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn bundled() -> super::McpProgram {
    use super::{McpProgram, Uid, User};
    // Cache only the string used by the registration entry. Re-read the
    // running executable and check the actual files at every use.
    static COMMAND: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let lookup = || -> Result<(PathBuf, Metadata)> {
        let exe = std::env::current_exe().map_err(|_| "mac_relaunch")?;
        let local = User::from_uid(Uid::effective())
            .ok()
            .flatten()
            .map(|user| user.dir.join("Applications"));
        // Finder and the native loader may report different sides of
        // the same macOS Data-volume firmlink.
        let path = match exe.strip_prefix("/System/Volumes/Data") {
            Ok(relative) => {
                let normal = Path::new("/").join(relative);
                let a = exe.symlink_metadata().map_err(|_| "mac_relaunch")?;
                let b = normal.symlink_metadata().map_err(|_| "mac_relaunch")?;
                if (a.dev(), a.ino()) != (b.dev(), b.ino()) {
                    return Err(UNSAFE);
                }
                normal
            }
            Err(_) => exe,
        };
        locate(&path, Path::new("/Applications"), local.as_deref())
    };
    match lookup() {
        Ok((path, main)) => {
            // Keep the exact registration identity for revocation even when
            // the sibling is missing. Only a successful check permits launch.
            let command = COMMAND.get_or_init(|| path.to_string_lossy().into_owned());
            if Path::new(command) != path {
                return McpProgram::unavailable(HELPER, "mac_relaunch");
            }
            McpProgram {
                command,
                issue: verify(&path, &main).err(),
            }
        }
        Err(issue) => McpProgram::unavailable(HELPER, issue),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        os::unix::fs::{PermissionsExt, symlink},
    };
    use tempfile::tempdir;

    fn resolve(exe: &Path, system: &Path, personal: Option<&Path>) -> Result<PathBuf> {
        let (path, main) = locate(exe, system, personal)?;
        verify(&path, &main)?;
        Ok(path)
    }

    fn mode(path: &Path, bits: u32) {
        fs::set_permissions(path, fs::Permissions::from_mode(bits)).unwrap();
    }

    fn install(root: &Path, name: &str) -> PathBuf {
        let bin = root.join(name).join("Contents/MacOS");
        fs::create_dir_all(&bin).unwrap();
        for dir in bin.ancestors().take_while(|p| p.starts_with(root)) {
            mode(dir, 0o755);
        }
        for file in ["zterminal", HELPER] {
            fs::write(bin.join(file), file).unwrap();
            mode(&bin.join(file), 0o755);
        }
        bin.join("zterminal")
    }

    #[test]
    fn finder_copies_use_their_own_helper_even_when_the_original_still_exists() {
        let tmp = tempdir().unwrap();
        let system = tmp.path().join("Applications");
        let local = tmp.path().join("home/Applications");
        let original = install(&system, "zterminal.app");
        let copy = install(&system, "zterminal 2.app");
        let nested = install(&system, "开发工具/zterminal 3.app");
        let private = install(&local, "运维终端.app");
        mode(&system, 0o775);
        mode(&private, 0o700);
        for exe in [&original, &copy, &nested, &private] {
            let helper = exe.with_file_name(HELPER);
            for bits in [0o700, 0o750, 0o755] {
                mode(&helper, bits);
                assert_eq!(resolve(exe, &system, Some(&local)).unwrap(), helper);
            }
            assert_eq!(super::super::hint(helper.to_str().unwrap()), HELPER);
        }
        fs::remove_file(copy.with_file_name(HELPER)).unwrap();
        assert_eq!(resolve(&copy, &system, Some(&local)), Err("mac_missing"));
        assert_eq!(resolve(&private, &system, None), Err("mac_location"));
    }

    #[test]
    #[ignore = "requires a macOS package extracted into a test Applications directory"]
    fn packaged_macos_app_finds_its_own_executable() {
        let app = PathBuf::from(std::env::var_os("ZTERMINAL_TEST_MAC_APP").unwrap());
        let root = app.parent().unwrap();
        assert_eq!(root.file_name().unwrap(), "Applications");
        let exe = app.join("Contents/MacOS/zterminal");
        let helper = resolve(&exe, root, None).unwrap();
        assert_eq!(helper, app.join("Contents/MacOS/zterminal-mcp"));
        assert_eq!(
            resolve(&exe, Path::new("/other"), Some(root)).unwrap(),
            helper
        );
    }

    #[test]
    fn a_rescan_rechecks_permissions_and_never_follows_replacement_links() {
        let root = tempdir().unwrap();
        let exe = install(root.path(), "zterminal.app");
        let helper = exe.with_file_name(HELPER);
        let scan = || resolve(&exe, root.path(), None);
        mode(&helper, 0o644);
        assert_eq!(scan(), Err("mac_not_executable"));
        for bits in [0o775, 0o757, 0o4755, 0o2755] {
            mode(&helper, bits);
            assert_eq!(scan(), Err(UNSAFE));
        }
        mode(&helper, 0o700);
        assert_eq!(scan(), Ok(helper.clone()));
        mode(&exe, 0o777);
        assert_eq!(scan(), Err(UNSAFE));
        mode(&exe, 0o700);
        mode(helper.parent().unwrap(), 0o777);
        assert_eq!(scan(), Err(UNSAFE));
        mode(helper.parent().unwrap(), 0o755);
        fs::remove_file(&helper).unwrap();
        symlink(&exe, &helper).unwrap();
        assert_eq!(scan(), Err(UNSAFE));
        fs::remove_file(&helper).unwrap();
        fs::hard_link(&exe, &helper).unwrap();
        assert_eq!(scan(), Err(UNSAFE));
        fs::remove_file(&helper).unwrap();
        fs::create_dir(&helper).unwrap();
        assert_eq!(scan(), Err(UNSAFE));
    }

    #[test]
    fn temporary_or_ambiguous_launch_paths_are_not_registered() {
        let root = tempdir().unwrap();
        let system = root.path().join("Applications");
        let exe = install(&system, "zterminal.app");
        let scan = |name: &str| {
            resolve(
                &root.path().join(name).join("Contents/MacOS/zterminal"),
                &system,
                None,
            )
        };
        assert_eq!(
            scan("AppTranslocation/uuid/d/zterminal.app"),
            Err("mac_translocated")
        );
        assert_eq!(scan("Downloads/zterminal.app"), Err("mac_location"));
        assert_eq!(scan("Applications.bak/zterminal.app"), Err("mac_location"));
        assert_eq!(scan("Applications/zterminal"), Err("mac_bundle"));
        assert_eq!(scan("Applications/not-here.app"), Err("mac_relaunch"));
        assert_eq!(
            resolve(&exe.with_file_name(HELPER), &system, None),
            Err("mac_bundle")
        );
        for name in ["../zterminal", "$HOME", "a\nb", "%APP%", "`cmd`"] {
            assert_eq!(scan(&format!("Applications/{name}.app")), Err("mac_path"));
        }
        symlink(system.join("zterminal.app"), system.join("link.app")).unwrap();
        assert_eq!(scan("Applications/link.app"), Err(UNSAFE));
    }
}
