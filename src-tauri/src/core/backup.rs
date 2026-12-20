use crate::{config::Config, process::AsyncHandler, utils::dirs};
use crate::{constants::files::DNS_CONFIG, feat};
use anyhow::Error;
use arc_swap::{ArcSwap, ArcSwapOption};
use clash_verge_logging::{Type, logging};
use once_cell::sync::OnceCell;
use reqwest_dav::list_cmd::{ListEntity, ListFile};
use smartstring::alias::String;
use std::{
    collections::HashMap,
    env::{consts::OS, temp_dir},
    io::Write as _,
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
use tokio::{fs, time::timeout};
use zip::write::SimpleFileOptions;

// 应用版本常量，来自 tauri.conf.json
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

const TIMEOUT_UPLOAD: u64 = 300; // 上传超时 5 分钟
const TIMEOUT_DOWNLOAD: u64 = 300; // 下载超时 5 分钟
const TIMEOUT_LIST: u64 = 30; // 列表超时 30 秒
const TIMEOUT_DELETE: u64 = 30; // 删除超时 30 秒

#[derive(Clone)]
struct WebDavConfig {
    url: String,
    username: String,
    password: String,
}

#[derive(Debug, Clone, Copy, Hash, Eq, PartialEq)]
enum Operation {
    Upload,
    Download,
    List,
    Delete,
}

impl Operation {
    const fn timeout(&self) -> u64 {
        match self {
            Self::Upload => TIMEOUT_UPLOAD,
            Self::Download => TIMEOUT_DOWNLOAD,
            Self::List => TIMEOUT_LIST,
            Self::Delete => TIMEOUT_DELETE,
        }
    }
}

pub struct WebDavClient {
    config: ArcSwapOption<WebDavConfig>,
    clients: ArcSwap<HashMap<Operation, reqwest_dav::Client>>,
    strict_clients: ArcSwap<HashMap<Operation, reqwest_dav::Client>>,
}

impl WebDavClient {
    pub fn global() -> &'static Self {
        static WEBDAV_CLIENT: OnceCell<WebDavClient> = OnceCell::new();
        WEBDAV_CLIENT.get_or_init(|| Self {
            config: ArcSwapOption::new(None),
            clients: ArcSwap::new(Arc::new(HashMap::new())),
            strict_clients: ArcSwap::new(Arc::new(HashMap::new())),
        })
    }

    async fn ensure_config(&self) -> Result<WebDavConfig, Error> {
        if let Some(cfg_arc) = self.config.load().clone() {
            return Ok((*cfg_arc).clone());
        }

        let verge = Config::verge().await.data_arc();
        if verge.webdav_url.is_none() || verge.webdav_username.is_none() || verge.webdav_password.is_none() {
            let msg: String = "Unable to create web dav client, please make sure the webdav config is correct".into();
            return Err(anyhow::Error::msg(msg));
        }

        let config = WebDavConfig {
            url: verge
                .webdav_url
                .clone()
                .unwrap_or_default()
                .trim_end_matches('/')
                .into(),
            username: verge.webdav_username.clone().unwrap_or_default(),
            password: verge.webdav_password.clone().unwrap_or_default(),
        };
        self.config.store(Some(Arc::new(config.clone())));
        Ok(config)
    }

    fn build_dav_client(
        config: &WebDavConfig,
        op: Operation,
        accept_invalid_certs: bool,
        https_only: bool,
    ) -> Result<reqwest_dav::Client, Error> {
        let mut agent = reqwest::Client::builder()
            .use_rustls_tls()
            .timeout(Duration::from_secs(op.timeout()))
            .user_agent(format!("clash-verge/{APP_VERSION} ({OS} WebDAV-Client)"))
            .redirect(reqwest::redirect::Policy::custom(move |attempt| {
                if https_only && attempt.url().scheme() != "https" {
                    attempt.error("WebDAV redirect must use https")
                } else if attempt.previous().len() >= 5 {
                    attempt.error("重定向次数过多")
                } else {
                    attempt.follow()
                }
            }));
        if accept_invalid_certs {
            agent = agent.danger_accept_invalid_certs(true);
        }
        Ok(reqwest_dav::ClientBuilder::new()
            .set_agent(agent.build()?)
            .set_host(config.url.clone().into())
            .set_auth(reqwest_dav::Auth::Basic(
                config.username.clone().into(),
                config.password.clone().into(),
            ))
            .build()?)
    }

    fn cached_client(
        cache: &ArcSwap<HashMap<Operation, reqwest_dav::Client>>,
        op: Operation,
    ) -> Option<reqwest_dav::Client> {
        cache.load().get(&op).cloned()
    }

    fn store_client(
        cache: &ArcSwap<HashMap<Operation, reqwest_dav::Client>>,
        op: Operation,
        client: &reqwest_dav::Client,
    ) {
        cache.rcu(|clients_map| {
            let mut new_map = (**clients_map).clone();
            new_map.insert(op, client.clone());
            Arc::new(new_map)
        });
    }

    async fn get_client(&self, op: Operation) -> Result<reqwest_dav::Client, Error> {
        if let Some(client) = Self::cached_client(&self.clients, op) {
            return Ok(client);
        }

        let config = self.ensure_config().await?;
        let client = Self::build_dav_client(&config, op, true, false)?;

        if client
            .list(dirs::BACKUP_DIR, reqwest_dav::Depth::Number(0))
            .await
            .is_err()
        {
            match client.mkcol(dirs::BACKUP_DIR).await {
                Ok(_) => logging!(info, Type::Backup, "Successfully created backup directory"),
                Err(e) => {
                    logging!(warn, Type::Backup, "Warning: Failed to create backup directory: {}", e);
                    self.reset();
                    return Err(anyhow::Error::msg(format!("Failed to create backup directory: {}", e)));
                }
            }
        }

        Self::store_client(&self.clients, op, &client);
        Ok(client)
    }

    async fn get_sync_client(&self, op: Operation) -> Result<reqwest_dav::Client, Error> {
        if let Some(client) = Self::cached_client(&self.strict_clients, op) {
            return Ok(client);
        }
        let config = self.ensure_config().await?;
        let client = Self::build_dav_client(&config, op, false, true)?;
        Self::store_client(&self.strict_clients, op, &client);
        Ok(client)
    }

    pub fn reset(&self) {
        self.config.store(None);
        self.clients.store(Arc::new(HashMap::new()));
        self.strict_clients.store(Arc::new(HashMap::new()));
        crate::cmd::runtime_yaml_publish::clear_webdav_upload_cache();
    }

    pub async fn upload(&self, file_path: PathBuf, file_name: String) -> Result<(), Error> {
        let client = self.get_client(Operation::Upload).await?;
        let webdav_path: String = format!("{}/{}", dirs::BACKUP_DIR, file_name).into();

        // 读取文件并上传，如果失败尝试一次重试
        let file_content = fs::read(&file_path).await?;

        // 添加超时保护
        let upload_result = timeout(
            Duration::from_secs(TIMEOUT_UPLOAD),
            client.put(&webdav_path, file_content.clone()),
        )
        .await;

        match upload_result {
            Err(_) => {
                logging!(warn, Type::Backup, "Warning: Upload timed out, retrying once");
                tokio::time::sleep(Duration::from_millis(500)).await;
                timeout(
                    Duration::from_secs(TIMEOUT_UPLOAD),
                    client.put(&webdav_path, file_content),
                )
                .await??;
                Ok(())
            }

            Ok(Err(e)) => {
                logging!(warn, Type::Backup, "Warning: Upload failed, retrying once: {e}");
                tokio::time::sleep(Duration::from_millis(500)).await;
                timeout(
                    Duration::from_secs(TIMEOUT_UPLOAD),
                    client.put(&webdav_path, file_content),
                )
                .await??;
                Ok(())
            }
            Ok(Ok(_)) => Ok(()),
        }
    }

    pub async fn download(&self, filename: String, storage_path: PathBuf) -> Result<(), Error> {
        let client = self.get_client(Operation::Download).await?;
        let path = format!("{}/{}", dirs::BACKUP_DIR, filename);

        let fut = async {
            let response = client.get(path.as_str()).await?;
            let content = response.bytes().await?;
            fs::write(&storage_path, &content).await?;
            Ok::<(), Error>(())
        };

        timeout(Duration::from_secs(TIMEOUT_DOWNLOAD), fut).await??;
        Ok(())
    }

    pub async fn list(&self) -> Result<Vec<ListFile>, Error> {
        let client = self.get_client(Operation::List).await?;
        let path = format!("{}/", dirs::BACKUP_DIR);

        let fut = async {
            let files = client.list(path.as_str(), reqwest_dav::Depth::Number(1)).await?;
            let mut final_files = Vec::new();
            for file in files {
                if let ListEntity::File(file) = file {
                    final_files.push(file);
                }
            }
            Ok::<Vec<ListFile>, Error>(final_files)
        };

        timeout(Duration::from_secs(TIMEOUT_LIST), fut).await?
    }

    pub async fn delete(&self, file_name: String) -> Result<(), Error> {
        let client = self.get_client(Operation::Delete).await?;
        let path = format!("{}/{}", dirs::BACKUP_DIR, file_name);

        let fut = client.delete(&path);
        timeout(Duration::from_secs(TIMEOUT_DELETE), fut).await??;
        Ok(())
    }

    /// Ensure an application-owned WebDAV collection exists.
    pub async fn ensure_collection(&self, path: &str) -> Result<(), Error> {
        let client = self.get_sync_client(Operation::Upload).await?;
        match client.mkcol(path).await {
            Ok(_) => Ok(()),
            Err(err) => {
                // WebDAV servers commonly report an error when MKCOL targets an
                // existing collection. A depth-0 listing distinguishes that case.
                client
                    .list(path, reqwest_dav::Depth::Number(0))
                    .await
                    .map(|_| ())
                    .map_err(|_| Error::msg(err.to_string()))
            }
        }
    }

    /// Upload a small application data object to an explicit WebDAV path.
    pub async fn put_bytes(&self, path: &str, content: Vec<u8>) -> Result<(), Error> {
        let client = self.get_sync_client(Operation::Upload).await?;
        timeout(Duration::from_secs(TIMEOUT_UPLOAD), client.put(path, content)).await??;
        Ok(())
    }

    /// Download a bounded application data object from an explicit WebDAV path.
    pub async fn get_bytes(&self, path: &str, max_bytes: usize) -> Result<Vec<u8>, Error> {
        let client = self.get_sync_client(Operation::Download).await?;
        timeout(Duration::from_secs(TIMEOUT_DOWNLOAD), async {
            let mut response = client.get(path).await?;
            if response.content_length().is_some_and(|len| len > max_bytes as u64) {
                return Err(Error::msg("WebDAV object exceeds the size limit"));
            }
            let mut content = Vec::new();
            loop {
                match response.chunk().await? {
                    Some(chunk) => {
                        if content.len().saturating_add(chunk.len()) > max_bytes {
                            return Err(Error::msg("WebDAV object exceeds the size limit"));
                        }
                        content.extend_from_slice(&chunk);
                    }
                    None => break,
                }
            }
            Ok(content)
        })
        .await?
    }

    /// List files in an application-owned WebDAV collection.
    pub async fn list_files_at(&self, path: &str) -> Result<Vec<ListFile>, Error> {
        let client = self.get_sync_client(Operation::List).await?;
        let entities = timeout(
            Duration::from_secs(TIMEOUT_LIST),
            client.list(path, reqwest_dav::Depth::Number(1)),
        )
        .await??;
        Ok(entities
            .into_iter()
            .filter_map(|entity| match entity {
                ListEntity::File(file) => Some(file),
                _ => None,
            })
            .collect())
    }
}

pub async fn create_backup() -> Result<(String, PathBuf), Error> {
    let now = chrono::Local::now().format("%Y-%m-%d_%H-%M-%S").to_string();
    let zip_file_name: String = format!("{OS}-backup-{now}.zip").into();
    let zip_path = temp_dir().join(zip_file_name.as_str());

    let mut backup_entries: Vec<(std::string::String, Vec<u8>)> = Vec::new();
    if let Ok(mut entries) = fs::read_dir(dirs::app_profiles_dir()?).await {
        while let Some(entry) = entries.next_entry().await? {
            let path = entry.path();
            if path.is_file() {
                let file_name_os = entry.file_name();
                let file_name = file_name_os
                    .to_str()
                    .ok_or_else(|| anyhow::Error::msg("Invalid file name encoding"))?;
                let backup_path = format!("profiles/{file_name}");
                let file_content = fs::read(&path).await?;
                backup_entries.push((backup_path, file_content));
            }
        }
    }
    backup_entries.push((
        dirs::CLASH_CONFIG.to_string(),
        fs::read(dirs::clash_path()?).await?,
    ));

    let verge_text = fs::read_to_string(dirs::verge_path()?).await?;
    let mut verge_config: serde_json::Value = serde_yaml_ng::from_str(&verge_text)?;
    if let Some(obj) = verge_config.as_object_mut() {
        obj.remove("webdav_username");
        obj.remove("webdav_password");
        obj.remove("webdav_url");
    }
    backup_entries.push((
        dirs::VERGE_CONFIG.to_string(),
        serde_yaml_ng::to_string(&verge_config)?.into_bytes(),
    ));

    let dns_config_path = dirs::app_home_dir()?.join(DNS_CONFIG);
    if dns_config_path.exists() {
        backup_entries.push((DNS_CONFIG.to_string(), fs::read(&dns_config_path).await?));
    }

    backup_entries.push((
        dirs::PROFILE_YAML.to_string(),
        fs::read(dirs::profiles_path()?).await?,
    ));

    match feat::ui_preferences_backup_path().await {
        Ok(Some(path)) => match fs::read(&path).await {
            Ok(bytes) => backup_entries.push((crate::constants::files::UI_PREFERENCES.to_string(), bytes)),
            Err(err) => logging!(warn, Type::Backup, "跳过 UI 偏好备份: {err:#?}"),
        },
        Ok(None) => {}
        Err(err) => logging!(warn, Type::Backup, "跳过 UI 偏好备份: {err:#?}"),
    }

    match feat::proxy_pricing_backup_path().await {
        Ok(Some(path)) => match fs::read(&path).await {
            Ok(bytes) => backup_entries.push((crate::constants::files::PROXY_PRICING.to_string(), bytes)),
            Err(err) => logging!(warn, Type::Backup, "跳过节点价格配置备份: {err:#?}"),
        },
        Ok(None) => {}
        Err(err) => logging!(warn, Type::Backup, "跳过节点价格配置备份: {err:#?}"),
    }

    let zip_path_for_write = zip_path.clone();
    AsyncHandler::spawn_blocking(move || -> Result<(), Error> {
        let file = std::fs::File::create(&zip_path_for_write)?;
        let mut zip = zip::ZipWriter::new(file);
        zip.add_directory("profiles/", SimpleFileOptions::default())?;
        let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (name, content) in backup_entries {
            zip.start_file(name, options)?;
            zip.write_all(&content)?;
        }
        zip.finish()?;
        Ok(())
    })
    .await??;

    Ok((zip_file_name, zip_path))
}
