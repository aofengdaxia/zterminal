//! Each SFTP tab has a home-relative local view. A native folder selection
//! can also grant a different root. Only the current page has valid handles.
use super::{IO, Result, UNSAFE, component, store};
use rustix::fs::{self as rfs, AtFlags, Mode, OFlags, RenameFlags};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, Metadata},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};
use zterminal_protocol::owner::{DirectoryCursor, DirectoryEntry, EntryKind};

pub mod uploads;

const INVALID: &str = "directory_unavailable";
const STALE: &str = "entry_changed";
const PAGE: usize = 96;

#[derive(serde::Serialize)]
pub struct Row {
    #[serde(flatten)]
    entry: DirectoryEntry,
    token: String,
}

#[derive(serde::Serialize)]
pub struct Listing {
    path: String,
    folder: String,
    can_download: bool,
    label: Option<String>,
    entries: Vec<Row>,
    next: Option<DirectoryCursor>,
    truncated: bool,
}

#[derive(Clone)]
pub struct Item {
    pub path: PathBuf,
    stamp: Stamp,
}

#[derive(Clone, Copy, PartialEq)]
struct Stamp {
    dev: u64,
    ino: u64,
    size: u64,
    modified: (i64, i64),
    directory: bool,
}

impl From<&Metadata> for Stamp {
    fn from(m: &Metadata) -> Self {
        Self {
            dev: m.dev(),
            ino: m.ino(),
            size: m.len(),
            modified: (m.mtime(), m.mtime_nsec()),
            directory: m.is_dir(),
        }
    }
}

impl Item {
    fn check(&self) -> Result<()> {
        let m = self.path.symlink_metadata().map_err(|_| STALE)?;
        if !(m.is_dir() || m.is_file())
            || Stamp::from(&m) != self.stamp
            || self.path.canonicalize().map_err(|_| STALE)? != self.path
        {
            return Err(STALE);
        }
        Ok(())
    }

    pub fn file(&self) -> Result<&Path> {
        self.check()?;
        if self.stamp.directory {
            return Err(UNSAFE);
        }
        Ok(&self.path)
    }

    pub fn size(&self) -> u64 {
        self.stamp.size
    }

    // Pin the parent before mutating a single component. Never follow a
    // replacement symlink or use recursive deletion / overwriting rename.
    pub fn change(&self, rename: Option<&str>) -> Result<()> {
        let parent = self.path.parent().ok_or(UNSAFE)?;
        let name = self.path.file_name().ok_or(UNSAFE)?;
        let dir = rfs::open(
            parent,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|_| IO)?;
        self.check()?;
        let stat = rfs::statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW).map_err(|_| STALE)?;
        if stat.st_ino != self.stamp.ino || i128::from(stat.st_dev) != i128::from(self.stamp.dev) {
            return Err(STALE);
        }
        if let Some(new) = rename {
            super::operations::check_name(new)?;
            if protected(Path::new(new)) {
                return Err(UNSAFE);
            }
            rfs::renameat_with(&dir, name, &dir, new, RenameFlags::NOREPLACE)
        } else {
            rfs::unlinkat(
                &dir,
                name,
                if self.stamp.directory {
                    AtFlags::REMOVEDIR
                } else {
                    AtFlags::empty()
                },
            )
        }
        .map_err(|err| match err {
            rustix::io::Errno::EXIST => super::EXISTS,
            rustix::io::Errno::NOTEMPTY => "directory_not_empty",
            _ => IO,
        })
    }
}

fn protected(path: &Path) -> bool {
    path.iter().any(|part| {
        let name = part.to_string_lossy().to_ascii_lowercase();
        matches!(
            name.as_str(),
            ".ssh"
                | ".aws"
                | ".gnupg"
                | ".kube"
                | ".netrc"
                | ".keychains"
                | "keychains"
                | "io.github.aofengdaxia.zterminal"
                | "master.key"
                | "id_rsa"
                | "id_ed25519"
                | "id_ecdsa"
        ) || name.ends_with(".pem")
            || name.ends_with(".key")
            || name.ends_with(".p12")
    })
}

pub struct Browser {
    home: PathBuf,
    private: PathBuf,
    extra: Option<PathBuf>,
    current: Option<(String, Item)>,
    items: HashMap<String, Item>,
    uploads: Option<uploads::Batch>,
}

impl Browser {
    pub fn new(home: PathBuf, private: PathBuf) -> Result<Self> {
        Ok(Self {
            home: home.canonicalize().map_err(|_| INVALID)?,
            private: private.canonicalize().map_err(|_| INVALID)?,
            extra: None,
            current: None,
            items: HashMap::new(),
            uploads: None,
        })
    }

    pub fn allowed(&self, path: &Path) -> Result<()> {
        if protected(path) || path.starts_with(&self.private) || self.private.starts_with(path) {
            return Err(UNSAFE);
        }
        Ok(())
    }

    // Home and a single folder selected in the native picker are the only
    // addressable roots. Never return an absolute local path to the WebView.
    pub fn list(
        &mut self,
        path: &str,
        after: Option<DirectoryCursor>,
        choice: Option<PathBuf>,
    ) -> Result<Listing> {
        if path.len() > 4096 || after.as_ref().is_some_and(|a| !component(&a.name)) {
            return Err(INVALID);
        }
        let (root, relative) = if let Some(dir) = choice {
            (dir.canonicalize().map_err(|_| INVALID)?, "")
        } else if path == "~" || path.starts_with("~/") {
            (self.home.clone(), path[1..].trim_start_matches('/'))
        } else if path == "@" || path.starts_with("@/") {
            (
                self.extra.clone().ok_or(INVALID)?,
                path[1..].trim_start_matches('/'),
            )
        } else {
            let typed = Path::new(path);
            let base = [Some(&self.home), self.extra.as_ref()]
                .into_iter()
                .flatten()
                .find(|base| typed.starts_with(base))
                .ok_or("choose_local_folder")?;
            (
                base.clone(),
                typed
                    .strip_prefix(base)
                    .ok()
                    .and_then(Path::to_str)
                    .ok_or(INVALID)?,
            )
        };
        if !relative.is_empty() && !relative.split('/').all(component) {
            return Err(INVALID);
        }
        let dir = root.join(relative);
        let canonical = dir.canonicalize().map_err(|_| INVALID)?;
        if canonical != dir || canonical.starts_with(&self.private) || protected(&canonical) {
            return Err(INVALID);
        }
        let (alias, base) = if dir.starts_with(&self.home) {
            ("~", &self.home)
        } else {
            ("@", &root)
        };
        let suffix = dir
            .strip_prefix(base)
            .ok()
            .and_then(Path::to_str)
            .ok_or(INVALID)?;
        let display = format!("{alias}/{suffix}");
        let meta = dir.metadata().map_err(|_| INVALID)?;
        let mut rows = BTreeMap::new();
        let mut truncated = false;
        let mut more = false;
        for (i, entry) in fs::read_dir(&dir).map_err(|_| INVALID)?.enumerate() {
            if i >= 16384 {
                truncated = true;
                break;
            }
            let Ok(entry) = entry else {
                truncated = true;
                continue;
            };
            let Ok(name) = entry.file_name().into_string() else {
                truncated = true;
                continue;
            };
            if !component(&name) {
                truncated = true;
                continue;
            }
            if protected(Path::new(&name))
                || entry.path().starts_with(&self.private)
                || name == ".DS_Store"
            {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                truncated = true;
                continue;
            };
            let key = DirectoryCursor {
                file: !meta.is_dir(),
                name,
            };
            if after.as_ref().is_some_and(|a| key <= *a) {
                continue;
            }
            rows.insert(key, meta);
            if rows.len() > PAGE {
                rows.pop_last();
                more = true;
            }
        }
        let next = rows
            .last_key_value()
            .filter(|_| more)
            .map(|(key, _)| key.clone());
        let mut items = HashMap::new();
        let mut entries = Vec::new();
        for (key, m) in rows {
            let path = dir.join(&key.name);
            let kind = if m.is_dir() {
                EntryKind::Directory
            } else if m.is_file() {
                EntryKind::File
            } else if m.is_symlink() {
                EntryKind::Link
            } else {
                EntryKind::Other
            };
            let token = store::id()?;
            if (m.is_dir() || m.is_file()) && self.allowed(&path).is_ok() {
                items.insert(
                    token.clone(),
                    Item {
                        path,
                        stamp: Stamp::from(&m),
                    },
                );
            }
            entries.push(Row {
                token,
                entry: DirectoryEntry {
                    name: key.name,
                    kind,
                    bytes: m.is_file().then_some(m.len()),
                    modified: m.mtime().try_into().ok(),
                },
            });
        }
        let folder = store::id()?;
        let label = (alias == "@")
            .then(|| {
                root.file_name()?
                    .to_str()
                    .filter(|s| component(s))
                    .map(str::to_owned)
            })
            .flatten();
        if alias == "@" {
            self.extra = Some(root);
        }
        self.current = Some((
            folder.clone(),
            Item {
                path: canonical,
                stamp: Stamp::from(&meta),
            },
        ));
        self.items = items;
        Ok(Listing {
            label,
            path: display,
            folder,
            can_download: meta.mode() & 0o022 == 0,
            entries,
            next,
            truncated,
        })
    }

    pub fn item(&self, token: &str) -> Result<Item> {
        let item = self.items.get(token).ok_or(STALE)?;
        item.check()?;
        Ok(item.clone())
    }

    pub fn create_folder(&self, token: &str, name: &str) -> Result<()> {
        super::operations::check_name(name)?;
        let path = self.folder(token)?;
        self.allowed(&path.join(name))?;
        let directory = rfs::open(
            &path,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|_| STALE)?;
        let stat = rfs::fstat(&directory).map_err(|_| STALE)?;
        let stamp = self.current.as_ref().ok_or(STALE)?.1.stamp;
        if stat.st_ino != stamp.ino || i128::from(stat.st_dev) != i128::from(stamp.dev) {
            return Err(STALE);
        }
        rfs::mkdirat(&directory, name, Mode::RWXU).map_err(|err| match err {
            rustix::io::Errno::EXIST => super::EXISTS,
            _ => "directory_change_failed",
        })
    }

    pub fn folder(&self, token: &str) -> Result<PathBuf> {
        let (_, folder) = self
            .current
            .as_ref()
            .filter(|(key, _)| key == token)
            .ok_or(STALE)?;
        let m = folder.path.symlink_metadata().map_err(|_| STALE)?;
        if !m.is_dir()
            || m.ino() != folder.stamp.ino
            || m.dev() != folder.stamp.dev
            || folder.path.canonicalize().map_err(|_| STALE)? != folder.path
        {
            return Err(STALE);
        }
        Ok(folder.path.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::quick::files::operations::Preview;
    use std::os::unix::fs::symlink;
    pub(super) fn fixture() -> (tempfile::TempDir, Browser) {
        let base = tempfile::tempdir().unwrap();
        let home = base.path().join("home");
        let private = home.join("protected");
        fs::create_dir_all(&private).unwrap();
        let browser = Browser::new(home, private).unwrap();
        (base, browser)
    }
    #[test]
    fn local_browse_scopes_actions_to_current_page_and_native_roots() {
        let (base, mut browser) = fixture();
        let home = browser.home.clone();
        let extra = base.path().join("external");
        fs::create_dir(&extra).unwrap();
        fs::create_dir(home.join(".ssh")).unwrap();
        fs::create_dir(home.join("项目")).unwrap();
        symlink(&extra, home.join("alias")).unwrap();
        for i in 0..100 {
            fs::write(home.join(format!("item-{i:03}")), []).unwrap();
        }
        let first = browser.list("~/", None, None).unwrap();
        assert_eq!(first.path, "~/");
        assert_eq!(first.entries.len(), PAGE);
        assert_eq!(first.entries[0].entry.name, "项目");
        assert!(browser.item(&first.entries[1].token).is_err());
        assert_eq!(browser.folder(&first.folder).unwrap(), home);
        let data = serde_json::to_string(&first).unwrap();
        assert!(
            !data.contains(home.to_str().unwrap())
                && !data.contains(".ssh")
                && !data.contains("protected")
        );
        let token = &first.entries[2].token;
        assert_eq!(
            browser.item(token).unwrap().file().unwrap(),
            home.join("item-000")
        );
        let next = browser.list("~", first.next, None).unwrap();
        assert_eq!(next.entries.len(), 6);
        assert!(
            next.next.is_none()
                && browser.item(token).is_err()
                && browser.folder(&first.folder).is_err()
        );
        for invalid in [
            "~/alias",
            "~/../external",
            "~/protected",
            "~/.ssh",
            "~/./项目",
            "@/",
            extra.to_str().unwrap(),
        ] {
            assert!(browser.list(invalid, None, None).is_err());
        }
        assert_eq!(
            browser
                .list(home.join("项目").to_str().unwrap(), None, None)
                .unwrap()
                .path,
            "~/项目"
        );
        assert_eq!(
            browser.list("", None, Some(extra.clone())).unwrap().path,
            "@/"
        );
        let selected = browser.list("@/", None, None).unwrap();
        assert_eq!(selected.label.as_deref(), Some("external"));
        assert!(
            !serde_json::to_string(&selected)
                .unwrap()
                .contains(base.path().to_str().unwrap())
        );
        assert_eq!(browser.folder(&selected.folder).unwrap(), extra);
    }

    #[test]
    fn new_directories_require_the_same_live_parent_and_a_safe_name() {
        let (_base, mut browser) = fixture();
        let home = browser.home.clone();
        let key = browser.list("~/", None, None).unwrap().folder;
        browser.create_folder(&key, "发布包").unwrap();
        assert_eq!(
            fs::metadata(home.join("发布包")).unwrap().mode() & 0o777,
            0o700
        );
        assert_eq!(
            browser.create_folder(&key, "发布包"),
            Err(super::super::EXISTS)
        );
        for name in ["..", "x/y", ".ssh", "protected", " ", "id_rsa", "db.key"] {
            assert!(browser.create_folder(&key, name).is_err());
        }
        let child = browser.list("~/发布包", None, None).unwrap().folder;
        assert!(browser.create_folder(&key, "expired").is_err());
        fs::rename(home.join("发布包"), home.join("moved")).unwrap();
        fs::create_dir(home.join("发布包")).unwrap();
        assert!(browser.create_folder(&child, "wrong").is_err());
        assert!(!home.join("发布包/wrong").exists());
    }

    #[test]
    fn local_changes_verify_identity_and_never_replace_or_recurse() {
        let (_base, mut browser) = fixture();
        let home = browser.home.clone();
        let file = home.join("报告.log");
        fs::write(&file, b"hello").unwrap();
        let folder = home.join("folder");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("child"), []).unwrap();
        let page = browser.list("~", None, None).unwrap();
        let dir = browser.item(&page.entries[0].token).unwrap();
        let item = browser.item(&page.entries[1].token).unwrap();
        assert!(dir.change(None).is_err());
        assert!(dir.file().is_err());
        assert_eq!(item.change(Some("../outside")), Err("invalid_filename"));
        assert_eq!(item.change(Some("folder")), Err("destination_exists"));
        let copy = Preview::local(&item).unwrap();
        assert_eq!(copy.path.extension().unwrap(), "txt");
        assert_eq!(fs::read(&copy.path).unwrap(), b"hello");
        assert_ne!(copy.path, file);
        let tmp = copy.path.clone();
        drop(copy);
        assert!(!tmp.exists());
        item.change(Some("new.txt")).unwrap();
        assert!(item.change(None).is_err());
        let page = browser.list("~", None, None).unwrap();
        let renamed = browser.item(&page.entries[1].token).unwrap();
        fs::write(home.join("new.txt"), b"updated").unwrap();
        assert_eq!(renamed.change(None), Err(STALE));
        let page = browser.list("~", None, None).unwrap();
        browser
            .item(&page.entries[1].token)
            .unwrap()
            .change(None)
            .unwrap();
        assert!(!home.join("new.txt").exists());
        assert!(folder.join("child").exists());
    }
}
