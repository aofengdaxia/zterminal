//! Filesystem boundary shared by the Windows desktop and the headless clients.
//! Only local disk files can be used, even when a directory came from a picker.
#[cfg(windows)]
pub mod security;
#[cfg(windows)]
pub mod windows;

/// Accept canonical account SIDs only. In particular, no group aliases or
/// SDDL fragments are accepted wherever a value is interpolated in an ACL.
pub fn is_account_sid(s: &str) -> bool {
    let Some(rest) = s
        .strip_prefix("S-1-5-21-")
        .or_else(|| s.strip_prefix("S-1-12-1-"))
    else {
        return false;
    };
    let mut parts = rest.split('-');
    (0..4).all(|_| {
        parts
            .next()
            .is_some_and(|v| v.parse::<u32>().is_ok_and(|n| n.to_string() == v))
    }) && parts.next().is_none()
}

/// One Windows component. In particular, a POSIX server name cannot specify
/// an alternate data stream, change drives, or address a DOS device.
pub fn windows_component(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
        || name.chars().any(char::is_control)
        || name.encode_utf16().count() > 255
    {
        return false;
    }
    let base = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    !matches!(
        base.as_str(),
        "NUL" | "PRN" | "AUX" | "CON" | "CONIN$" | "CONOUT$" | "CLOCK$"
    ) && !["COM", "LPT"].iter().any(|prefix| {
        base.strip_prefix(prefix).is_some_and(|n| {
            matches!(
                n,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn rejects_devices_traversal_and_streams() {
        for name in [
            "",
            ".",
            "..",
            ".\\file",
            "C:test",
            "/srv",
            "\\\\root",
            "escape:ads",
            "foo. ",
            "x.",
            "nul",
            "pRn.txt",
            "Com7.exe",
            "LPT¹.log",
            "CON .txt",
            "broken\npath",
        ] {
            assert!(!super::windows_component(name), "{name:?}");
        }
        for name in [
            "多 语言.sh",
            "conifer.toml",
            "compare.txt",
            ".config",
            "report-01",
        ] {
            assert!(super::windows_component(name));
        }
    }
}
