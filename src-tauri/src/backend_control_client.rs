use std::sync::Arc;
use std::time::Duration;

use tauri::Manager;

use crate::backend_sidecar::BackendState;
use crate::control_http_client::{
    post_json_control_request_with_options, CancelProbe, ControlRequestError,
    ControlRequestOptions, HttpControlEndpoint,
};

const ACTION_INVOKE_CAPABILITY: &str = "invokeCapability";
const ACTION_QUERY_CAPABILITY_OPTIONS: &str = "queryCapabilityOptions";
const BACKEND_CONTROL_PATH: &str = "/control";

/// 执行面读取截止时间相对透传预算多留的缓冲：
/// 让 Go 后台先产出准确的业务超时错误文案，转发层只在后台失联时兜底断连。
const INVOKE_READ_TIMEOUT_BUFFER: Duration = Duration::from_millis(1500);
/// 选项查询是轻量控制面请求，使用独立短读取超时。
const QUERY_OPTIONS_READ_TIMEOUT: Duration = Duration::from_secs(15);

/// 宿主透传给能力动作的转发策略。
pub(crate) struct CapabilityForwardOptions {
    pub(crate) timeout_ms: Option<u64>,
    pub(crate) is_cancelled: Option<CancelProbe>,
}

pub(crate) fn is_capability_action(action: &str) -> bool {
    matches!(
        action,
        ACTION_INVOKE_CAPABILITY | ACTION_QUERY_CAPABILITY_OPTIONS
    )
}

pub(crate) fn handle_capability_action(
    app: &tauri::AppHandle,
    action: &str,
    value: &serde_json::Value,
    forward: &CapabilityForwardOptions,
) -> Result<serde_json::Value, ControlRequestError> {
    let body = capability_backend_body(action, value).map_err(ControlRequestError::Failed)?;
    let endpoint = backend_http_endpoint(app).map_err(ControlRequestError::Failed)?;
    let options = capability_request_options(action, forward);
    post_json_control_request_with_options(
        &endpoint,
        BACKEND_CONTROL_PATH,
        body,
        &options,
        "AI Once 后台能力请求失败",
    )
}

fn capability_request_options(
    action: &str,
    forward: &CapabilityForwardOptions,
) -> ControlRequestOptions {
    let read_timeout = match action {
        ACTION_INVOKE_CAPABILITY => forward
            .timeout_ms
            .map(|ms| Duration::from_millis(ms) + INVOKE_READ_TIMEOUT_BUFFER),
        _ => Some(
            forward
                .timeout_ms
                .map(Duration::from_millis)
                .unwrap_or(QUERY_OPTIONS_READ_TIMEOUT),
        ),
    };
    ControlRequestOptions {
        read_timeout,
        forward_timeout_ms: forward.timeout_ms,
        is_cancelled: forward.is_cancelled.clone(),
    }
}

fn capability_backend_body(
    action: &str,
    value: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let capability_id = required_json_text(value, "capabilityId")?;
    let config = value
        .get("config")
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));

    match action {
        ACTION_INVOKE_CAPABILITY => Ok(serde_json::json!({
            "action": ACTION_INVOKE_CAPABILITY,
            "capabilityId": capability_id,
            "input": required_json_text(value, "input")?,
            "config": config,
        })),
        ACTION_QUERY_CAPABILITY_OPTIONS => Ok(serde_json::json!({
            "action": ACTION_QUERY_CAPABILITY_OPTIONS,
            "capabilityId": capability_id,
            "optionSource": required_json_text(value, "optionSource")?,
            "config": config,
        })),
        _ => Err(format!("未知能力动作: {action}")),
    }
}

fn required_json_text(value: &serde_json::Value, field: &str) -> Result<String, String> {
    let text = value
        .get(field)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| format!("{field} 不能为空"))?;
    Ok(text.to_string())
}

fn backend_http_endpoint(app: &tauri::AppHandle) -> Result<HttpControlEndpoint, String> {
    let state = app.state::<Arc<BackendState>>().inner().clone();
    let endpoint = tauri::async_runtime::block_on(async move { state.endpoint().await })?;
    let url = endpoint.url.trim().trim_end_matches('/');
    let Some(addr) = url.strip_prefix("ws://") else {
        return Err("AI Once 后台地址不支持 HTTP 转发".to_string());
    };
    Ok(HttpControlEndpoint::new(addr, endpoint.token))
}
