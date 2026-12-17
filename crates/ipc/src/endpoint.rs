use interprocess::local_socket::Name;
use std::{env, io, path::PathBuf};

fn runtime_dir() -> io::Result<PathBuf> {
    let dir = env::var_os("ZTERMINAL_RUNTIME_DIR")
        .map(PathBuf::from)
        .or_else(|| env::home_dir().map(|home| home.join(".zterminal")))
        .filter(|dir| dir.is_absolute());
    dir.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected absolute runtime directory",
        )
    })
}

#[cfg(unix)]
pub fn name(listen: bool) -> io::Result<Name<'static>> {
    use interprocess::local_socket::{GenericFilePath, ToFsName};
    use std::{
        fs,
        os::unix::fs::{DirBuilderExt, MetadataExt},
    };

    let dir = runtime_dir()?;
    if listen
        && let Err(err) = fs::DirBuilder::new().mode(0o700).create(&dir)
        && err.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(err);
    }

    let meta = fs::symlink_metadata(&dir)?;
    if !meta.is_dir()
        || meta.uid() != rustix::process::geteuid().as_raw()
        || meta.mode() & 0o077 != 0
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "expected a private runtime directory owned by this user",
        ));
    }
    dir.join("service.sock").to_fs_name::<GenericFilePath>()
}

#[cfg(windows)]
pub fn name(_listen: bool) -> io::Result<Name<'static>> {
    use interprocess::local_socket::{GenericNamespaced, ToNsName};
    use std::hash::{DefaultHasher, Hash, Hasher};

    // Namespace separation only. A pipe name does not authenticate its peer.
    let mut hash = DefaultHasher::new();
    runtime_dir()?.hash(&mut hash);
    format!("zterminal-{:016x}", hash.finish()).to_ns_name::<GenericNamespaced>()
}
