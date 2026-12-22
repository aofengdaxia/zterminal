//! One anonymous encrypted temporary file per admission. A fresh key never
//! leaves this process. Losing the worker requires the original local file.
use ring::{
    aead::{Aad, CHACHA20_POLY1305, LessSafeKey, MAX_TAG_LEN, Nonce, UnboundKey},
    digest::{Context, Digest, SHA256},
    rand::{SecureRandom, SystemRandom},
};
use std::io;
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    sync::{Semaphore, SemaphorePermit},
};
use zeroize::Zeroizing;
use zterminal_ipc::tasks::Incoming;
use zterminal_protocol::tasks::CHUNK;

static SLOTS: Semaphore = Semaphore::const_new(4);

static DOWNLOADS: Semaphore = Semaphore::const_new(4);

pub struct Spool {
    file: File,
    key: LessSafeKey,
    _slot: SemaphorePermit<'static>,
    pub len: usize,
    pub sha256: String,
    offset: usize,
    sealed: usize,
    writing: bool,
}

pub fn hex(digest: Digest) -> String {
    digest.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

fn nonce(offset: usize) -> Nonce {
    let mut n = [0; 12];
    n[4..].copy_from_slice(&(offset as u64).to_be_bytes());
    Nonce::assume_unique_for_key(n)
}

impl Spool {
    pub fn new(len: usize) -> Result<Self, &'static str> {
        Self::allocate(len, &SLOTS)
    }

    pub fn download(len: usize) -> Result<Self, &'static str> {
        Self::allocate(len, &DOWNLOADS)
    }

    fn allocate(len: usize, slots: &'static Semaphore) -> Result<Self, &'static str> {
        let slot = slots.try_acquire().map_err(|_| "busy")?;
        let mut raw = Zeroizing::new([0; 32]);
        SystemRandom::new()
            .fill(&mut *raw)
            .map_err(|_| "spool_unavailable")?;
        let key = UnboundKey::new(&CHACHA20_POLY1305, &*raw).map_err(|_| "spool_unavailable")?;
        let file = File::from_std(tempfile::tempfile().map_err(|_| "spool_unavailable")?);
        Ok(Self {
            file,
            key: LessSafeKey::new(key),
            _slot: slot,
            len,
            sha256: String::new(),
            offset: 0,
            sealed: 0,
            writing: false,
        })
    }

    pub async fn receive(mut self, stream: &mut Incoming) -> Result<Self, &'static str> {
        let mut ctx = Context::new(&SHA256);
        let mut data = Zeroizing::new(Vec::with_capacity(CHUNK + MAX_TAG_LEN));
        for offset in (0..self.len).step_by(CHUNK) {
            data.resize((self.len - offset).min(CHUNK), 0);
            stream
                .read_chunk(&mut data)
                .await
                .map_err(|_| "transfer_interrupted")?;
            ctx.update(&data);
            self.seal(&mut data).await?;
        }
        self.finish(ctx).await
    }

    // Only complete, authenticated chunks can be reused. A cancelled write
    // invalidates the entire partial, so no two writes ever share a nonce.
    pub fn prefix(&self) -> Option<usize> {
        (!self.writing && self.sha256.is_empty()).then_some(self.sealed)
    }

    pub async fn seal(&mut self, block: &mut Vec<u8>) -> Result<(), &'static str> {
        if !self.sha256.is_empty()
            || self.writing
            || self.offset != self.sealed
            || self.offset >= self.len
            || block.len() != (self.len - self.offset).min(CHUNK)
        {
            return Err("invalid_chunk");
        }
        let start = self.offset;
        let end = start + block.len();
        self.writing = true;
        self.key
            .seal_in_place_append_tag(nonce(start), Aad::empty(), block)
            .map_err(|_| "spool_unavailable")?;
        self.file
            .write_all(block)
            .await
            .map_err(|_| "spool_unavailable")?;
        self.sealed = end;
        self.offset = end;
        self.writing = false;
        Ok(())
    }

    pub async fn finish(mut self, ctx: Context) -> Result<Self, &'static str> {
        if self.prefix() != Some(self.len) || self.offset != self.len {
            return Err("invalid_chunk");
        }
        self.file.flush().await.map_err(|_| "spool_unavailable")?;
        self.rewind().await.map_err(|_| "spool_unavailable")?;
        self.sha256 = hex(ctx.finish());
        Ok(self)
    }

    pub async fn rewind(&mut self) -> io::Result<()> {
        self.file.rewind().await?;
        self.offset = 0;
        Ok(())
    }

    pub async fn next(&mut self) -> io::Result<Option<Zeroizing<Vec<u8>>>> {
        if self.offset >= self.sealed {
            return Ok(None);
        }
        let n = (self.len - self.offset).min(CHUNK);
        let mut data = Zeroizing::new(vec![0; n + CHACHA20_POLY1305.tag_len()]);
        self.file.read_exact(&mut data).await?;
        self.key
            .open_in_place(nonce(self.offset), Aad::empty(), &mut data)
            .map_err(|_| io::ErrorKind::InvalidData)?;
        self.offset += n;
        data.truncate(n);
        Ok(Some(data))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_partial_can_only_append_after_rechecking_complete_chunks() {
        let mut spool = Spool::download(CHUNK + 3).unwrap();
        let start = vec![7; CHUNK];
        let end = vec![1, 2, 3];
        spool.seal(&mut start.clone()).await.unwrap();
        assert_eq!(spool.prefix(), Some(CHUNK));
        spool.rewind().await.unwrap();
        assert_eq!(spool.seal(&mut start.clone()).await, Err("invalid_chunk"));
        assert_eq!(*spool.next().await.unwrap().unwrap(), start);
        assert!(spool.next().await.unwrap().is_none());
        spool.seal(&mut end.clone()).await.unwrap();
        let mut digest = Context::new(&SHA256);
        digest.update(&start);
        digest.update(&end);
        let mut finished = spool.finish(digest).await.unwrap();
        assert_eq!(finished.prefix(), None);
        assert_eq!(*finished.next().await.unwrap().unwrap(), start);
        assert_eq!(*finished.next().await.unwrap().unwrap(), end);
        assert!(finished.next().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn interrupted_write_cannot_be_reused_even_after_rewind() {
        let mut spool = Spool::download(3).unwrap();
        spool.writing = true;
        spool.rewind().await.unwrap();
        assert_eq!(spool.prefix(), None);
        assert_eq!(spool.seal(&mut vec![1, 2, 3]).await, Err("invalid_chunk"));
        assert!(spool.finish(Context::new(&SHA256)).await.is_err());
    }
}
