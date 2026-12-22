//! Windows access checks use the process token and object handles. A PID, a
//! configured account name, or a string in the IPC request is not a credential.
use super::windows::{checked, file_id};
use std::{
    fs::{self, File, OpenOptions},
    io,
    os::windows::fs::OpenOptionsExt,
    path::Path,
};
use windows_permissions::{
    constants::{AceType, SeObjectType::SE_FILE_OBJECT, SecurityInformation as Info},
    wrappers::{
        ConvertStringSecurityDescriptorToSecurityDescriptor, GetSecurityInfo, SetSecurityInfo,
    },
};
use winsafe::{self as w, co};

fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

pub use super::is_account_sid;

pub fn current_sid() -> io::Result<String> {
    let token = w::HPROCESS::GetCurrentProcess()
        .OpenProcessToken(co::TOKEN::QUERY)
        .map_err(|_| denied())?;
    token_sid(&token)
}

/// Query only while the server has borrowed an identification-level token.
/// Never await or perform I/O while the thread holds that token.
pub fn thread_sid() -> io::Result<String> {
    let token = w::HTHREAD::GetCurrentThread()
        .OpenThreadToken(co::TOKEN::QUERY, true)
        .map_err(|_| denied())?;
    token_sid(&token)
}

fn token_sid(token: &w::HACCESSTOKEN) -> io::Result<String> {
    let w::TokenInfo::User(info) = token
        .GetTokenInformation(co::TOKEN_INFORMATION_CLASS::User)
        .map_err(|_| denied())?
    else {
        return Err(denied());
    };
    let sid =
        w::ConvertSidToStringSid(info.User.Sid().ok_or_else(denied)?).map_err(|_| denied())?;
    is_account_sid(&sid).then_some(sid).ok_or_else(denied)
}

/// Resolve once during enrolment and compare by SID on subsequent use.
/// A renamed or recreated account never silently takes over a grant.
pub fn account_sid(account: &str) -> io::Result<String> {
    if account.is_empty() || account.len() > 184 || account.chars().any(char::is_control) {
        return Err(denied());
    }
    if is_account_sid(account) {
        let sid = w::ConvertStringSidToSid(account).map_err(|_| denied())?;
        let (_, _, kind) = w::LookupAccountSid(None, &sid).map_err(|_| denied())?;
        return (kind == co::SID_NAME_USE::User)
            .then(|| account.to_owned())
            .ok_or_else(denied);
    }
    let (_, sid, kind) = w::LookupAccountName(None, account).map_err(|_| denied())?;
    let sid = w::ConvertSidToStringSid(&sid).map_err(|_| denied())?;
    (kind == co::SID_NAME_USE::User && is_account_sid(&sid))
        .then_some(sid)
        .ok_or_else(denied)
}

pub fn verify_owner(file: &File, expected: &str) -> io::Result<()> {
    let sd = GetSecurityInfo(file, SE_FILE_OBJECT, Info::Owner)?;
    if !is_account_sid(expected) || sd.owner().is_none_or(|owner| owner.to_string() != expected) {
        return Err(denied());
    }
    Ok(())
}

/// A bundled executable may be installed for all users. Only its owner,
/// administrators and Windows itself may replace or alter it.
pub fn trusted_program(path: &Path) -> io::Result<()> {
    let me = current_sid()?;
    let trusted = |s: &str| {
        s == me
            || matches!(
                s,
                "S-1-5-18"
                    | "S-1-5-32-544"
                    | "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
            )
    };
    let file = super::windows::open(path, false, false)?;
    let parent = OpenOptions::new()
        .access_mode(0x20080)
        .custom_flags((co::FILE_FLAG::OPEN_REPARSE_POINT | co::FILE_FLAG::BACKUP_SEMANTICS).raw())
        .open(path.parent().ok_or_else(denied)?)?;
    for object in [&file, &parent] {
        let sd = GetSecurityInfo(object, SE_FILE_OBJECT, Info::Owner | Info::Dacl)?;
        if sd.owner().is_none_or(|s| !trusted(&s.to_string())) {
            return Err(denied());
        }
        let acl = sd.dacl().ok_or_else(denied)?;
        for index in 0..acl.len() {
            let ace = acl.get_ace(index).ok_or_else(denied)?;
            match ace.ace_type() {
                AceType::ACCESS_DENIED_ACE_TYPE => continue,
                AceType::ACCESS_ALLOWED_ACE_TYPE => (),
                _ => return Err(denied()),
            }
            // Generic write/all, delete, change ACL/owner, add or modify
            // contents/attributes, or delete children.
            if ace.mask().bits() & 0x500d_0156 != 0
                && !trusted(&ace.sid().ok_or_else(denied)?.to_string())
            {
                return Err(denied());
            }
        }
    }
    Ok(())
}

/// Require an ordinary, single-owner object. SYSTEM and local administrators
/// are trusted parts of the OS. Reject NULL DACLs, groups and complex ACEs.
pub fn verify_private(file: &File) -> io::Result<()> {
    let sid = current_sid()?;
    let sd = GetSecurityInfo(file, SE_FILE_OBJECT, Info::Owner | Info::Dacl)?;
    if sd.owner().is_none_or(|owner| owner.to_string() != sid) {
        return Err(denied());
    }
    let acl = sd.dacl().ok_or_else(denied)?;
    let mut allowed = false;
    for index in 0..acl.len() {
        let ace = acl.get_ace(index).ok_or_else(denied)?;
        match ace.ace_type() {
            AceType::ACCESS_DENIED_ACE_TYPE => continue,
            AceType::ACCESS_ALLOWED_ACE_TYPE => (),
            _ => return Err(denied()),
        }
        let principal = ace.sid().ok_or_else(denied)?.to_string();
        if principal == sid {
            allowed = true;
        } else if !matches!(principal.as_str(), "S-1-5-18" | "S-1-5-32-544") {
            return Err(denied());
        }
    }
    allowed.then_some(()).ok_or_else(denied)
}

fn folder(path: &Path, create: bool) -> io::Result<File> {
    let path = checked(path)?;
    let mut handle = OpenOptions::new()
        .access_mode(if create { 0x60080 } else { 0x20080 }) // READ_CONTROL, FILE_READ_ATTRIBUTES, optionally WRITE_DAC
        .share_mode((co::FILE_SHARE::READ | co::FILE_SHARE::WRITE).raw())
        .custom_flags((co::FILE_FLAG::OPEN_REPARSE_POINT | co::FILE_FLAG::BACKUP_SEMANTICS).raw())
        .open(path)?;
    file_id(&handle)?;
    if !handle.metadata()?.is_dir() {
        return Err(denied());
    }
    if create {
        let sid = current_sid()?;
        verify_owner(&handle, &sid)?;
        let sddl = format!("D:P(A;OICI;FA;;;{sid})(A;OICI;FA;;;SY)");
        let sd = ConvertStringSecurityDescriptorToSecurityDescriptor(&sddl)?;
        let acl = sd.dacl().ok_or_else(denied)?;
        SetSecurityInfo(
            &mut handle,
            SE_FILE_OBJECT,
            Info::Dacl | Info::ProtectedDacl,
            None,
            None,
            Some(acl),
            None,
        )?;
    }
    verify_private(&handle)?;
    Ok(handle)
}

/// Keep the handle open throughout an operation. Denying FILE_SHARE_DELETE
/// pins the directory until the upload, publish or key read is finished.
pub fn private_dir(path: &Path) -> io::Result<File> {
    folder(path, false)
}

/// Only apply a restrictive ACL to a directory we have just created. Never
/// change permissions on an existing or user-selected directory.
pub fn create_private(path: &Path, exclusive: bool) -> io::Result<File> {
    let parent = path.parent().ok_or_else(denied)?;
    checked(parent)?;
    if !path
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(super::windows_component)
    {
        return Err(denied());
    }
    match fs::create_dir(path) {
        Ok(()) => folder(path, true),
        Err(e) if !exclusive && e.kind() == io::ErrorKind::AlreadyExists => private_dir(path),
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_canonical_user_identifiers() {
        assert!(is_account_sid("S-1-5-21-123-456-789-1001"));
        for value in [
            "BA",
            "S-1-5-18",
            "S-1-5-32-544",
            "S-1-5-21-1-2-3-4)",
            "S-1-5-21-1-2-3-04",
            "S-1-5-21-1-2-3-4-5",
        ] {
            assert!(!is_account_sid(value));
        }
    }
    #[test]
    fn private_directory_has_verified_owner_and_inheritance() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("inbox");
        let directory = create_private(&path, true).unwrap();
        let sid = current_sid().unwrap();
        verify_owner(&directory, &sid).unwrap();
        assert!(verify_owner(&directory, "S-1-5-21-1-2-3-4").is_err());
        assert!(create_private(&path, true).is_err());
        let f = super::super::windows::open(&path.join("hello"), true, true).unwrap();
        verify_private(&f).unwrap();
        private_dir(&path).unwrap();
    }
}
