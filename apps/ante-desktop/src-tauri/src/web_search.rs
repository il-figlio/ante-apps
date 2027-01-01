//! Web search and page fetching for agents, through hosted providers.
//!
//! Every provider implements [`SearchProvider`]: `search` turns a query into
//! ranked links with short excerpts, and `fetch` turns URLs into page text. The
//! app-action layer (`web.search`, `web.fetch`, `web.providers`) calls the
//! commands here, so any agent with app access, swarms included, reaches every
//! provider through one shape. Add a provider by implementing the trait and
//! listing it in [`PROVIDERS`].
//!
//! API keys live only in the login keychain, one generic-password item per
//! provider. No command returns a key: the web side learns only whether one is
//! set.
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::WebviewWindow;

const KEYCHAIN_SERVICE: &str = crate::desktop_compatibility::SEARCH_SERVICE;
const HTTP_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_KEY_LEN: usize = 512;
const MAX_RESULTS: u32 = 20;
const MAX_URLS: usize = 10;
const DEFAULT_RESULTS: u32 = 8;
/// Upper bound on page text per result, so one fetch cannot flood a context.
const DEFAULT_PAGE_CHARS: usize = 20_000;
const MAX_PAGE_CHARS: usize = 100_000;
const EXCERPT_CHARS: usize = 1_500;

#[derive(Debug, Clone, Default)]
pub struct SearchRequest {
    pub query: String,
    /// What the agent is trying to learn; providers that rank by intent use it.
    pub objective: Option<String>,
    pub limit: u32,
    pub include_domains: Vec<String>,
    pub exclude_domains: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct FetchRequest {
    pub urls: Vec<String>,
    pub objective: Option<String>,
    pub max_chars: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub url: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published: Option<String>,
    pub excerpt: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchedPage {
    pub url: String,
    pub title: String,
    pub text: String,
    /// True when `text` was cut at the request's `maxChars`.
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// One HTTP POST with a JSON body, so tests can stand in for the network.
pub trait Http {
    fn post_json(
        &self,
        url: &str,
        headers: &[(&str, String)],
        body: &Value,
    ) -> Result<Value, HttpError>;
}

#[derive(Debug)]
pub enum HttpError {
    Status(u16, String),
    Transport,
}

pub trait SearchProvider: Sync {
    fn id(&self) -> &'static str;
    fn label(&self) -> &'static str;
    fn search(
        &self,
        http: &dyn Http,
        key: &str,
        request: &SearchRequest,
    ) -> Result<Vec<SearchHit>, String>;
    fn fetch(
        &self,
        http: &dyn Http,
        key: &str,
        request: &FetchRequest,
    ) -> Result<Vec<FetchedPage>, String>;
}

/// In the order the app picks from when the caller names no provider.
pub static PROVIDERS: [&dyn SearchProvider; 3] = [&Parallel, &Exa, &Firecrawl];

fn provider(id: &str) -> Result<&'static dyn SearchProvider, String> {
    PROVIDERS
        .iter()
        .copied()
        .find(|p| p.id() == id)
        .ok_or_else(|| {
            format!(
                "Unknown web search provider {id:?}; use one of {}",
                provider_ids()
            )
        })
}

fn provider_ids() -> String {
    PROVIDERS
        .iter()
        .map(|p| p.id())
        .collect::<Vec<_>>()
        .join(", ")
}

// ---------------------------------------------------------------- Parallel

/// Parallel (parallel.ai): search ranked by an objective, with excerpts
/// chosen for that objective, and an extract endpoint for page text.
pub struct Parallel;

const PARALLEL_API: &str = "https://api.parallel.ai/v1";

impl SearchProvider for Parallel {
    fn id(&self) -> &'static str {
        "parallel"
    }
    fn label(&self) -> &'static str {
        "Parallel"
    }

    fn search(
        &self,
        http: &dyn Http,
        key: &str,
        request: &SearchRequest,
    ) -> Result<Vec<SearchHit>, String> {
        let mut advanced = json!({"max_results": request.limit});
        if !request.include_domains.is_empty() || !request.exclude_domains.is_empty() {
            advanced["source_policy"] = json!({
                "include_domains": request.include_domains,
                "exclude_domains": request.exclude_domains,
            });
        }
        let mut body = json!({
            "search_queries": [request.query],
            "max_chars_total": EXCERPT_CHARS * request.limit as usize,
            "advanced_settings": advanced,
        });
        if let Some(objective) = &request.objective {
            body["objective"] = json!(objective);
        }
        let reply = call(
            self,
            http,
            &format!("{PARALLEL_API}/search"),
            &[("x-api-key", key.to_string())],
            &body,
        )?;
        Ok(parallel_hits(&reply, request.limit))
    }

    fn fetch(
        &self,
        http: &dyn Http,
        key: &str,
        request: &FetchRequest,
    ) -> Result<Vec<FetchedPage>, String> {
        let mut body = json!({
            "urls": request.urls,
            "advanced_settings": {"full_content": {"max_chars_per_result": request.max_chars + 1}},
        });
        if let Some(objective) = &request.objective {
            body["objective"] = json!(objective);
        }
        let reply = call(
            self,
            http,
            &format!("{PARALLEL_API}/extract"),
            &[("x-api-key", key.to_string())],
            &body,
        )?;
        Ok(parallel_pages(&reply, request.max_chars))
    }
}

/// Parallel's search answer, from its API or its keyless MCP server (same shape).
fn parallel_hits(reply: &Value, limit: u32) -> Vec<SearchHit> {
    items(reply, "/results")
        .map(|item| SearchHit {
            url: text_at(item, "/url"),
            title: text_at(item, "/title"),
            published: opt_text(item, "/publish_date"),
            excerpt: clip(&joined(item.get("excerpts")), EXCERPT_CHARS).0,
        })
        .filter(|hit| !hit.url.is_empty())
        .take(limit as usize)
        .collect()
}

/// Parallel's extract answer, from its API or its keyless MCP server.
fn parallel_pages(reply: &Value, max_chars: usize) -> Vec<FetchedPage> {
    let mut pages: Vec<FetchedPage> = items(reply, "/results")
        .map(|item| {
            // Full text when the page gave it; the objective's excerpts otherwise.
            let text =
                opt_text(item, "/full_content").unwrap_or_else(|| joined(item.get("excerpts")));
            page(
                text_at(item, "/url"),
                text_at(item, "/title"),
                &text,
                max_chars,
            )
        })
        .collect();
    pages.extend(items(reply, "/errors").map(|item| {
        let reason = match (
            opt_text(item, "/error_type"),
            item.get("http_status_code").and_then(Value::as_u64),
        ) {
            (Some(kind), Some(status)) => format!("{kind} (HTTP {status})"),
            (Some(kind), None) => kind,
            _ => "could not be read".into(),
        };
        failed(text_at(item, "/url"), reason)
    }));
    pages
}

// ---------------------------------------------------------------- Exa

/// Exa (exa.ai): embeddings-based search over its own index, good at
/// "pages like this" questions, with page text returned in one call.
pub struct Exa;

const EXA_API: &str = "https://api.exa.ai";

impl SearchProvider for Exa {
    fn id(&self) -> &'static str {
        "exa"
    }
    fn label(&self) -> &'static str {
        "Exa"
    }

    fn search(
        &self,
        http: &dyn Http,
        key: &str,
        request: &SearchRequest,
    ) -> Result<Vec<SearchHit>, String> {
        let mut body = json!({
            "query": request.query,
            "type": "auto",
            "numResults": request.limit,
            "contents": {"highlights": {"maxCharacters": EXCERPT_CHARS}},
        });
        if !request.include_domains.is_empty() {
            body["includeDomains"] = json!(request.include_domains);
        }
        if !request.exclude_domains.is_empty() {
            body["excludeDomains"] = json!(request.exclude_domains);
        }
        let reply = call(
            self,
            http,
            &format!("{EXA_API}/search"),
            &[("x-api-key", key.to_string())],
            &body,
        )?;
        Ok(items(&reply, "/results")
            .map(|item| {
                let highlights = joined(item.get("highlights"));
                let excerpt = if highlights.is_empty() {
                    text_at(item, "/text")
                } else {
                    highlights
                };
                SearchHit {
                    url: text_at(item, "/url"),
                    title: text_at(item, "/title"),
                    published: opt_text(item, "/publishedDate"),
                    excerpt: clip(&excerpt, EXCERPT_CHARS).0,
                }
            })
            .filter(|hit| !hit.url.is_empty())
            .take(request.limit as usize)
            .collect())
    }

    fn fetch(
        &self,
        http: &dyn Http,
        key: &str,
        request: &FetchRequest,
    ) -> Result<Vec<FetchedPage>, String> {
        let body = json!({
            "urls": request.urls,
            "text": {"maxCharacters": request.max_chars + 1},
        });
        let reply = call(
            self,
            http,
            &format!("{EXA_API}/contents"),
            &[("x-api-key", key.to_string())],
            &body,
        )?;
        let mut pages: Vec<FetchedPage> = items(&reply, "/results")
            .map(|item| {
                page(
                    text_at(item, "/url"),
                    text_at(item, "/title"),
                    &text_at(item, "/text"),
                    request.max_chars,
                )
            })
            .collect();
        // `statuses` names each URL that failed; successes are already in `results`.
        pages.extend(
            items(&reply, "/statuses")
                .filter(|status| status.get("status").and_then(Value::as_str) == Some("error"))
                .map(|status| {
                    let reason = opt_text(status, "/error/tag")
                        .unwrap_or_else(|| "could not be read".into());
                    failed(text_at(status, "/id"), reason)
                }),
        );
        Ok(pages)
    }
}

// ---------------------------------------------------------------- Firecrawl

/// Firecrawl (firecrawl.dev): renders pages, JavaScript included, into clean
/// Markdown. Best for reading a known page; its search is a plain web search.
pub struct Firecrawl;

const FIRECRAWL_API: &str = "https://api.firecrawl.dev/v2";

impl SearchProvider for Firecrawl {
    fn id(&self) -> &'static str {
        "firecrawl"
    }
    fn label(&self) -> &'static str {
        "Firecrawl"
    }

    fn search(
        &self,
        http: &dyn Http,
        key: &str,
        request: &SearchRequest,
    ) -> Result<Vec<SearchHit>, String> {
        let mut body = json!({"query": request.query, "limit": request.limit, "sources": ["web"]});
        // Firecrawl takes one list or the other; an include list already rules out the rest.
        if !request.include_domains.is_empty() {
            body["includeDomains"] = json!(request.include_domains);
        } else if !request.exclude_domains.is_empty() {
            body["excludeDomains"] = json!(request.exclude_domains);
        }
        let reply = call(
            self,
            http,
            &format!("{FIRECRAWL_API}/search"),
            &bearer(key),
            &body,
        )?;
        Ok(items(&reply, "/data/web")
            .map(|item| SearchHit {
                url: text_at(item, "/url"),
                title: text_at(item, "/title"),
                published: None,
                excerpt: clip(&text_at(item, "/description"), EXCERPT_CHARS).0,
            })
            .filter(|hit| !hit.url.is_empty())
            .take(request.limit as usize)
            .collect())
    }

    fn fetch(
        &self,
        http: &dyn Http,
        key: &str,
        request: &FetchRequest,
    ) -> Result<Vec<FetchedPage>, String> {
        // One scrape per URL; a failed page is reported, not fatal.
        let mut pages = Vec::with_capacity(request.urls.len());
        for url in &request.urls {
            let body = json!({"url": url, "formats": ["markdown"], "onlyMainContent": true, "timeout": 45_000});
            match call(
                self,
                http,
                &format!("{FIRECRAWL_API}/scrape"),
                &bearer(key),
                &body,
            ) {
                Ok(reply) => {
                    let data = reply.get("data").cloned().unwrap_or(Value::Null);
                    let resolved =
                        opt_text(&data, "/metadata/sourceURL").unwrap_or_else(|| url.clone());
                    // `metadata.title` may be a list of strings.
                    let title = joined(data.pointer("/metadata/title"))
                        .lines()
                        .next()
                        .unwrap_or_default()
                        .to_string();
                    pages.push(page(
                        resolved,
                        title,
                        &text_at(&data, "/markdown"),
                        request.max_chars,
                    ));
                }
                // A bad key or spent credits fail every URL alike: say so once.
                Err(error) if pages.is_empty() && is_account_error(&error) => return Err(error),
                Err(error) => pages.push(failed(url.clone(), error)),
            }
        }
        Ok(pages)
    }
}

// ---------------------------------------------------------------- shared helpers

fn bearer(key: &str) -> Vec<(&'static str, String)> {
    vec![("Authorization", format!("Bearer {key}"))]
}

fn call(
    provider: &dyn SearchProvider,
    http: &dyn Http,
    url: &str,
    headers: &[(&str, String)],
    body: &Value,
) -> Result<Value, String> {
    let label = provider.label();
    http.post_json(url, headers, body)
        .map_err(|error| match error {
            HttpError::Status(401 | 403, _) => format!("{label} rejected the API key"),
            HttpError::Status(402, _) => format!("{label} reports the account is out of credits"),
            HttpError::Status(429, _) => {
                format!("{label} is rate limiting requests; try again shortly")
            }
            HttpError::Status(status, body) => {
                format!("{label} returned HTTP {status}{}", detail(&body, headers))
            }
            HttpError::Transport => format!("Could not reach {label}"),
        })
}

/// Only redact provider text, not our own error labels (keys can be one character).
fn redact(mut message: String, headers: &[(&str, String)]) -> String {
    for (_, value) in headers {
        let secret = value.strip_prefix("Bearer ").unwrap_or(value);
        if !secret.is_empty() {
            message = message.replace(secret, "[redacted]");
        }
    }
    message
}

fn is_account_error(message: &str) -> bool {
    message.contains("rejected the API key") || message.contains("out of credits")
}

/// A short reason from an error body, never the request (which holds no key,
/// but may hold the user's query).
fn detail(body: &str, headers: &[(&str, String)]) -> String {
    let parsed: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let message = ["/error/message", "/error", "/message", "/detail"]
        .iter()
        .find_map(|path| {
            parsed
                .pointer(path)
                .and_then(Value::as_str)
                .map(str::to_string)
        });
    match message {
        Some(message) if !message.trim().is_empty() => {
            // Clipping first could expose the prefix of a key spanning the boundary.
            let safe = redact(message, headers);
            format!(": {}", clip(safe.trim(), 300).0)
        }
        _ => String::new(),
    }
}

fn items<'a>(reply: &'a Value, path: &str) -> impl Iterator<Item = &'a Value> {
    reply
        .pointer(path)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

fn text_at(value: &Value, path: &str) -> String {
    opt_text(value, path).unwrap_or_default()
}

fn opt_text(value: &Value, path: &str) -> Option<String> {
    value
        .pointer(path)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

/// A list of strings as one passage, or one string as itself.
fn joined(value: Option<&Value>) -> String {
    match value {
        Some(Value::Array(list)) => list
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n…\n"),
        Some(Value::String(text)) => text.trim().to_string(),
        _ => String::new(),
    }
}

/// Cuts `text` at `max` characters (not bytes), reporting whether it did.
fn clip(text: &str, max: usize) -> (String, bool) {
    match text.char_indices().nth(max) {
        Some((cut, _)) => (text[..cut].to_string(), true),
        None => (text.to_string(), false),
    }
}

fn page(url: String, title: String, text: &str, max_chars: usize) -> FetchedPage {
    let (text, truncated) = clip(text, max_chars);
    let error = text
        .trim()
        .is_empty()
        .then(|| "no readable text".to_string());
    FetchedPage {
        url,
        title,
        text,
        truncated,
        error,
    }
}

fn failed(url: String, reason: String) -> FetchedPage {
    FetchedPage {
        url,
        title: String::new(),
        text: String::new(),
        truncated: false,
        error: Some(reason),
    }
}

// ---------------------------------------------------------------- input checks

fn checked_search(
    query: &str,
    objective: Option<String>,
    limit: Option<u32>,
    include: Vec<String>,
    exclude: Vec<String>,
) -> Result<SearchRequest, String> {
    let query = query.trim();
    if query.is_empty() || query.chars().count() > 1_000 {
        return Err("query must be 1-1000 characters".into());
    }
    let limit = limit.unwrap_or(DEFAULT_RESULTS);
    if !(1..=MAX_RESULTS).contains(&limit) {
        return Err(format!("limit must be from 1 to {MAX_RESULTS}"));
    }
    let objective = objective
        .map(|o| o.trim().to_string())
        .filter(|o| !o.is_empty());
    if objective
        .as_ref()
        .is_some_and(|o| o.chars().count() > 2_000)
    {
        return Err("objective must be under 2000 characters".into());
    }
    Ok(SearchRequest {
        query: query.to_string(),
        objective,
        limit,
        include_domains: domains(include)?,
        exclude_domains: domains(exclude)?,
    })
}

fn domains(list: Vec<String>) -> Result<Vec<String>, String> {
    list.into_iter()
        .map(|raw| {
            let domain = raw
                .trim()
                .trim_start_matches("https://")
                .trim_start_matches("http://")
                .trim_end_matches('/')
                .to_ascii_lowercase();
            let valid = !domain.is_empty()
                && domain.len() <= 253
                && domain.contains('.')
                && domain
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
            if valid {
                Ok(domain)
            } else {
                Err(format!("{raw:?} is not a domain such as example.com"))
            }
        })
        .collect()
}

fn checked_fetch(
    urls: Vec<String>,
    objective: Option<String>,
    max_chars: Option<usize>,
) -> Result<FetchRequest, String> {
    if urls.is_empty() || urls.len() > MAX_URLS {
        return Err(format!("urls must list 1 to {MAX_URLS} addresses"));
    }
    let urls = urls
        .into_iter()
        .map(|raw| {
            let parsed =
                url::Url::parse(raw.trim()).map_err(|_| format!("{raw:?} is not a URL"))?;
            if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
                return Err(format!("{raw:?} must be an http or https URL"));
            }
            Ok(parsed.to_string())
        })
        .collect::<Result<Vec<_>, String>>()?;
    let max_chars = max_chars.unwrap_or(DEFAULT_PAGE_CHARS);
    if !(500..=MAX_PAGE_CHARS).contains(&max_chars) {
        return Err(format!("maxChars must be from 500 to {MAX_PAGE_CHARS}"));
    }
    let objective = objective
        .map(|o| o.trim().to_string())
        .filter(|o| !o.is_empty());
    Ok(FetchRequest {
        urls,
        objective,
        max_chars,
    })
}

// ---------------------------------------------------------------- keys

fn entry(provider: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, provider)
        .map_err(|_| "The keychain is not available.".to_string())
}

/// The provider's key from the login keychain. Deliberately no environment
/// fallback: agent processes inherit the app's environment, so a key there
/// would be readable by every agent.
fn key_for(provider: &dyn SearchProvider) -> Option<String> {
    entry(provider.id())
        .ok()?
        .get_password()
        .ok()
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
}

fn validate_key(raw: &str) -> Result<String, String> {
    let key = raw.trim();
    if key.is_empty() {
        return Err("Paste the API key first.".into());
    }
    if key.len() > MAX_KEY_LEN || key.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("That does not look like an API key.".into());
    }
    Ok(key.to_string())
}

/// The caller's provider, or the first one with a key.
fn choose(requested: Option<&str>) -> Result<(&'static dyn SearchProvider, String), String> {
    if let Some(id) = requested.map(str::trim).filter(|id| !id.is_empty()) {
        let chosen = provider(id)?;
        let key = key_for(chosen).ok_or_else(|| {
            format!(
                "{} has no API key: Settings \u{203a} Ante agents \u{203a} Web search.",
                chosen.label()
            )
        })?;
        return Ok((chosen, key));
    }
    PROVIDERS
        .iter()
        .find_map(|p| key_for(*p).map(|key| (*p, key)))
        .ok_or_else(|| "No web search provider is set up: add a key in Settings \u{203a} Ante agents \u{203a} Web search.".into())
}

// ---------------------------------------------------------------- keyless fallback

/// One MCP tool call over streamable HTTP, so tests can stand in for the network.
pub trait Mcp {
    /// The `result` of `tools/call`, after the initialize handshake.
    fn call_tool(&self, endpoint: &str, tool: &str, arguments: &Value) -> Result<Value, HttpError>;
}

/// The free, rate-limited MCP servers Parallel and Exa run without an account
/// (the same ones Ante's curated web-search profiles use). Used only when no
/// provider has a key, and never with one: nothing secret is sent.
const PARALLEL_MCP: &str = "https://search.parallel.ai/mcp";
const EXA_MCP: &str = "https://mcp.exa.ai/mcp";
/// In the order tried. Parallel's answer has the same shape as its API.
const KEYLESS: [&str; 2] = ["parallel", "exa"];

fn tool_failure(label: &str, error: HttpError) -> String {
    match error {
        HttpError::Status(429, _) => {
            format!("{label}'s free search is rate limiting; add a key for more")
        }
        HttpError::Status(status, body) => format!(
            "{label}'s free search returned HTTP {status}{}",
            detail(&body, &[])
        ),
        HttpError::Transport => format!("Could not reach {label}'s free search"),
    }
}

/// The tool's structured answer, or its first text block.
fn tool_payload(label: &str, result: Value) -> Result<(Option<Value>, String), String> {
    let text = result
        .pointer("/content/0/text")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if result.get("isError").and_then(Value::as_bool) == Some(true) {
        return Err(format!(
            "{label}'s free search failed: {}",
            clip(text.trim(), 300).0
        ));
    }
    Ok((
        result
            .get("structuredContent")
            .filter(|v| v.is_object())
            .cloned(),
        text,
    ))
}

fn keyless_search(
    mcp: &dyn Mcp,
    id: &str,
    request: &SearchRequest,
) -> Result<Vec<SearchHit>, String> {
    // The free servers take no domain filters; say so rather than ignore them.
    if !request.include_domains.is_empty() || !request.exclude_domains.is_empty() {
        return Err("Domain filters need a provider key: Settings \u{203a} Ante agents \u{203a} Web search.".into());
    }
    let objective = request
        .objective
        .clone()
        .unwrap_or_else(|| request.query.clone());
    if id == "parallel" {
        let arguments = json!({"objective": objective, "search_queries": [request.query]});
        let result = mcp
            .call_tool(PARALLEL_MCP, "web_search", &arguments)
            .map_err(|e| tool_failure("Parallel", e))?;
        let (structured, text) = tool_payload("Parallel", result)?;
        let reply = structured
            .or_else(|| serde_json::from_str(&text).ok())
            .unwrap_or(Value::Null);
        return Ok(parallel_hits(&reply, request.limit));
    }
    let arguments =
        json!({"query": request.query, "objective": objective, "numResults": request.limit});
    let result = mcp
        .call_tool(EXA_MCP, "web_search_exa", &arguments)
        .map_err(|e| tool_failure("Exa", e))?;
    let (_, text) = tool_payload("Exa", result)?;
    Ok(exa_text_hits(&text, request.limit))
}

fn keyless_fetch(
    mcp: &dyn Mcp,
    id: &str,
    request: &FetchRequest,
) -> Result<Vec<FetchedPage>, String> {
    if id == "parallel" {
        let mut arguments = json!({"urls": request.urls, "full_content": true});
        if let Some(objective) = &request.objective {
            arguments["objective"] = json!(objective);
        }
        let result = mcp
            .call_tool(PARALLEL_MCP, "web_fetch", &arguments)
            .map_err(|e| tool_failure("Parallel", e))?;
        let (structured, text) = tool_payload("Parallel", result)?;
        let reply = structured
            .or_else(|| serde_json::from_str(&text).ok())
            .unwrap_or(Value::Null);
        return Ok(parallel_pages(&reply, request.max_chars));
    }
    let arguments = json!({"urls": request.urls, "maxCharacters": request.max_chars + 1});
    let result = mcp
        .call_tool(EXA_MCP, "web_fetch_exa", &arguments)
        .map_err(|e| tool_failure("Exa", e))?;
    let (_, text) = tool_payload("Exa", result)?;
    Ok(exa_text_pages(&text, request.max_chars))
}

/// Exa's free server answers in text: blocks of `Title:`, `URL:`,
/// `Published:`, `Author:` and `Highlights:` lines, split by `---` lines.
fn exa_text_hits(text: &str, limit: u32) -> Vec<SearchHit> {
    text.split("\n---\n")
        .filter_map(|block| {
            let mut hit = SearchHit {
                url: String::new(),
                title: String::new(),
                published: None,
                excerpt: String::new(),
            };
            let mut body = Vec::new();
            let mut in_body = false;
            for line in block.trim().lines() {
                if in_body {
                    body.push(line);
                } else if let Some(v) = line.strip_prefix("Title: ") {
                    hit.title = v.trim().to_string();
                } else if let Some(v) = line.strip_prefix("URL: ") {
                    hit.url = v.trim().to_string();
                } else if let Some(v) = line.strip_prefix("Published: ") {
                    hit.published = Some(v.trim().to_string()).filter(|v| v != "N/A");
                } else if line.starts_with("Highlights:") || line.starts_with("Text:") {
                    in_body = true;
                }
            }
            hit.excerpt = clip(body.join("\n").trim(), EXCERPT_CHARS).0;
            (!hit.url.is_empty()).then_some(hit)
        })
        .take(limit as usize)
        .collect()
}

/// Exa's free fetch: each page starts `# <title>` then `URL: <url>`.
fn exa_text_pages(text: &str, max_chars: usize) -> Vec<FetchedPage> {
    let lines: Vec<&str> = text.lines().collect();
    let starts: Vec<usize> = (0..lines.len())
        .filter(|&i| {
            lines[i].starts_with("# ") && lines.get(i + 1).is_some_and(|n| n.starts_with("URL: "))
        })
        .collect();
    starts
        .iter()
        .enumerate()
        .map(|(n, &start)| {
            let end = starts.get(n + 1).copied().unwrap_or(lines.len());
            let body: Vec<&str> = lines[start + 2..end]
                .iter()
                .copied()
                .filter(|l| !(l.starts_with("[Showing characters") && l.ends_with(']')))
                .collect();
            page(
                lines[start + 1]["URL: ".len()..].trim().to_string(),
                lines[start][2..].trim().to_string(),
                body.join("\n").trim(),
                max_chars,
            )
        })
        .collect()
}

/// The free servers to try when there is no key: both, or the one named.
fn keyless_ids(requested: Option<&str>) -> Option<Vec<&'static str>> {
    match requested.map(str::trim).filter(|id| !id.is_empty()) {
        None => Some(KEYLESS.to_vec()),
        Some(id) => KEYLESS.iter().copied().find(|k| *k == id).map(|k| vec![k]),
    }
}

/// Tries each free server in turn; the first answer wins.
fn keyless_each<T>(
    ids: &[&'static str],
    mut run: impl FnMut(&str) -> Result<T, String>,
) -> Result<(&'static str, T), String> {
    let mut errors = Vec::new();
    for &id in ids {
        match run(id) {
            Ok(answer) => return Ok((id, answer)),
            Err(error) => errors.push(error),
        }
    }
    Err(format!(
        "{}. Add a key in Settings \u{203a} Ante agents \u{203a} Web search for reliable search.",
        errors.join("; ")
    ))
}

// ---------------------------------------------------------------- network

struct Ureq;

impl Http for Ureq {
    fn post_json(
        &self,
        url: &str,
        headers: &[(&str, String)],
        body: &Value,
    ) -> Result<Value, HttpError> {
        let agent = ureq::AgentBuilder::new().timeout(HTTP_TIMEOUT).build();
        let mut call = agent
            .post(url)
            .set("Content-Type", "application/json")
            .set("Accept", "application/json");
        for (name, value) in headers {
            call = call.set(name, value);
        }
        match call.send_string(&body.to_string()) {
            Ok(response) => {
                let text = response.into_string().map_err(|_| HttpError::Transport)?;
                serde_json::from_str(&text)
                    .map_err(|_| HttpError::Status(200, "unreadable response".into()))
            }
            Err(ureq::Error::Status(status, response)) => Err(HttpError::Status(
                status,
                response.into_string().unwrap_or_default(),
            )),
            Err(_) => Err(HttpError::Transport),
        }
    }
}

struct HttpMcp;

impl HttpMcp {
    fn post(
        &self,
        endpoint: &str,
        session: Option<&str>,
        body: &Value,
    ) -> Result<ureq::Response, HttpError> {
        let agent = ureq::AgentBuilder::new().timeout(HTTP_TIMEOUT).build();
        let mut call = agent
            .post(endpoint)
            .set("Content-Type", "application/json")
            .set("Accept", "application/json, text/event-stream")
            .set("MCP-Protocol-Version", "2025-06-18");
        if let Some(session) = session {
            call = call.set("Mcp-Session-Id", session);
        }
        match call.send_string(&body.to_string()) {
            Ok(response) => Ok(response),
            Err(ureq::Error::Status(status, response)) => Err(HttpError::Status(
                status,
                response.into_string().unwrap_or_default(),
            )),
            Err(_) => Err(HttpError::Transport),
        }
    }
}

/// The JSON-RPC reply with `id`, from a JSON body or an event stream.
pub(crate) fn rpc_reply(body: &str, id: u64) -> Option<Value> {
    let parse = |text: &str| serde_json::from_str::<Value>(text.trim()).ok();
    std::iter::once(body)
        .chain(body.lines().filter_map(|line| line.strip_prefix("data:")))
        .filter_map(parse)
        .find(|reply| reply.get("id").and_then(Value::as_u64) == Some(id))
}

impl Mcp for HttpMcp {
    fn call_tool(&self, endpoint: &str, tool: &str, arguments: &Value) -> Result<Value, HttpError> {
        let init = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "ante-desktop", "version": env!("CARGO_PKG_VERSION")},
        }});
        let response = self.post(endpoint, None, &init)?;
        let session = response.header("Mcp-Session-Id").map(str::to_string);
        let _ = response.into_string();
        let initialized = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
        let _ = self.post(endpoint, session.as_deref(), &initialized);
        let call = json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": {"name": tool, "arguments": arguments}});
        let body = self
            .post(endpoint, session.as_deref(), &call)?
            .into_string()
            .map_err(|_| HttpError::Transport)?;
        let reply = rpc_reply(&body, 2)
            .ok_or_else(|| HttpError::Status(200, "unreadable response".into()))?;
        if let Some(message) = reply.pointer("/error/message").and_then(Value::as_str) {
            return Err(HttpError::Status(
                200,
                json!({"message": message}).to_string(),
            ));
        }
        reply
            .get("result")
            .cloned()
            .ok_or_else(|| HttpError::Status(200, "unreadable response".into()))
    }
}

// ---------------------------------------------------------------- commands

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStatus {
    id: &'static str,
    label: &'static str,
    configured: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchAnswer {
    provider: &'static str,
    /// True when the free, rate-limited server answered because no key is set.
    keyless: bool,
    results: Vec<SearchHit>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchAnswer {
    provider: &'static str,
    keyless: bool,
    pages: Vec<FetchedPage>,
}

/// Which providers exist and which have a key. Never returns a key.
#[tauri::command(async)]
pub fn web_search_providers() -> Vec<ProviderStatus> {
    PROVIDERS
        .iter()
        .map(|p| ProviderStatus {
            id: p.id(),
            label: p.label(),
            configured: key_for(*p).is_some(),
        })
        .collect()
}

#[tauri::command(async)]
pub fn web_search_key_save(
    window: WebviewWindow,
    provider_id: String,
    key: String,
) -> Result<(), String> {
    require_workspace(window.label())?;
    let chosen = provider(&provider_id)?;
    let key = validate_key(&key)?;
    entry(chosen.id())?
        .set_password(&key)
        .map_err(|_| "The key could not be saved to the keychain.".to_string())
}

#[tauri::command(async)]
pub fn web_search_key_remove(window: WebviewWindow, provider_id: String) -> Result<(), String> {
    require_workspace(window.label())?;
    let chosen = provider(&provider_id)?;
    match entry(chosen.id())?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("The key could not be removed from the keychain.".into()),
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn web_search(
    provider: Option<String>,
    query: String,
    objective: Option<String>,
    limit: Option<u32>,
    include_domains: Option<Vec<String>>,
    exclude_domains: Option<Vec<String>>,
) -> Result<SearchAnswer, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let request = checked_search(
            &query,
            objective,
            limit,
            include_domains.unwrap_or_default(),
            exclude_domains.unwrap_or_default(),
        )?;
        match choose(provider.as_deref()) {
            Ok((chosen, key)) => Ok(SearchAnswer {
                provider: chosen.id(),
                keyless: false,
                results: chosen.search(&Ureq, &key, &request)?,
            }),
            Err(no_key) => {
                let ids = keyless_ids(provider.as_deref()).ok_or(no_key)?;
                let (id, results) =
                    keyless_each(&ids, |id| keyless_search(&HttpMcp, id, &request))?;
                Ok(SearchAnswer {
                    provider: id,
                    keyless: true,
                    results,
                })
            }
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn web_fetch(
    provider: Option<String>,
    urls: Vec<String>,
    objective: Option<String>,
    max_chars: Option<usize>,
) -> Result<FetchAnswer, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let request = checked_fetch(urls, objective, max_chars)?;
        match choose(provider.as_deref()) {
            Ok((chosen, key)) => Ok(FetchAnswer {
                provider: chosen.id(),
                keyless: false,
                pages: chosen.fetch(&Ureq, &key, &request)?,
            }),
            Err(no_key) => {
                let ids = keyless_ids(provider.as_deref()).ok_or(no_key)?;
                let (id, pages) = keyless_each(&ids, |id| keyless_fetch(&HttpMcp, id, &request))?;
                Ok(FetchAnswer {
                    provider: id,
                    keyless: true,
                    pages,
                })
            }
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

fn require_workspace(label: &str) -> Result<(), String> {
    if crate::window::is_workspace_window(label) {
        Ok(())
    } else {
        Err("Only workspace windows can change this".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// Answers each POST with the next canned reply and records what was sent.
    struct Fake {
        replies: RefCell<Vec<Result<Value, HttpError>>>,
        sent: RefCell<Vec<(String, Vec<(String, String)>, Value)>>,
    }

    impl Fake {
        fn new(replies: Vec<Result<Value, HttpError>>) -> Self {
            Fake {
                replies: RefCell::new(replies),
                sent: RefCell::new(Vec::new()),
            }
        }
        fn sent(&self, index: usize) -> (String, Vec<(String, String)>, Value) {
            self.sent.borrow()[index].clone()
        }
    }

    impl Http for Fake {
        fn post_json(
            &self,
            url: &str,
            headers: &[(&str, String)],
            body: &Value,
        ) -> Result<Value, HttpError> {
            let headers = headers
                .iter()
                .map(|(n, v)| (n.to_string(), v.clone()))
                .collect();
            self.sent
                .borrow_mut()
                .push((url.to_string(), headers, body.clone()));
            self.replies.borrow_mut().remove(0)
        }
    }

    fn search_request() -> SearchRequest {
        checked_search(
            " rust keychain ",
            Some("store secrets".into()),
            Some(2),
            vec!["https://Docs.rs/".into()],
            vec![],
        )
        .unwrap()
    }

    #[test]
    fn parallel_search_sends_the_v1_shape_and_keeps_the_limit() {
        let fake = Fake::new(vec![Ok(
            json!({"search_id": "s", "session_id": "x", "results": [
                {"url": "https://a.example", "title": "A", "publish_date": "2026-01-02", "excerpts": ["one", " two "]},
                {"url": "", "title": "no url", "excerpts": []},
                {"url": "https://b.example", "excerpts": []},
                {"url": "https://c.example", "excerpts": []},
            ]}),
        )]);
        let hits = Parallel.search(&fake, "k", &search_request()).unwrap();
        let (url, headers, body) = fake.sent(0);
        assert_eq!(url, "https://api.parallel.ai/v1/search");
        assert_eq!(headers, vec![("x-api-key".to_string(), "k".to_string())]);
        assert_eq!(body["search_queries"], json!(["rust keychain"]));
        assert_eq!(body["objective"], json!("store secrets"));
        // GA rejects these at the top level (422); they belong in advanced_settings.
        assert!(body.get("max_results").is_none() && body.get("source_policy").is_none());
        assert_eq!(body["advanced_settings"]["max_results"], json!(2));
        assert_eq!(
            body["advanced_settings"]["source_policy"]["include_domains"],
            json!(["docs.rs"])
        );
        assert_eq!(
            hits.len(),
            2,
            "the url-less row is dropped and the limit holds"
        );
        assert_eq!(
            hits[0],
            SearchHit {
                url: "https://a.example".into(),
                title: "A".into(),
                published: Some("2026-01-02".into()),
                excerpt: "one\n…\ntwo".into()
            }
        );
        assert_eq!(hits[1].url, "https://b.example");
    }

    #[test]
    fn exa_fetch_reports_failed_urls_and_cuts_on_characters() {
        let fake = Fake::new(vec![Ok(json!({
            "results": [{"url": "https://a.example", "title": "A", "text": "ééééé"}],
            "statuses": [
                {"id": "https://a.example", "status": "success"},
                {"id": "https://gone.example", "status": "error", "error": {"tag": "CRAWL_NOT_FOUND", "httpStatusCode": 404}},
            ],
        }))]);
        let mut request = checked_fetch(
            vec!["https://a.example".into(), "https://gone.example".into()],
            None,
            None,
        )
        .unwrap();
        request.max_chars = 3; // below the public minimum, to exercise the cut
        let pages = Exa.fetch(&fake, "k", &request).unwrap();
        assert_eq!(fake.sent(0).0, "https://api.exa.ai/contents");
        assert_eq!(pages.len(), 2);
        assert_eq!(
            (pages[0].text.as_str(), pages[0].truncated, &pages[0].error),
            ("ééé", true, &None)
        );
        assert_eq!(pages[1].url, "https://gone.example");
        assert_eq!(pages[1].error.as_deref(), Some("CRAWL_NOT_FOUND"));
    }

    #[test]
    fn firecrawl_fetch_fails_whole_on_a_bad_key_but_per_page_otherwise() {
        let urls = || {
            checked_fetch(
                vec!["https://a.example".into(), "https://b.example".into()],
                None,
                None,
            )
            .unwrap()
        };
        let fake = Fake::new(vec![Err(HttpError::Status(401, "{}".into()))]);
        assert_eq!(
            Firecrawl.fetch(&fake, "k", &urls()).unwrap_err(),
            "Firecrawl rejected the API key"
        );

        let fake = Fake::new(vec![
            Ok(
                json!({"success": true, "data": {"markdown": "# Hi", "metadata": {"title": ["Hi", "alt"], "sourceURL": "https://a.example/"}}}),
            ),
            Err(HttpError::Status(
                500,
                r#"{"success":false,"error":"Timed out"}"#.into(),
            )),
        ]);
        let pages = Firecrawl.fetch(&fake, "k", &urls()).unwrap();
        let (url, headers, body) = fake.sent(0);
        assert_eq!(url, "https://api.firecrawl.dev/v2/scrape");
        assert_eq!(headers[0].1, "Bearer k");
        assert_eq!(body["formats"], json!(["markdown"]));
        assert_eq!(
            (pages[0].title.as_str(), pages[0].text.as_str()),
            ("Hi", "# Hi")
        );
        assert_eq!(
            pages[1].error.as_deref(),
            Some("Firecrawl returned HTTP 500: Timed out")
        );
    }

    #[test]
    fn firecrawl_search_reads_data_web_and_sends_one_domain_list() {
        let fake = Fake::new(vec![Ok(
            json!({"success": true, "data": {"web": [{"url": "https://docs.rs/x", "title": "x", "description": "d"}]}}),
        )]);
        let mut request = search_request();
        request.exclude_domains = vec!["spam.example".into()];
        let hits = Firecrawl.search(&fake, "k", &request).unwrap();
        let body = fake.sent(0).2;
        assert_eq!(body["includeDomains"], json!(["docs.rs"]));
        assert!(
            body.get("excludeDomains").is_none(),
            "Firecrawl rejects both lists together"
        );
        assert_eq!(hits[0].excerpt, "d");
    }

    #[test]
    fn a_key_echoed_in_an_error_body_never_reaches_the_agent() {
        let key = "fc-0123456789abcdef";
        let body = format!(r#"{{"success":false,"error":"Bad request for token {key}"}}"#);
        let fake = Fake::new(vec![Err(HttpError::Status(400, body))]);
        let error = Firecrawl.search(&fake, key, &search_request()).unwrap_err();
        assert!(!error.contains(key), "{error}");
        assert!(
            error.ends_with("Bad request for token [redacted]"),
            "{error}"
        );
    }

    #[test]
    fn provider_errors_redact_short_keys_and_keys_crossing_the_clip_boundary() {
        for key in ["Z", "short!", "secret-crossing-the-boundary"] {
            assert!(validate_key(key).is_ok());
            let prefix = "x".repeat(296);
            let body = json!({"error": {"message": format!("{prefix}{key} trailing")}}).to_string();
            let fake = Fake::new(vec![
                Err(HttpError::Status(400, body.clone())),
                Err(HttpError::Status(400, body)),
            ]);
            for provider in [&Firecrawl as &dyn SearchProvider, &Parallel] {
                let error = provider.search(&fake, key, &search_request()).unwrap_err();
                assert_eq!(
                    error,
                    format!("{} returned HTTP 400: {prefix}[red", provider.label())
                );
            }
        }
    }

    struct FakeMcp {
        replies: RefCell<Vec<Result<Value, HttpError>>>,
        sent: RefCell<Vec<(String, String, Value)>>,
    }

    impl Mcp for FakeMcp {
        fn call_tool(
            &self,
            endpoint: &str,
            tool: &str,
            arguments: &Value,
        ) -> Result<Value, HttpError> {
            self.sent
                .borrow_mut()
                .push((endpoint.into(), tool.into(), arguments.clone()));
            self.replies.borrow_mut().remove(0)
        }
    }

    fn fake_mcp(replies: Vec<Result<Value, HttpError>>) -> FakeMcp {
        FakeMcp {
            replies: RefCell::new(replies),
            sent: RefCell::new(Vec::new()),
        }
    }

    fn plain_search() -> SearchRequest {
        checked_search("tauri keychain", None, Some(2), vec![], vec![]).unwrap()
    }

    #[test]
    fn keyless_parallel_reads_structured_content_and_sends_no_key() {
        let mcp = fake_mcp(vec![Ok(
            json!({"content": [{"type": "text", "text": "{}"}], "structuredContent": {
            "results": [{"url": "https://a.example", "title": "A", "excerpts": ["x"]}]}}),
        )]);
        let hits = keyless_search(&mcp, "parallel", &plain_search()).unwrap();
        let (endpoint, tool, arguments) = mcp.sent.borrow()[0].clone();
        assert_eq!(
            (endpoint.as_str(), tool.as_str()),
            (PARALLEL_MCP, "web_search")
        );
        assert_eq!(
            arguments,
            json!({"objective": "tauri keychain", "search_queries": ["tauri keychain"]})
        );
        assert_eq!(hits[0].url, "https://a.example");
    }

    #[test]
    fn keyless_falls_back_to_exa_and_parses_its_text_answer() {
        // Exa's real free-server format, as returned on 2026-12-10.
        let text = "Title: s00d/tauri-plugin-keyring-store\nURL: https://github.com/s00d/tauri-plugin-keyring-store/\nPublished: N/A\nAuthor: N/A\nHighlights:\n# Tauri Plugin Keyring Store\n\nStore secrets\n\n---\n\nTitle: Biometric storage\nURL: https://decentpaste.com/blog/x/\nPublished: 2026-01-12T11:57:43.000Z\nAuthor: N/A\nHighlights:\nKey cannot live in localStorage";
        let mcp = fake_mcp(vec![
            Err(HttpError::Status(429, String::new())),
            Ok(json!({"content": [{"type": "text", "text": text}]})),
        ]);
        let (id, hits) =
            keyless_each(&KEYLESS, |id| keyless_search(&mcp, id, &plain_search())).unwrap();
        assert_eq!(id, "exa");
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].published, None);
        assert_eq!(
            hits[0].excerpt,
            "# Tauri Plugin Keyring Store\n\nStore secrets"
        );
        assert_eq!(
            hits[1].published.as_deref(),
            Some("2026-01-12T11:57:43.000Z")
        );
        assert_eq!(hits[1].excerpt, "Key cannot live in localStorage");
    }

    #[test]
    fn keyless_exa_fetch_splits_pages_and_drops_the_paging_note() {
        let text = "# Example Domain\nURL: https://example.com\n\nExample body\n\n# Example Domains\nURL: https://www.iana.org/help/example-domains\n\nIANA body\n\n[Showing characters 0 to 296. Call web_fetch_exa with this URL and offset=296 to read more.]";
        let pages = exa_text_pages(text, 20_000);
        assert_eq!(pages.len(), 2);
        assert_eq!(
            (
                pages[0].url.as_str(),
                pages[0].title.as_str(),
                pages[0].text.as_str()
            ),
            ("https://example.com", "Example Domain", "Example body")
        );
        assert_eq!(pages[1].text, "IANA body");
    }

    #[test]
    fn keyless_refuses_domain_filters_and_reports_every_failure() {
        let mcp = fake_mcp(vec![]);
        assert!(keyless_search(&mcp, "parallel", &search_request())
            .unwrap_err()
            .contains("need a provider key"));
        let mcp = fake_mcp(vec![
            Err(HttpError::Transport),
            Ok(json!({"isError": true, "content": [{"type": "text", "text": "busy"}]})),
        ]);
        let error =
            keyless_each(&KEYLESS, |id| keyless_search(&mcp, id, &plain_search())).unwrap_err();
        assert!(
            error.contains("Could not reach Parallel's free search")
                && error.contains("Exa's free search failed: busy"),
            "{error}"
        );
        assert_eq!(keyless_ids(Some("firecrawl")), None);
        assert_eq!(keyless_ids(Some("exa")), Some(vec!["exa"]));
    }

    #[test]
    fn rpc_reply_reads_json_and_event_streams() {
        assert_eq!(
            rpc_reply(r#"{"id":2,"result":{}}"#, 2),
            Some(json!({"id": 2, "result": {}}))
        );
        assert_eq!(
            rpc_reply("event: message\ndata: {\"id\":2,\"result\":1}\n\n", 2).unwrap()["result"],
            json!(1)
        );
        assert_eq!(rpc_reply("data: {\"id\":1}", 2), None);
    }

    #[test]
    fn input_checks_reject_what_providers_should_never_see() {
        assert!(checked_fetch(vec!["file:///etc/passwd".into()], None, None).is_err());
        assert!(checked_fetch(vec!["https://a.example".into(); 11], None, None).is_err());
        assert!(checked_search("q", None, Some(21), vec![], vec![]).is_err());
        assert!(checked_search("q", None, None, vec!["not a domain".into()], vec![]).is_err());
        assert_eq!(
            checked_search("q", None, None, vec![], vec![])
                .unwrap()
                .limit,
            DEFAULT_RESULTS
        );
        assert!(validate_key("sk live").is_err());
        assert!(provider("bing")
            .err()
            .unwrap()
            .contains("parallel, exa, firecrawl"));
    }
}
