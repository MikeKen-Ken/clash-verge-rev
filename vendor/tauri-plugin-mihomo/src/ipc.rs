use std::{
    collections::VecDeque,
    ops::{Deref, DerefMut},
    pin::Pin,
    sync::{Arc, OnceLock},
    task::{Context, Poll},
    time::{Duration, Instant},
};

use http::{
    Version,
    header::{CONTENT_LENGTH, CONTENT_TYPE},
};
use httparse::EMPTY_HEADER;
use pin_project::pin_project;
use reqwest::RequestBuilder;
#[cfg(unix)]
use tokio::net::UnixStream;
#[cfg(windows)]
use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{Mutex, Semaphore, SemaphorePermit},
    time::timeout,
};
#[cfg(windows)]
use windows_sys::Win32::Foundation::ERROR_PIPE_BUSY;

use crate::{Error, Result};

#[pin_project(project = WrapStreamProj)]
pub enum WrapStream {
    #[cfg(unix)]
    Unix(#[pin] UnixStream),
    #[cfg(windows)]
    NamedPipe(#[pin] NamedPipeClient),
}

impl WrapStream {
    #[inline]
    pub fn is_available(&self) -> Result<bool> {
        match self {
            #[cfg(unix)]
            WrapStream::Unix(s) => {
                use std::io::ErrorKind;

                let mut buf = [0u8; 1];
                match s.try_read(&mut buf) {
                    Ok(_) => Ok(false),
                    Err(e) if e.kind() == ErrorKind::WouldBlock => Ok(true),
                    Err(_) => Err(Error::ConnectionLost),
                }
            }
            #[cfg(windows)]
            WrapStream::NamedPipe(s) => {
                use std::io::ErrorKind;

                let mut buf = [0u8; 1];
                match s.try_read(&mut buf) {
                    Ok(_) => Ok(false),
                    Err(e) if e.kind() == ErrorKind::WouldBlock => Ok(true),
                    Err(_) => Err(Error::ConnectionLost),
                }
            }
        }
    }

    pub async fn readable(&self) -> std::io::Result<()> {
        match self {
            #[cfg(unix)]
            WrapStream::Unix(s) => s.readable().await,
            #[cfg(windows)]
            WrapStream::NamedPipe(s) => s.readable().await,
        }
    }
    pub async fn writable(&self) -> std::io::Result<()> {
        match self {
            #[cfg(unix)]
            WrapStream::Unix(s) => s.writable().await,
            #[cfg(windows)]
            WrapStream::NamedPipe(s) => s.writable().await,
        }
    }
}

impl AsyncRead for WrapStream {
    #[inline]
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        match self.project() {
            #[cfg(unix)]
            WrapStreamProj::Unix(s) => s.poll_read(cx, buf),
            #[cfg(windows)]
            WrapStreamProj::NamedPipe(s) => s.poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for WrapStream {
    #[inline]
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        match self.project() {
            #[cfg(unix)]
            WrapStreamProj::Unix(s) => s.poll_write(cx, buf),
            #[cfg(windows)]
            WrapStreamProj::NamedPipe(s) => s.poll_write(cx, buf),
        }
    }

    #[inline]
    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.project() {
            #[cfg(unix)]
            WrapStreamProj::Unix(s) => s.poll_flush(cx),
            #[cfg(windows)]
            WrapStreamProj::NamedPipe(s) => s.poll_flush(cx),
        }
    }

    #[inline]
    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.project() {
            #[cfg(unix)]
            WrapStreamProj::Unix(s) => s.poll_shutdown(cx),
            #[cfg(windows)]
            WrapStreamProj::NamedPipe(s) => s.poll_shutdown(cx),
        }
    }
}

pub async fn connect_to_socket(socket_path: &str) -> Result<WrapStream> {
    #[cfg(unix)]
    {
        use std::io::ErrorKind;
        const MAX_RETRIES: u32 = 3;
        const BASE_DELAY: Duration = Duration::from_millis(25);

        let mut last_err: Option<std::io::Error> = None;

        for attempt in 0..=MAX_RETRIES {
            let connect_fut = tokio::time::timeout(Duration::from_millis(200), UnixStream::connect(socket_path));
            let connection_result = match connect_fut.await {
                Ok(result) => result,
                Err(_) => {
                    log::warn!("Socket connect attempt {attempt} timed out");
                    last_err = Some(std::io::Error::new(ErrorKind::TimedOut, "connect timeout"));
                    continue;
                }
            };

            match connection_result {
                Ok(stream) => return Ok(WrapStream::Unix(stream)),
                Err(e) => match e.kind() {
                    ErrorKind::PermissionDenied => {
                        log::error!("Permission denied for socket: {socket_path}");
                        return Err(Error::Io(e));
                    }
                    _ => {
                        log::warn!("Socket connect attempt {attempt} failed: {e}");
                        last_err = Some(e);
                    }
                },
            }

            if attempt < MAX_RETRIES {
                let delay = BASE_DELAY * 2u32.pow(attempt);
                let jitter = Duration::from_millis(
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| (d.as_nanos() % 25) as u64)
                        .unwrap_or(0),
                );

                tokio::time::sleep(delay + jitter).await;
            }
        }

        Err(Error::Io(
            last_err.unwrap_or_else(|| std::io::Error::other("Retries exhausted")),
        ))
    }

    #[cfg(windows)]
    {
        let mut max_retry_count = 3;
        const RETRY_DELAY: Duration = Duration::from_millis(125);

        let client = loop {
            match ClientOptions::new().open(socket_path) {
                Ok(client) => break client,
                Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => (),
                Err(e) => {
                    log::warn!("failed to connect to named pipe: {socket_path}, {e}");
                    if max_retry_count == 0 {
                        return Err(Error::Io(std::io::Error::new(
                            std::io::ErrorKind::NotFound,
                            format!("Failed to connect to named pipe: {socket_path}, {e}"),
                        )));
                    }
                    max_retry_count -= 1;
                }
            }
            tokio::time::sleep(RETRY_DELAY).await;
        };
        Ok(WrapStream::NamedPipe(client))
    }
}

#[inline]
fn generate_socket_request(req: reqwest::Request) -> Result<String> {
    let method = req.method().as_str();
    let mut path = req.url().path().to_string();
    if let Some(query) = req.url().query() {
        path.push_str(&format!("?{query}"));
    }
    let request_line = format!("{method} {path} HTTP/1.1\r\n");

    // 添加头部信息
    let mut headers = String::new();
    let missing_content_length =
        req.headers().contains_key(CONTENT_TYPE) && !req.headers().contains_key(CONTENT_LENGTH);
    let body = req
        .body()
        .and_then(|b| b.as_bytes())
        .map(|b| String::from_utf8_lossy(b).to_string())
        .unwrap_or_default();
    for (name, value) in req.headers() {
        if let Ok(value) = value.to_str() {
            headers.push_str(&format!("{name}: {value}\r\n"));
            if name == CONTENT_TYPE && missing_content_length {
                headers.push_str(&format!("{}: {}\r\n", CONTENT_LENGTH, body.len()));
            }
        }
    }

    // 拼接完整请求, 格式: 请求行 + 头部 + 空行 + Body
    let raw = format!("{request_line}{headers}\r\n{body}");

    Ok(raw)
}

#[inline]
fn generate_socket_response(header: String, body: String) -> Result<reqwest::Response> {
    log::trace!("parsing socket response");
    let mut headers = [EMPTY_HEADER; 16];
    let mut res = httparse::Response::new(&mut headers);
    match res.parse(header.as_bytes()) {
        Ok(httparse::Status::Complete(_)) => {
            let mut res_builder = http::Response::builder()
                .version(Version::HTTP_11)
                .status(res.code.unwrap_or(400));
            for header in res.headers.iter() {
                let header_name = header.name;
                let header_value = str::from_utf8(header.value).unwrap_or_default();
                res_builder = res_builder.header(header_name, header_value);
            }
            // {
            //     use std::io::Write;
            //     let mut file = std::fs::File::create("body.json")?;
            //     file.write_all(body.as_bytes())?;
            // }
            let response = res_builder.body(body)?;
            Ok(reqwest::Response::from(response))
        }
        Ok(httparse::Status::Partial) => {
            log::error!("Partial response, need more data");
            Err(Error::HttpParseError("Partial response, need more data".to_string()))
        }
        Err(e) => {
            log::error!("Failed to parse response: {e}");
            Err(Error::HttpParseError(format!("Failed to parse response: {e}")))
        }
    }
}

async fn read_header(reader: &mut BufReader<&mut WrapStream>, line: &mut String) -> Result<String> {
    let mut header = String::new();
    loop {
        line.clear();
        let size = reader.read_line(line).await?;
        if size == 0 {
            return Err(Error::HttpParseError("no response".to_string()));
        }
        header.push_str(line);
        if line == "\r\n" {
            break;
        }
    }
    log::trace!("read header done: {header:?}");

    Ok(header)
}

async fn read_chunked_data(reader: &mut BufReader<&mut WrapStream>, line: &mut String) -> Result<String> {
    let mut body = Vec::new();
    loop {
        // 读 chunk size
        line.clear();
        let read = reader.read_line(line).await?;
        if read == 0 {
            return Err(Error::HttpParseError("unexpected eof in chunk size".to_string()));
        }
        let size_line = line.trim();
        if size_line.is_empty() {
            continue;
        }
        let size_token = size_line.split(';').next().unwrap_or(size_line).trim();
        let chunk_size = usize::from_str_radix(size_token, 16)
            .map_err(|e| Error::HttpParseError(format!("Failed to parse chunk size: {e}")))?;

        if chunk_size == 0 {
            // 读掉最后的 CRLF
            line.clear();
            reader.read_line(line).await?;
            break;
        }

        // 读 chunk data（直接读入 body，避免每次 chunk 分配临时 Vec）
        let start = body.len();
        body.resize(start + chunk_size, 0);
        reader.read_exact(&mut body[start..]).await?;

        // 读掉结尾 CRLF
        line.clear();
        reader.read_line(line).await?;
    }
    log::trace!("read chunked data done");
    Ok(String::from_utf8(body).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

// ----------------------------------------------------------------
//                       Connection Pool
// ----------------------------------------------------------------

// 连接池配置
#[derive(Debug, Clone)]
pub struct IpcPoolConfig {
    /// 最小空闲连接数, 默认 `3`
    pub min_connections: usize,
    /// 普通请求（如节点测速）可用的最大并发连接数
    pub max_connections: usize,
    /// 额外预留给切节点等短请求的连接数；普通请求不可占用
    pub reserved_connections: usize,
    /// 空闲超时时间, 默认 `60s`
    pub idle_timeout: Duration,
    /// 健康检查间隔, 默认 `60s`
    pub health_check_interval: Duration,
    /// 拒绝策略, 默认 `New`
    pub reject_policy: RejectPolicy,
}

impl IpcPoolConfig {
    /// 普通 + 预留的总并发上限
    pub fn total_connections(&self) -> usize {
        self.max_connections.saturating_add(self.reserved_connections)
    }
}

impl Default for IpcPoolConfig {
    fn default() -> Self {
        Self {
            min_connections: 3,
            max_connections: 20,
            reserved_connections: 0,
            idle_timeout: Duration::from_secs(60),
            health_check_interval: Duration::from_secs(60),
            reject_policy: RejectPolicy::New,
        }
    }
}

pub struct IpcPoolConfigBuilder {
    min_connections: usize,
    max_connections: usize,
    reserved_connections: usize,
    idle_timeout: Duration,
    health_check_interval: Duration,
    reject_policy: RejectPolicy,
}

impl Default for IpcPoolConfigBuilder {
    fn default() -> Self {
        Self {
            min_connections: 3,
            max_connections: 20,
            reserved_connections: 0,
            idle_timeout: Duration::from_secs(60),
            health_check_interval: Duration::from_secs(60),
            reject_policy: RejectPolicy::New,
        }
    }
}

impl IpcPoolConfigBuilder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn min_connections(mut self, min_connections: usize) -> Self {
        self.min_connections = min_connections;
        self
    }

    pub fn max_connections(mut self, max_connections: usize) -> Self {
        self.max_connections = max_connections;
        self
    }

    pub fn reserved_connections(mut self, reserved_connections: usize) -> Self {
        self.reserved_connections = reserved_connections;
        self
    }

    pub fn idle_timeout(mut self, idle_timeout: Duration) -> Self {
        self.idle_timeout = idle_timeout;
        self
    }

    pub fn health_check_interval(mut self, health_check_interval: Duration) -> Self {
        self.health_check_interval = health_check_interval;
        self
    }

    pub fn reject_policy(mut self, reject_policy: RejectPolicy) -> Self {
        self.reject_policy = reject_policy;
        self
    }

    pub fn build(self) -> IpcPoolConfig {
        IpcPoolConfig {
            min_connections: self.min_connections,
            max_connections: self.max_connections,
            reserved_connections: self.reserved_connections,
            idle_timeout: self.idle_timeout,
            health_check_interval: self.health_check_interval,
            reject_policy: self.reject_policy,
        }
    }
}

#[allow(dead_code)]
#[derive(Debug, Clone, Default)]
pub enum RejectPolicy {
    #[default]
    New, // 无需等待连接池的连接可用，直接创建新的 IPC 连接
    Reject,            // 连接池的连接不可用时，直接拒绝
    Timeout(Duration), // 等待连接池的连接可用的超时时间
    Wait,              // 一直等待连接池的连接可用
}

// IPC 连接包装器
struct IpcConnection {
    stream: WrapStream,
    last_used: Instant,
}

impl Deref for IpcConnection {
    type Target = WrapStream;

    #[inline]
    fn deref(&self) -> &Self::Target {
        &self.stream
    }
}

impl DerefMut for IpcConnection {
    #[inline]
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.stream
    }
}

impl IpcConnection {
    #[inline]
    fn new(stream: WrapStream) -> Self {
        Self {
            stream,
            last_used: Instant::now(),
        }
    }

    #[inline]
    fn is_valid(&self) -> bool {
        self.stream.is_available().unwrap_or_default()
    }
}

struct PendingExtraPermitGuard<'a> {
    sem: &'a Semaphore,
    armed: bool,
}

impl Drop for PendingExtraPermitGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.sem.forget_permits(1);
        }
    }
}

struct TrackedPermit<'a> {
    permit: Option<SemaphorePermit<'a>>,
    is_extra: bool,
}

impl<'a> TrackedPermit<'a> {
    fn regular(permit: SemaphorePermit<'a>) -> Self {
        Self {
            permit: Some(permit),
            is_extra: false,
        }
    }

    fn extra(permit: SemaphorePermit<'a>) -> Self {
        Self {
            permit: Some(permit),
            is_extra: true,
        }
    }
}

impl Drop for TrackedPermit<'_> {
    fn drop(&mut self) {
        if self.is_extra
            && let Some(permit) = self.permit.take()
        {
            permit.forget();
        }
    }
}

// IPC 连接池
/// 连接池 permit：普通请求同时占用 general 与 total；优先请求只占用 total（可用预留槽）
enum PoolPermit<'a> {
    General {
        _general: TrackedPermit<'a>,
        _total: SemaphorePermit<'a>,
    },
    Priority {
        _total: TrackedPermit<'a>,
    },
}

#[derive(Clone)]
pub struct IpcConnectionPool {
    connections: Arc<Mutex<VecDeque<IpcConnection>>>,
    /// 总并发（max + reserved）
    semaphore: Arc<Semaphore>,
    /// 普通请求并发上限（max），防止测速占光预留槽
    general_semaphore: Arc<Semaphore>,
    config: IpcPoolConfig,
}

static CONNECTION_POOL: OnceLock<IpcConnectionPool> = OnceLock::new();

impl IpcConnectionPool {
    #[inline]
    fn new(config: IpcPoolConfig) -> Self {
        let pool = IpcConnectionPool {
            semaphore: Arc::new(Semaphore::new(config.total_connections())),
            general_semaphore: Arc::new(Semaphore::new(config.max_connections)),
            config,
            connections: Arc::new(Mutex::new(VecDeque::new())),
        };
        // 启动清理空闲连接的任务线程
        pool.start_clear_idle_conns_task();
        pool
    }

    /// 初始化全局实例
    #[inline]
    pub fn init(config: IpcPoolConfig) -> Result<()> {
        CONNECTION_POOL
            .set(IpcConnectionPool::new(config))
            .map_err(|_| Error::ConnectionPoolInitFailed)
    }

    #[inline]
    pub fn global() -> Result<&'static Self> {
        CONNECTION_POOL.get().ok_or(Error::ConnectionPoolNotInitialized)
    }

    /// 启动清理空闲连接的任务线程
    #[inline]
    fn start_clear_idle_conns_task(&self) {
        let pool = self.clone();

        tauri::async_runtime::spawn(async move {
            let mut interval = tokio::time::interval(pool.config.health_check_interval);
            loop {
                interval.tick().await;
                pool.cleanup_idle_connections().await;
            }
        });
    }

    // 清理空闲连接
    #[inline]
    async fn cleanup_idle_connections(&self) {
        log::debug!("cleanup idle connections");
        let now = Instant::now();

        // 移除超时空闲连接，但保留最小连接数
        let min_to_keep = self.config.min_connections;

        let mut connections = self.connections.lock().await;
        let before = connections.len();
        if before < min_to_keep {
            log::debug!("connections less than min_to_keep, skip cleanup");
            return;
        }

        let mut kept_connections = 0;
        connections.retain(|conn| {
            if kept_connections < min_to_keep || now.duration_since(conn.last_used) <= self.config.idle_timeout {
                kept_connections += 1;
                true
            } else {
                false
            }
        });
        if connections.capacity() > connections.len().saturating_mul(2).max(16) {
            connections.shrink_to_fit();
        }
        log::debug!(
            "cleanup connections done, before: {}, after: {}",
            before,
            connections.len()
        );
        drop(connections);
    }

    #[inline]
    async fn get_connection<'a>(
        &'a self,
        socket_path: &str,
        priority: bool,
    ) -> Result<(IpcConnection, PoolPermit<'a>)> {
        log::debug!("get connection from pool, priority={priority}");
        let permit = self.acquire_permit(priority).await?;
        let conn = self.acquire_or_create_connection(socket_path).await?;
        Ok((conn, permit))
    }

    async fn acquire_semaphore_with_policy<'a>(
        &'a self,
        sem: &'a Semaphore,
        label: &str,
    ) -> Result<TrackedPermit<'a>> {
        log::debug!("acquire {label} permit");
        match sem.try_acquire() {
            Ok(permit) => Ok(TrackedPermit::regular(permit)),
            Err(_) => match self.config.reject_policy {
                RejectPolicy::New => {
                    log::debug!("{label}: max permit acquired, temporarily add one");
                    let mut pending_guard = PendingExtraPermitGuard {
                        sem,
                        armed: true,
                    };
                    sem.add_permits(1);
                    match sem.acquire().await {
                        Ok(permit) => {
                            pending_guard.armed = false;
                            Ok(TrackedPermit::extra(permit))
                        }
                        Err(e) => {
                            log::error!("{label}: failed to acquire permit, forget permit");
                            Err(Error::ConnectionFailed(e.to_string()))
                        }
                    }
                }
                RejectPolicy::Reject => Err(Error::ConnectionPoolFull),
                RejectPolicy::Timeout(timeout_duration) => {
                    match timeout(timeout_duration, sem.acquire()).await {
                        Ok(Ok(permit)) => Ok(TrackedPermit::regular(permit)),
                        Ok(Err(_)) => Err(Error::ConnectionPoolFull),
                        Err(e) => Err(Error::Timeout(e)),
                    }
                }
                RejectPolicy::Wait => match sem.acquire().await {
                    Ok(permit) => Ok(TrackedPermit::regular(permit)),
                    Err(_) => Err(Error::ConnectionPoolFull),
                },
            },
        }
    }

    async fn acquire_permit<'a>(&'a self, priority: bool) -> Result<PoolPermit<'a>> {
        if priority {
            // 优先通道：只占 total，可使用 reserved 槽；测速占满 max 时仍可切入
            let total = self
                .acquire_semaphore_with_policy(&self.semaphore, "priority-total")
                .await?;
            return Ok(PoolPermit::Priority { _total: total });
        }

        // 普通通道：先占 general（上限 max），再占 total，永远吃不到 reserved
        let general = self
            .acquire_semaphore_with_policy(&self.general_semaphore, "general")
            .await?;
        let total = match self.semaphore.acquire().await {
            Ok(permit) => permit,
            Err(e) => {
                drop(general);
                return Err(Error::ConnectionFailed(e.to_string()));
            }
        };
        Ok(PoolPermit::General {
            _general: general,
            _total: total,
        })
    }

    async fn acquire_or_create_connection(&self, socket_path: &str) -> Result<IpcConnection> {
        // 从池中获取连接并检查其有效性
        let Some(conn) = self.connections.lock().await.pop_front() else {
            log::warn!("connection from pool is not available, drop it and create new connection");
            return Self::create_connection(socket_path).await;
        };

        log::debug!("get connection from pool successfully");
        // 如果连接失效，则重新建立连接
        if !conn.is_valid() {
            return Self::create_connection(socket_path).await;
        }
        Ok(conn)
    }

    async fn create_connection(socket_path: &str) -> Result<IpcConnection> {
        log::trace!(
            "creating connection, available permits: {}",
            Self::global()?.semaphore.available_permits()
        );
        match connect_to_socket(socket_path).await {
            Ok(stream) => Ok(IpcConnection::new(stream)),
            Err(e) => Err(Error::ConnectionFailed(e.to_string())),
        }
    }

    async fn release_connection(&self, mut connection: IpcConnection) {
        let mut connections = self.connections.lock().await;
        log::trace!(
            "release connections, pool length: {}, available permits: {}",
            connections.len(),
            self.semaphore.available_permits()
        );
        connection.last_used = Instant::now();

        if connections.len() >= self.config.total_connections() {
            drop(connection);
        } else {
            log::trace!("push connection to pool");
            connections.push_back(connection);
        }
    }

    pub async fn clear_pool(&self) {
        let mut connections = self.connections.lock().await;
        connections.retain(|_conn| false);
    }
}

impl Drop for IpcConnectionPool {
    fn drop(&mut self) {
        tauri::async_runtime::block_on(async move {
            log::debug!("IpcConnectionPool is being dropped");
            self.clear_pool().await;
        });
    }
}

pub trait LocalSocket {
    async fn send_by_local_socket(self, socket_path: &str) -> Result<reqwest::Response>;
    async fn send_by_local_socket_priority(self, socket_path: &str) -> Result<reqwest::Response>;
}

impl LocalSocket for RequestBuilder {
    async fn send_by_local_socket(self, socket_path: &str) -> Result<reqwest::Response> {
        send_by_local_socket_with_priority(self, socket_path, false).await
    }

    async fn send_by_local_socket_priority(self, socket_path: &str) -> Result<reqwest::Response> {
        send_by_local_socket_with_priority(self, socket_path, true).await
    }
}

async fn send_by_local_socket_with_priority(
    builder: RequestBuilder,
    socket_path: &str,
    priority: bool,
) -> Result<reqwest::Response> {
        let request = builder.build()?;
        let timeout = request.timeout().cloned();

        let pool = IpcConnectionPool::global()?;
        let (mut conn, _permit) = pool.get_connection(socket_path, priority).await?;

        let process = async move {
            log::trace!("building socket request");
            let req_str = generate_socket_request(request)?;
            log::trace!("request string: {req_str:?}");
            conn.writable().await?;
            log::trace!("send request");
            conn.write_all(req_str.as_bytes()).await?;
            log::trace!("wait for response");
            conn.readable().await?;

            let mut reader = BufReader::new(&mut conn.stream);
            let mut line_buf = String::with_capacity(128);

            // 读取解析 header
            log::debug!("read headers");
            let header = read_header(&mut reader, &mut line_buf).await?;
            // 解析 Content-Length, 判断是否是 chunked 响应（零分配 ASCII 忽略大小写比较）
            let mut content_length: Option<usize> = None;
            let mut is_chunked = false;
            for line in header.lines() {
                if let Some((name, value)) = line.split_once(':') {
                    let name = name.trim();
                    if name.eq_ignore_ascii_case("content-length") {
                        content_length = Some(value.trim().parse()?);
                    } else if name.eq_ignore_ascii_case("transfer-encoding")
                        && value
                            .split(',')
                            .any(|token| token.trim().eq_ignore_ascii_case("chunked"))
                    {
                        is_chunked = true;
                    }
                }
            }

            // 读取 body
            log::debug!("read body");
            let body = if is_chunked {
                log::trace!("parse chunked data");
                read_chunked_data(&mut reader, &mut line_buf).await?
            } else if let Some(content_length) = content_length {
                log::trace!("content length: {content_length}");
                let mut body_buf = vec![0u8; content_length];
                reader.read_exact(&mut body_buf).await?;
                String::from_utf8(body_buf)
                    .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
            } else {
                // 使用空的 body
                String::new()
            };
            log::debug!("receive and parse response success");
            pool.release_connection(conn).await;
            generate_socket_response(header, body)
        };

        match timeout {
            Some(duration) => {
                log::debug!("Timeout duration: {:?}", duration);
                tokio::time::timeout(duration, process).await?
            }
            None => {
                log::debug!("No timeout specified");
                process.await
            }
        }
}
