use rmcp::{
    ServiceExt,
    model::{CallToolResult, ContentBlock},
    tool, tool_router,
    transport::stdio,
};

#[derive(Clone)]
struct Server;

#[tool_router(server_handler)]
impl Server {
    #[tool(
        name = "zterminal_status",
        description = "Read the local zterminal service and protocol version."
    )]
    async fn status(&self) -> CallToolResult {
        match zterminal_ipc::status().await {
            Ok(info) => CallToolResult::structured(serde_json::json!(info)),
            Err(_) => {
                CallToolResult::error(vec![ContentBlock::text("zterminald status unavailable")])
            }
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    Server.serve(stdio()).await?.waiting().await?;
    Ok(())
}
