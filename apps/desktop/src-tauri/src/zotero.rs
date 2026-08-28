use crate::{
    database::Database,
    error::{AppError, AppResult},
    time::unix_time_ms,
};
use reqwest::{
    header::{HeaderMap, ACCEPT, CONTENT_TYPE, ETAG},
    redirect::Policy,
    Client, Url,
};
use serde::{Deserialize, Serialize};
use std::time::Duration;

const LOCAL_API_BASE: &str = "http://127.0.0.1:23119/api/";
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const SERVER_ID_HEADER: &str = "zotero-server-id";
const API_VERSION_HEADER: &str = "zotero-api-version";

#[derive(Clone)]
pub struct ZoteroLocalClient {
    client: Client,
    base: Url,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroProbe {
    api_version: u32,
    server_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroAttachmentRequest {
    pub limit: u16,
    pub prefer_cache: bool,
    pub server_id: Option<String>,
    pub start: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ZoteroAttachment {
    pub data: ZoteroAttachmentData,
    pub key: String,
    pub version: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroAttachmentData {
    pub content_type: Option<String>,
    pub filename: Option<String>,
    pub item_type: Option<String>,
    pub link_mode: Option<String>,
    pub parent_item: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroAttachmentPage {
    attachments: Vec<ZoteroAttachment>,
    fetched_at_ms: i64,
    from_cache: bool,
    server_changed: bool,
    server_id: String,
}

struct LiveJson {
    api_version: u32,
    body: Vec<u8>,
    etag: Option<String>,
    server_id: String,
}

impl ZoteroLocalClient {
    pub fn new() -> AppResult<Self> {
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(15))
            .redirect(Policy::none())
            .user_agent("Zotero-Figure-Review/0.1 (read-only Local API client)")
            .build()?;
        let base = Url::parse(LOCAL_API_BASE)
            .map_err(|_| AppError::InvalidInput("Zotero Local API 地址无效"))?;
        Ok(Self { client, base })
    }

    pub async fn probe(&self) -> AppResult<ZoteroProbe> {
        let url = self.items_url(0, 1)?;
        let response = self.get_json(url).await?;
        let _: serde_json::Value = serde_json::from_slice(&response.body)
            .map_err(|_| AppError::ZoteroResponse)?;
        Ok(ZoteroProbe {
            api_version: response.api_version,
            server_id: response.server_id,
        })
    }

    pub async fn list_attachments(
        &self,
        database: &Database,
        request: ZoteroAttachmentRequest,
    ) -> AppResult<ZoteroAttachmentPage> {
        if request.limit == 0 || request.limit > 100 {
            return Err(AppError::InvalidInput("附件分页大小必须为 1–100"));
        }
        if let Some(server_id) = request.server_id.as_deref() {
            validate_server_id(server_id)?;
        }
        let cache_key = format!("attachments:{}:{}", request.start, request.limit);
        if request.prefer_cache {
            let server_id = request
                .server_id
                .as_deref()
                .ok_or(AppError::InvalidInput("读取缓存时必须指定 Zotero-Server-ID"))?;
            if let Some(cached) = database.get_zotero_cache(server_id, &cache_key)? {
                let attachments: Vec<ZoteroAttachment> =
                    serde_json::from_str(&cached.response_json)
                        .map_err(|_| AppError::ZoteroResponse)?;
                validate_attachments(&attachments)?;
                let _cached_etag = cached.etag;
                return Ok(ZoteroAttachmentPage {
                    attachments,
                    fetched_at_ms: cached.fetched_at_ms,
                    from_cache: true,
                    server_changed: false,
                    server_id: server_id.to_owned(),
                });
            }
        }

        let url = self.items_url(request.start, request.limit)?;
        let live = self.get_json(url).await?;
        let attachments: Vec<ZoteroAttachment> = serde_json::from_slice(&live.body)
            .map_err(|_| AppError::ZoteroResponse)?;
        validate_attachments(&attachments)?;
        let fetched_at_ms = unix_time_ms()?;
        let sanitized = serde_json::to_string(&attachments)
            .map_err(|_| AppError::ZoteroResponse)?;
        database.put_zotero_cache(
            &live.server_id,
            &cache_key,
            &sanitized,
            live.etag.as_deref(),
            fetched_at_ms,
        )?;
        Ok(ZoteroAttachmentPage {
            attachments,
            fetched_at_ms,
            from_cache: false,
            server_changed: request
                .server_id
                .as_deref()
                .is_some_and(|value| value != live.server_id.as_str()),
            server_id: live.server_id,
        })
    }

    fn items_url(&self, start: u32, limit: u16) -> AppResult<Url> {
        let mut url = self
            .base
            .join("users/0/items")
            .map_err(|_| AppError::InvalidInput("Zotero Local API 路径无效"))?;
        url.query_pairs_mut()
            .append_pair("itemType", "attachment")
            .append_pair("format", "json")
            .append_pair("start", &start.to_string())
            .append_pair("limit", &limit.to_string());
        Ok(url)
    }

    async fn get_json(&self, url: Url) -> AppResult<LiveJson> {
        if url.scheme() != "http"
            || url.host_str() != Some("127.0.0.1")
            || url.port_or_known_default() != Some(23119)
        {
            return Err(AppError::InvalidInput("只允许访问 loopback Zotero Local API"));
        }
        let mut response = self
            .client
            .get(url)
            .header(ACCEPT, "application/json")
            .header("Zotero-API-Version", "3")
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(AppError::ZoteroStatus(response.status().as_u16()));
        }
        let headers = response.headers().clone();
        validate_json_content_type(&headers)?;
        let server_id = required_header(&headers, SERVER_ID_HEADER, 200)?;
        validate_server_id(&server_id)?;
        let api_version = required_header(&headers, API_VERSION_HEADER, 8)?
            .parse::<u32>()
            .map_err(|_| AppError::ZoteroResponse)?;
        let etag = optional_header(&headers, ETAG.as_str(), 512)?;
        if response
            .content_length()
            .is_some_and(|length| length > MAX_RESPONSE_BYTES as u64)
        {
            return Err(AppError::ZoteroResponse);
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            if body.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
                return Err(AppError::ZoteroResponse);
            }
            body.extend_from_slice(&chunk);
        }
        Ok(LiveJson {
            api_version,
            body,
            etag,
            server_id,
        })
    }
}

fn validate_json_content_type(headers: &HeaderMap) -> AppResult<()> {
    let content_type = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if content_type
        .split(';')
        .next()
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"))
    {
        Ok(())
    } else {
        Err(AppError::ZoteroResponse)
    }
}

fn required_header(headers: &HeaderMap, name: &str, maximum: usize) -> AppResult<String> {
    optional_header(headers, name, maximum)?.ok_or(AppError::ZoteroResponse)
}

fn optional_header(
    headers: &HeaderMap,
    name: &str,
    maximum: usize,
) -> AppResult<Option<String>> {
    let Some(value) = headers.get(name) else {
        return Ok(None);
    };
    let value = value.to_str().map_err(|_| AppError::ZoteroResponse)?;
    if value.is_empty() || value.len() > maximum || value.chars().any(char::is_control) {
        return Err(AppError::ZoteroResponse);
    }
    Ok(Some(value.to_owned()))
}

fn validate_server_id(value: &str) -> AppResult<()> {
    let valid = !value.is_empty()
        && value.len() <= 200
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'));
    if valid {
        Ok(())
    } else {
        Err(AppError::ZoteroResponse)
    }
}

fn validate_attachments(attachments: &[ZoteroAttachment]) -> AppResult<()> {
    if attachments.len() > 100
        || attachments.iter().any(|item| {
            item.key.is_empty()
                || item.key.len() > 128
                || item.data.item_type.as_deref() != Some("attachment")
        })
    {
        return Err(AppError::ZoteroResponse);
    }
    Ok(())
}
