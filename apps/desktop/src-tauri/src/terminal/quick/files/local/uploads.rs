//! Native file picker / Finder selections are scoped to this tab and the
//! displayed remote directory. They are separate from editable page handles.
use super::{Browser, Item, Result, STALE, Stamp, UNSAFE, store};
use crate::file_drop::MAX_UPLOADS;
use crate::terminal::quick::files::{MAX, operations, validate};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    time::{Duration, Instant},
};

const IDLE: Duration = Duration::from_secs(3600);
pub(super) struct Batch {
    id: String,
    directory: String,
    items: HashMap<String, Item>,
    used: Instant,
}

#[derive(serde::Serialize)]
pub struct Prepared {
    pub(super) id: String,
    pub(super) files: Vec<Source>,
}

#[derive(serde::Serialize)]
pub(super) struct Source {
    pub(super) name: String,
    pub(super) bytes: u64,
    pub(super) token: String,
    pub(super) directory: bool,
}

impl Browser {
    // Validate every file before publishing any handle. Revoking or consuming
    // an old selection cannot affect the next one in the same tab.
    pub fn prepare(&mut self, directory: String, paths: Vec<PathBuf>) -> Result<Prepared> {
        validate(&directory, None)?;
        if !(1..=MAX_UPLOADS).contains(&paths.len()) {
            return Err("upload_count");
        }
        let mut files = Vec::with_capacity(paths.len());
        let mut items = HashMap::new();
        let mut names = HashSet::new();
        for path in paths {
            let error = "invalid_local_file";
            if !path.is_absolute() || !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
                return Err(error);
            }
            let path = crate::local_fs::checked_path(&path).map_err(|_| error)?;
            self.allowed(&path)?;
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or(error)?
                .to_owned();
            operations::child(&directory, &name)?;
            if !names.insert(name.clone()) {
                return Err("duplicate_upload_name");
            }
            let meta = path.symlink_metadata().map_err(|_| error)?;
            if !meta.is_file() || meta.len() > MAX {
                return Err(error);
            }
            let token = store::id()?;
            items.insert(
                token.clone(),
                Item {
                    stamp: Stamp::read(&path, &meta)?,
                    path,
                },
            );
            files.push(Source {
                directory: false,
                name,
                bytes: meta.len(),
                token,
            });
        }
        let id = store::id()?;
        self.uploads = Some(Batch {
            id: id.clone(),
            directory,
            items,
            used: Instant::now(),
        });
        Ok(Prepared { id, files })
    }

    pub fn discard_uploads(&mut self, id: &str) {
        self.discard_tree(id);
        if self.uploads.as_ref().is_some_and(|batch| batch.id == id) {
            self.uploads = None;
        }
    }

    pub fn upload_source(&mut self, token: &str, directory: &str) -> Result<PathBuf> {
        if self.items.contains_key(token) {
            return Ok(self.item(token)?.file()?.to_owned());
        }
        let batch = self.uploads.as_mut().ok_or(STALE)?;
        if batch.used.elapsed() >= IDLE {
            self.uploads = None;
            return Err(STALE);
        }
        if batch.directory != directory {
            return Err(UNSAFE);
        }
        let item = batch.items.remove(token).ok_or(STALE)?;
        batch.used = Instant::now();
        if batch.items.is_empty() {
            self.uploads = None;
        }
        self.allowed(item.file()?)?;
        Ok(item.path)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};

    #[test]
    fn selections_are_bound_to_one_destination_and_never_expose_paths_or_allow_editing() {
        let (_temp, mut browser) = super::super::fixture();
        let home = browser.home.clone();
        let a = home.join("first.zip");
        let b = home.join("第二个");
        fs::write(&a, b"ok").unwrap();
        fs::write(&b, b"data").unwrap();
        let batch = browser
            .prepare("/srv/app".into(), vec![a.clone(), b.clone()])
            .unwrap();
        let data = serde_json::to_string(&batch).unwrap();
        assert!(data.contains("first.zip") && !data.contains(home.to_str().unwrap()));
        let key = &batch.files[0].token;
        assert!(browser.item(key).is_err());
        assert!(browser.upload_source(key, "/srv/other").is_err());
        assert_eq!(browser.upload_source(key, "/srv/app").unwrap(), a);
        assert!(browser.upload_source(key, "/srv/app").is_err());
        fs::write(&b, b"replaced").unwrap();
        assert!(
            browser
                .upload_source(&batch.files[1].token, "/srv/app")
                .is_err()
        );
        assert!(browser.uploads.is_none());

        let paths = vec![a.clone(), b];
        let first = browser.prepare("/srv".into(), paths.clone()).unwrap();
        let second = browser.prepare("/srv".into(), paths.clone()).unwrap();
        browser.discard_uploads(&first.id);
        assert!(
            browser
                .upload_source(&first.files[0].token, "/srv")
                .is_err()
        );
        assert_eq!(
            browser
                .upload_source(&second.files[0].token, "/srv")
                .unwrap(),
            a
        );
        browser.discard_uploads(&second.id);
        assert!(
            browser
                .upload_source(&second.files[1].token, "/srv")
                .is_err()
        );
        let next = browser.prepare("/srv".into(), paths).unwrap();
        browser.uploads.as_mut().unwrap().used -= IDLE;
        assert!(browser.upload_source(&next.files[1].token, "/srv").is_err());
        let list = browser.list("~/", None, None).unwrap();
        assert_eq!(
            browser
                .upload_source(&list.entries[0].token, "/srv")
                .unwrap(),
            a
        );
    }

    #[test]
    fn unsafe_members_reject_the_entire_selection() {
        let (_temp, mut browser) = super::super::fixture();
        let home = browser.home.clone();
        let good = home.join("plain");
        fs::write(&good, b"data").unwrap();
        symlink(&good, home.join("alias")).unwrap();
        fs::write(home.join("id_rsa"), []).unwrap();
        fs::write(home.join("protected/hidden"), []).unwrap();
        fs::File::create(home.join("huge"))
            .unwrap()
            .set_len(MAX + 1)
            .unwrap();
        for name in [
            "alias",
            "id_rsa",
            "protected/hidden",
            "protected",
            "huge",
            "plain",
            "missing",
        ] {
            assert!(
                browser
                    .prepare("/srv".into(), vec![good.clone(), home.join(name)])
                    .is_err()
            );
            assert!(browser.uploads.is_none());
        }
        assert!(browser.prepare("/".into(), vec![good.clone()]).is_err());
        assert!(browser.prepare("/srv".into(), vec![]).is_err());
        assert!(
            browser
                .prepare("/srv".into(), vec![good; MAX_UPLOADS + 1])
                .is_err()
        );
    }
}
