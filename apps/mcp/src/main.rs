use rmcp::{
    ServerHandler, ServiceExt,
    handler::server::router::tool::ToolRouter,
    handler::server::wrapper::Parameters,
    model::{CallToolResult, ContentBlock},
    schemars, tool, tool_handler, tool_router,
    transport::stdio,
};
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
mod personal;
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
mod tasks;

#[derive(Clone)]
struct Server {
    hosts: std::sync::Arc<zterminal_ipc::HostClient>,
    tool_router: ToolRouter<Self>,
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    tasks: Option<zterminal_ipc::tasks::Client>,
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    personal: Option<personal::Adapter>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct NoArguments {}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
const STATUS_URI: &str = "zterminal://status";

#[tool_handler(router = self.tool_router)]
impl ServerHandler for Server {
    // Initialize stdio even when the vault is temporarily locked. The IDE
    // can still diagnose a failed helper, and refreshing tools re-reads the
    // live grants. Native authorization is always repeated on invocation.
    async fn list_tools(
        &self,
        request: Option<rmcp::model::PaginatedRequestParams>,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::ListToolsResult, rmcp::ErrorData> {
        use rmcp::model::{CacheScope, ListToolsResult, ProtocolVersion, ResultType};
        rmcp::handler::server::common::reject_cursor(request.as_ref())?;
        let hints = context
            .protocol_version()
            .is_some_and(|v| v >= ProtocolVersion::V_2026_07_28);
        let mut tools = self.tool_router.list_all();
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        if let Some(adapter) = &self.personal {
            let capabilities = adapter.status().await.unwrap_or_default();
            tools.retain(|tool| match tool.name.as_ref() {
                "zterminal_exec" => capabilities["exec"] == true,
                "zterminal_upload" => capabilities["upload"] == true,
                "zterminal_download" => capabilities["download"] == true,
                _ => true,
            });
        }
        Ok(ListToolsResult {
            result_type: Some(ResultType::COMPLETE),
            tools,
            meta: None,
            next_cursor: None,
            ttl_ms: hints.then_some(0),
            cache_scope: hints.then_some(CacheScope::Private),
        })
    }

    // Some clients first discover resources, not tools. Expose precisely
    // one live, aggregate readiness report with no host names or identifiers.
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    async fn list_resources(
        &self,
        request: Option<rmcp::model::PaginatedRequestParams>,
        _context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::ListResourcesResult, rmcp::ErrorData> {
        use rmcp::model::{ListResourcesResult, Resource};
        if self.personal.is_none() {
            return Err(rmcp::ErrorData::method_not_found::<
                rmcp::model::ListResourcesRequestMethod,
            >());
        }
        rmcp::handler::server::common::reject_cursor(request.as_ref())?;
        Ok(ListResourcesResult::with_all_items(vec![
            Resource::new(STATUS_URI, "zterminal_status")
                .with_mime_type("application/json")
                .with_description("Current personal MCP registration and visible host count. Read-only, no SSH login.")
        ]))
    }

    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    async fn read_resource(
        &self,
        request: rmcp::model::ReadResourceRequestParams,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::ReadResourceResponse, rmcp::ErrorData> {
        use rmcp::model::{CacheScope, ProtocolVersion, ReadResourceResult, ResourceContents};
        let Some(adapter) = &self.personal else {
            return Err(rmcp::ErrorData::method_not_found::<
                rmcp::model::ReadResourceRequestMethod,
            >());
        };
        if request.uri != STATUS_URI {
            return Err(rmcp::ErrorData::resource_not_found(
                "Unknown zterminal resource",
                None,
            ));
        }
        let data = adapter
            .status()
            .await
            .map_err(|_| rmcp::ErrorData::internal_error(personal::HELPER_ERROR, None))?;
        let mut report = ReadResourceResult::new(vec![
            ResourceContents::text(data.to_string(), STATUS_URI).with_mime_type("application/json"),
        ]);
        if context
            .protocol_version()
            .is_some_and(|v| v >= ProtocolVersion::V_2026_07_28)
        {
            report = report.with_ttl_ms(0).with_cache_scope(CacheScope::Private);
        }
        Ok(report.into())
    }

    fn get_info(&self) -> rmcp::model::ServerConfig {
        let builder = rmcp::model::ServerCapabilities::builder().enable_tools();
        let implementation = rmcp::model::Implementation::from_build_env();
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        if self.personal.is_some() {
            return rmcp::model::ServerConfig::new(builder.enable_resources().build())
                .with_server_info(implementation)
                .with_instructions(
                    "Use zterminal_status or zterminal://status to check personal MCP registration and zterminal_list_hosts for saved SSH targets. Zero hosts or target_checked=false does not indicate a failed MCP connection. Report state and message. Only a requested zterminal_connect or zterminal_check verifies SSH. Never request login secrets.",
                );
        }
        rmcp::model::ServerConfig::new(builder.build()).with_server_info(implementation)
    }
}

#[tool_router(router=base_router)]
impl Server {
    #[tool(
        name = "zterminal_list_hosts",
        description = "List visible hosts and scoped permissions without connecting. If empty, check zterminal_status for the reason.",
        annotations(read_only_hint = true)
    )]
    async fn list_hosts(&self, _args: Parameters<NoArguments>) -> CallToolResult {
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        if let Some(adapter) = &self.personal {
            return adapter
                .call(zterminal_protocol::desktop::Operation::List {})
                .await;
        }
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
        description = "Check zterminal readiness first. Personal mode reports MCP registration, visible host count and next steps without an SSH login. target_checked=false means untested. Managed mode reports service status.",
        annotations(read_only_hint = true)
    )]
    async fn status(&self) -> CallToolResult {
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        if let Some(adapter) = &self.personal {
            return adapter
                .call(zterminal_protocol::desktop::Operation::Status {})
                .await;
        }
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
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    let personal = personal::Adapter::configured()?;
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
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        personal,
    })
}

#[tokio::main(flavor = "current_thread")]
async fn run(server: Server) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    let server = if server.personal.is_some() {
        Server {
            tool_router: Server::base_router() + Server::personal_router(),
            ..server
        }
    } else {
        server
    };
    server.serve(stdio()).await?.waiting().await?;
    Ok(())
}
