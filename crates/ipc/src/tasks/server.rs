use super::*;
use crate::service::Service;
use tokio::task::JoinSet;
pub struct Incoming(Stream);
impl Incoming {
    pub async fn file(&mut self, bytes: usize, sha256: String) -> io::Result<()> {
        timeout(DEADLINE, send(&mut self.0, &Reply::File { bytes, sha256 })).await?
    }
    pub async fn write_chunk(&mut self, data: &[u8]) -> io::Result<()> {
        timeout(DEADLINE, self.0.write_all(data)).await?
    }
    pub async fn ready(&mut self) -> io::Result<()> {
        send(&mut self.0, &Reply::Ready {}).await
    }
    pub async fn read_chunk(&mut self, buf: &mut [u8]) -> io::Result<()> {
        timeout(DEADLINE, self.0.read_exact(buf)).await??;
        Ok(())
    }
    pub async fn reply(mut self, reply: &Reply) -> io::Result<()> {
        timeout(DEADLINE, send(&mut self.0, reply)).await?
    }
}

pub async fn serve<F>(
    service: &Service,
    handle: impl Fn(u32, Request, Incoming) -> F + Clone + Send + Sync + 'static,
) -> io::Result<()>
where
    F: Future<Output = ()> + Send + 'static,
{
    tokio::select! {
        result=serve_on(service,false,handle.clone())=>result,
        result=serve_on(service,true,handle)=>result,
    }
}

fn desktop_request(request: &Request) -> bool {
    match request {
        Request::Stream { job, .. } | Request::Download { job } => job.request_id == job.scope,
        Request::Get { .. }
        | Request::Fetch { .. }
        | Request::ResumeDownload { .. }
        | Request::Resume { .. }
        | Request::Cancel { .. } => true,
        _ => false,
    }
}

async fn serve_on<F>(
    service: &Service,
    desktop: bool,
    handle: impl Fn(u32, Request, Incoming) -> F + Clone + Send + Sync + 'static,
) -> io::Result<()>
where
    F: Future<Output = ()> + Send + 'static,
{
    let channel = if desktop {
        Channel::Files
    } else {
        Channel::Tasks
    };
    let listener = service.bind(channel)?;
    let mut clients = JoinSet::new();
    loop {
        let Some((mut stream, uid)) = listener.accept().await? else {
            continue;
        };
        while clients.try_join_next().is_some() {}
        if clients.len() >= 16 {
            continue;
        }
        let handler = handle.clone();
        clients.spawn(async move {
            let Ok(Ok(request)) = timeout(DEADLINE, receive::<Request>(&mut stream)).await else {
                return;
            };
            if request.body_len().is_none() || (desktop && !desktop_request(&request)) {
                return;
            }
            let _ = timeout(STREAM_LIMIT, handler(uid, request, Incoming(stream))).await;
        });
    }
}
