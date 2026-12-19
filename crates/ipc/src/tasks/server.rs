use super::*;
use tokio::{net::UnixListener, task::JoinSet};
pub struct Incoming(UnixStream);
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
    owner_uid: u32,
    handle: impl Fn(u32, Request, Incoming) -> F + Clone + Send + Sync + 'static,
) -> io::Result<()>
where
    F: Future<Output = ()> + Send + 'static,
{
    separate_uid(owner_uid)?;
    tokio::select! {
        result=serve_on(owner_uid,false,handle.clone())=>result,
        result=serve_on(owner_uid,true,handle)=>result,
    }
}

fn desktop_request(request: &Request) -> bool {
    match request {
        Request::Stream { job, .. } | Request::Download { job } => job.request_id == job.scope,
        Request::Get { .. }
        | Request::Fetch { .. }
        | Request::Resume { .. }
        | Request::Cancel { .. } => true,
        _ => false,
    }
}

async fn serve_on<F>(
    owner_uid: u32,
    desktop: bool,
    handle: impl Fn(u32, Request, Incoming) -> F + Clone + Send + Sync + 'static,
) -> io::Result<()>
where
    F: Future<Output = ()> + Send + 'static,
{
    let listener = UnixListener::bind(name(rustix::process::geteuid().as_raw(), desktop))?;
    let mut clients = JoinSet::new();
    loop {
        tokio::select! {
            Some(_) = clients.join_next(), if !clients.is_empty()=>{}
            incoming=listener.accept(), if clients.len()<16=>{
                let (mut stream,_)=incoming?;
                let Ok(credentials)=stream.peer_cred() else{continue};
                let uid=credentials.uid();
                if (uid==owner_uid)!=desktop || separate_uid(uid).is_err(){continue;}
                let handler=handle.clone();
                clients.spawn(async move{
                    let Ok(Ok(request))=timeout(DEADLINE,receive::<Request>(&mut stream)).await else{return};
                    if request.body_len().is_none() || (desktop && !desktop_request(&request)){return;}
                    let _=timeout(STREAM_LIMIT,handler(uid,request,Incoming(stream))).await;
                });
            }
        }
    }
}
