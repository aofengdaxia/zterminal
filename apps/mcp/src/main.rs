use rmcp::{
    ServerHandler, ServiceExt,
    handler::server::router::tool::ToolRouter,
    handler::server::wrapper::Parameters,
    model::{CallToolResult, ContentBlock},
    schemars, tool, tool_handler, tool_router,
    transport::stdio,
};
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
mod tasks;

#[derive(Clone)]
struct Server {
    hosts: std::sync::Arc<zterminal_ipc::HostClient>,
    tool_router: ToolRouter<Self>,
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    tasks: Option<zterminal_ipc::tasks::Client>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct NoArguments {}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for Server {}

#[tool_router(router=base_router)]
impl Server {
    #[tool(
        name = "zterminal_list_hosts",
        description = "List visible hosts and scoped permissions. Read-only discovery; no connection or command is performed."
    )]
    async fn list_hosts(&self, _args: Parameters<NoArguments>) -> CallToolResult {
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        if let Some(client) = &self.tasks {
            return tasks::reply(
                client,
                client
                    .call(zterminal_protocol::tasks::Request::List {})
                    .await,
            );
        }
        match self.hosts.list().await {
            Ok(info) => CallToolResult::structured(serde_json::json!(info)),
            Err(err) => CallToolResult::error(vec![ContentBlock::text(err.code())]),
        }
    }

    #[tool(
        name = "zterminal_status",
        description = "Read the selected zterminal service, paired executor name if remote, and protocol version."
    )]
    async fn status(&self) -> CallToolResult {
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        if let Some(client) = &self.tasks {
            return tasks::reply(
                client,
                client
                    .call(zterminal_protocol::tasks::Request::Status {})
                    .await,
            );
        }
        match zterminal_ipc::status().await {
            Ok(info) => CallToolResult::structured(serde_json::json!(info)),
            Err(_) => {
                CallToolResult::error(vec![ContentBlock::text("zterminald status unavailable")])
            }
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn task_client() -> std::io::Result<Option<zterminal_ipc::tasks::Client>> {
    let mut client = zterminal_ipc::tasks::Client::configured()?;
    if let Some(files) = std::env::var_os("ZTERMINAL_MCP_FILES") {
        let invalid = || std::io::Error::from(std::io::ErrorKind::InvalidInput);
        client.as_mut().ok_or_else(invalid)?.use_inbox(
            &std::env::home_dir().ok_or_else(invalid)?,
            files.to_str().ok_or_else(invalid)?,
        )?;
    }
    Ok(client)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let hosts = zterminal_ipc::HostClient::from_launcher()?.into();
    let tool_router = Server::base_router();
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    let tasks = task_client()?;
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    let tool_router = if let Some(client) = &tasks {
        let mut extra = Server::task_router();
        if !client.downloads_enabled() {
            extra.remove_route("zterminal_download");
            extra.remove_route("zterminal_resume_download");
            extra.remove_route("zterminal_fetch");
        }
        if !client.uploads_enabled() {
            extra.remove_route("zterminal_upload");
            extra.remove_route("zterminal_deliver");
            extra.remove_route("zterminal_resume");
        }
        tool_router + extra
    } else {
        tool_router
    };
    run(Server {
        hosts,
        tool_router,
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        tasks,
    })
}

#[tokio::main(flavor = "current_thread")]
async fn run(server: Server) -> Result<(), Box<dyn std::error::Error>> {
    server.serve(stdio()).await?.waiting().await?;
    Ok(())
}
