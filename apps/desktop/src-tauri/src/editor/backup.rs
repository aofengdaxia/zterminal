//! A single previous version per file, bound to its identity with AEAD.
//! The index contains neither paths nor host names.
use super::{LIMIT, Result, random};
use crate::vault::Vault;
use ring::aead;
use std::{io::Read, path::Path};

const BAD: &str = "editor_backup";

pub(super) fn previous(base: &Path, id: &str, replace: Option<&[u8]>) -> Result<Vec<u8>> {
    let vault = Vault::open_directory(base, "editor-v1")?;
    let existing = vault.read(id)?;
    if replace.is_none() && existing.is_none() {
        return Err("editor_no_backup");
    }
    let master = vault.master(existing.is_none() && vault.empty_except_lock()?)?;
    let key = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, master.as_ref()).map_err(|_| BAD)?,
    );
    let aad = aead::Aad::from(id.as_bytes());
    if let Some(bytes) = replace {
        let nonce = random::<12>()?;
        let mut payload = bytes.to_vec();
        key.seal_in_place_append_tag(aead::Nonce::assume_unique_for_key(nonce), aad, &mut payload)
            .map_err(|_| BAD)?;
        vault.replace(id, &[&nonce[..], &payload].concat())?;
        Ok(Vec::new())
    } else {
        let mut buf = Vec::new();
        existing
            .ok_or(BAD)?
            .take(LIMIT + 29)
            .read_to_end(&mut buf)
            .map_err(|_| BAD)?;
        let (nonce, payload) = buf.split_at_mut_checked(12).ok_or(BAD)?;
        let nonce = aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| BAD)?;
        Ok(key
            .open_in_place(nonce, aad, payload)
            .map_err(|_| BAD)?
            .to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn versions_are_encrypted_and_bound_to_document() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().join("private");
        let body = b"unpublished change";
        previous(&base, "one", Some(body)).unwrap();
        assert_eq!(previous(&base, "one", None).unwrap(), body);
        let path = base.join("editor-v1/one");
        assert!(
            !fs::read(&path)
                .unwrap()
                .windows(body.len())
                .any(|w| w == body)
        );
        fs::copy(&path, path.with_file_name("two")).unwrap();
        assert!(previous(&base, "two", None).is_err());
        fs::remove_file(path.with_file_name("master.key")).unwrap();
        assert!(previous(&base, "one", Some(b"new")).is_err());
    }
}
