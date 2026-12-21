//! The file manager never builds a shell command from a file name. SFTP v3
//! operates on a single child of the displayed, canonical directory.
use super::{
    IO, Report, Result, SftpSession, UNSAFE, absent, component, download, local::Item, valid,
    validate,
};
use serde::Deserialize;
use std::{
    fs,
    io::Read,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::PathBuf,
};
use zterminal_protocol::owner::{DirectoryEntry, EntryKind};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Preview {},
    Rename { name: String },
    Delete {},
}

pub fn check_name(name: &str) -> Result<()> {
    if !component(name) || name.trim().is_empty() {
        return Err("invalid_filename");
    }
    Ok(())
}

pub fn child(directory: &str, name: &str) -> Result<String> {
    validate(directory, None)?;
    check_name(name)?;
    let path = format!("{directory}/{name}");
    if !valid(&path) {
        return Err("invalid_filename");
    }
    Ok(path)
}

// Limit Quick Look to data formats. Treat configuration, source code and
// markup as plain text, including files with an executable bit on the server.
fn preview_name(name: &str, size: u64) -> Result<String> {
    if size > 64 * 1024 * 1024 {
        return Err("preview_large");
    }
    let suffix = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    let ext = match suffix.as_str() {
        "pdf" | "jpg" | "jpeg" | "png" | "gif" | "webp" | "heic" | "bmp" | "tif" | "tiff"
        | "mp3" | "mp4" | "mov" | "m4a" | "wav" | "docx" | "xlsx" | "pptx" => &suffix,
        "txt" | "log" | "out" | "md" | "markdown" | "json" | "jsonl" | "toml" | "conf"
        | "config" | "properties" | "ini" | "yaml" | "yml" | "xml" | "html" | "htm" | "csv"
        | "tsv" | "svg" | "sql" | "sh" | "zsh" | "bash" | "fish" | "rs" | "java" | "py" | "js"
        | "jsx" | "ts" | "tsx" | "vue" | "css" | "go" | "php" | "rb" | "c" | "cpp" | "h"
        | "hpp" | "swift" | "dockerfile" | "makefile" | "gitignore" | "readme" | "license"
        | "env" | "hosts" => "txt",
        _ => return Err("preview_format"),
    };
    Ok(format!("预览.{ext}"))
}

pub struct Preview {
    pub directory: tempfile::TempDir,
    pub path: PathBuf,
}

impl Preview {
    fn new(name: &str, size: u64) -> Result<Self> {
        let safe = preview_name(name, size)?;
        let directory = tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()
            .map_err(|_| IO)?;
        let path = directory.path().join(safe);
        Ok(Self { directory, path })
    }
    fn finish(self) -> Result<Self> {
        fs::set_permissions(&self.path, fs::Permissions::from_mode(0o400)).map_err(|_| IO)?;
        Ok(self)
    }

    pub fn local(item: &Item) -> Result<Self> {
        let path = item.file()?;
        let name = path.file_name().and_then(|s| s.to_str()).ok_or(UNSAFE)?;
        let preview = Self::new(name, item.size())?;
        let source = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
            .map_err(|_| IO)?;
        if !source.metadata().map_err(|_| IO)?.is_file() {
            return Err(UNSAFE);
        }
        let mut output = fs::File::create_new(&preview.path).map_err(|_| IO)?;
        if std::io::copy(&mut source.take(item.size() + 1), &mut output).map_err(|_| IO)?
            != item.size()
        {
            return Err(super::SIZE);
        }
        item.file()?;
        preview.finish()
    }
}

pub async fn create_folder(sftp: &SftpSession, directory: &str, name: &str) -> Result<()> {
    let dest = child(directory, name)?;
    if !sftp
        .symlink_metadata(directory)
        .await
        .map_err(|_| "directory_unavailable")?
        .is_dir()
        || sftp.canonicalize(directory).await.map_err(|_| IO)? != directory
    {
        return Err(UNSAFE);
    }
    absent(sftp, &dest).await?;
    sftp.create_dir(dest).await.map_err(|err| match err {
        russh_sftp::client::error::Error::Status(_) => "directory_change_failed",
        _ => "change_unknown",
    })
}

pub async fn remote(
    sftp: &SftpSession,
    directory: &str,
    entry: &DirectoryEntry,
    action: Action,
    report: &Report<'_>,
) -> Result<Option<Preview>> {
    let source = child(directory, &entry.name)?;
    let info = sftp
        .symlink_metadata(source.as_str())
        .await
        .map_err(|_| "entry_changed")?;
    if !(info.is_regular() && matches!(entry.kind, EntryKind::File)
        || info.is_dir() && matches!(entry.kind, EntryKind::Directory))
        || sftp
            .canonicalize(source.as_str())
            .await
            .map_err(|_| IO)?
            .as_bytes()
            != source.as_bytes()
    {
        return Err(UNSAFE);
    }
    if info.mtime != entry.modified || info.size != entry.bytes {
        return Err("entry_changed");
    }
    match action {
        Action::Preview {} => {
            if !info.is_regular() {
                return Err(UNSAFE);
            }
            let size = info.size.ok_or(UNSAFE)?;
            let preview = Preview::new(&entry.name, size)?;
            download(sftp, &source, size, preview.directory.path(), report).await?;
            let original = preview.directory.path().join(&entry.name);
            if original != preview.path {
                fs::rename(original, &preview.path).map_err(|_| IO)?;
            }
            return preview.finish().map(Some);
        }
        Action::Rename { name } => {
            let dest = child(directory, &name)?;
            absent(sftp, &dest).await?;
            sftp.rename(source, dest).await
        }
        Action::Delete {} if info.is_dir() => sftp.remove_dir(source).await,
        Action::Delete {} => sftp.remove_file(source).await,
    }
    .map_err(|err| match err {
        russh_sftp::client::error::Error::Status(_) if info.is_dir() => "directory_change_failed",
        russh_sftp::client::error::Error::Status(_) => IO,
        _ => "change_unknown",
    })?;
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn single_component_names_and_passive_previews_only() {
        for bad in ["", " ", "..", ".", "a/b", "a\u{202e}b", "line\nbreak"] {
            assert!(child("/srv", bad).is_err());
        }
        assert_eq!(child("/srv", "文件 1.txt").unwrap(), "/srv/文件 1.txt");
        assert!(child("/", "name").is_err());
        assert!(preview_name("program.app", 0).is_err());
        assert!(preview_name("large.log", 67108865).is_err());
        assert!(preview_name("script.py", 55).unwrap().ends_with(".txt"));
        assert!(preview_name("Image.PNG", 55).unwrap().ends_with(".png"));
        assert!(serde_json::from_str::<Action>(r#"{"op":"delete","recursive":true}"#).is_err());
    }
}
