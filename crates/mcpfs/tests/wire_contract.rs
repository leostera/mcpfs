use mcpfs::client::{AddServerResponse, McpAuthFlowState, McpAuthStatusResponse, ServerRef};
use serde_json::json;

#[test]
fn server_upsert_and_oauth_status_wire_contract() {
    // 1. ServerUpsertResult pending_auth branch (server is a bare name string)
    let pending: AddServerResponse = serde_json::from_value(json!({
        "status": "pending_auth",
        "server": "stripe",
        "signInUrl": "https://leostera.mcpfs.xyz/auth/mcp/start?flow=abc",
        "flowId": "flow_stripe_1"
    }))
    .expect("pending_auth with server: string must deserialize");
    assert!(pending.needs_sign_in());
    assert!(!pending.needs_oauth_client());
    assert_eq!(pending.server.as_ref().map(ServerRef::name), Some("stripe"));
    assert_eq!(
        pending.clean_sign_in_url(),
        Some("https://leostera.mcpfs.xyz/auth/mcp/start?flow=abc")
    );
    assert_eq!(pending.clean_flow_id(), Some("flow_stripe_1"));

    // 2. ServerUpsertResult needs_client branch (server is a bare name string, signInUrl is null)
    let needs_client: AddServerResponse = serde_json::from_value(json!({
        "status": "needs_client",
        "server": "custom-oauth",
        "signInUrl": null,
        "flowId": "flow_client_2"
    }))
    .expect("needs_client with server: string must deserialize");
    assert!(needs_client.needs_oauth_client());
    assert!(needs_client.needs_sign_in());
    assert_eq!(needs_client.clean_sign_in_url(), None);
    assert_eq!(
        needs_client.server.as_ref().map(ServerRef::name),
        Some("custom-oauth")
    );

    // 3. ServerUpsertResult ready branch (server is a full PublicServerInfo object)
    let ready: AddServerResponse = serde_json::from_value(json!({
        "server": {
            "name": "docs",
            "url": "https://docs.mcp.cloudflare.com/mcp",
            "hasHeaders": false,
            "status": "ready"
        }
    }))
    .expect("ready with PublicServerInfo object must deserialize");
    assert!(!ready.needs_sign_in());
    assert_eq!(ready.server.as_ref().map(ServerRef::name), Some("docs"));
    assert_eq!(
        ready.server.as_ref().and_then(ServerRef::url),
        Some("https://docs.mcp.cloudflare.com/mcp")
    );

    // 4. OAuthFlowStatusResponse branches (server is always a bare name string on the worker)
    let poll_pending: McpAuthStatusResponse = serde_json::from_value(json!({
        "status": "pending",
        "server": "stripe"
    }))
    .expect("pending OAuth status with server: string must deserialize");
    assert_eq!(poll_pending.flow_state, McpAuthFlowState::Pending);
    assert_eq!(
        poll_pending.server.as_ref().map(ServerRef::name),
        Some("stripe")
    );

    let poll_ready: McpAuthStatusResponse = serde_json::from_value(json!({
        "status": "ready",
        "server": "stripe",
        "toolsCount": 18
    }))
    .expect("ready OAuth status with server: string and toolsCount must deserialize");
    assert_eq!(poll_ready.flow_state, McpAuthFlowState::Ready);
    assert_eq!(poll_ready.tools_count, Some(18));
    assert_eq!(poll_ready.server.as_ref().map(ServerRef::name), Some("stripe"));

    let poll_failed: McpAuthStatusResponse = serde_json::from_value(json!({
        "status": "failed",
        "server": "stripe",
        "error": "access_denied"
    }))
    .expect("failed OAuth status with server: string must deserialize");
    assert_eq!(poll_failed.flow_state, McpAuthFlowState::Failed);
    assert_eq!(poll_failed.error_detail(), Some("access_denied"));
}
