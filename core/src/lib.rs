use std::{
    fs,
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::PathBuf,
    time::Duration,
};

mod accounts;
mod actions;
mod avatars;
mod compose;
mod floe;
mod manage;
mod ocr;
mod plugins;
mod profile;
mod rooms;
mod secrets;
mod stickers;
mod system;
mod timeline;
mod verification;

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::Arc,
};

pub use accounts::{Account, Login};
use anyhow::{Context, Result};
use futures_util::StreamExt;
pub use manage::{Invite, Pinned};
use matrix_sdk::{
    authentication::matrix::MatrixSession,
    config::SyncSettings,
    encryption::{BackupDownloadStrategy, EncryptionSettings},
    ruma::{api::client::filter::FilterDefinition, OwnedRoomId, OwnedUserId},
    Client,
};
pub use ocr::{ImageText, Word};
pub use plugins::{list_plugins, plugin_dir, Plugin};
pub use profile::{Member, Presence, Profile};
pub use rooms::{Network, RoomKind, RoomSummary, Server};
use serde::{Deserialize, Serialize};
pub use stickers::{Sticker, StickerEdit};
pub use system::{CachedFile, Device, Storage};
pub use timeline::{CustomEmoji, Media, Message, Poll, PollOption, Reaction, Reply};
use tokio::sync::Mutex;
pub use verification::{EmojiItem, VerificationStatus};

/// Lo que queda en disco. El token va al llavero; `session` solo se usa si no hay
/// llavero (o en archivos de versiones anteriores, que se migran).
#[derive(Serialize, Deserialize)]
struct SavedSession {
    homeserver: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session: Option<MatrixSession>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    keyring_user: Option<String>,
}

fn write_session(saved: &SavedSession) -> Result<()> {
    let path = session_file()?;
    let temporary = path.with_extension("tmp");
    fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&temporary)?
        .write_all(&serde_json::to_vec(saved)?)?;
    // Sustitución atómica: un corte no deja el archivo a medias.
    fs::rename(temporary, path)?;
    Ok(())
}

/// Intenta llevar la sesión al llavero; si no se puede, queda en el archivo (0600).
async fn persist(homeserver: String, secrets: secrets::Secrets) -> Result<()> {
    let user = secrets.session.meta.user_id.to_string();
    match secrets::save(&secrets).await {
        Ok(()) => write_session(&SavedSession {
            homeserver,
            session: None,
            keyring_user: Some(user),
        }),
        Err(e) => {
            eprintln!("sin llavero, la sesión queda en un archivo privado: {e:#}");
            anyhow::ensure!(
                secrets.passphrase.is_none(),
                "no se pudo guardar la clave de la base"
            );
            write_session(&SavedSession {
                homeserver,
                session: Some(secrets.session),
                keyring_user: None,
            })
        }
    }
}

#[derive(Serialize, Clone)]
pub struct SyncUpdate {
    pub error: Option<String>,
    pub changed: Vec<String>,
    /// Mensajes recién llegados de otras personas, para notificar.
    pub incoming: Vec<Incoming>,
    pub typing: Vec<Typing>,
}

#[derive(Serialize, Clone)]
pub struct Typing {
    pub room_id: String,
    pub names: Vec<String>,
}

#[derive(Serialize, Clone)]
pub struct Incoming {
    pub room_id: String,
    pub sender: String,
    pub body: String,
}

#[derive(Clone)]
pub struct Session {
    client: Client,
    verification: Arc<Mutex<verification::Flow>>,
    cache: Arc<Mutex<rooms::Cache>>,
    attachments: Arc<Mutex<HashMap<String, timeline::Attachment>>>,
    keys_fetched: Arc<Mutex<HashSet<OwnedRoomId>>>,
    media_index: Arc<Mutex<()>>,
}

pub(crate) fn data_dir() -> Result<PathBuf> {
    Ok(dirs::data_dir()
        .context("sin directorio de datos")?
        .join("beeper-client"))
}

fn session_file() -> Result<PathBuf> {
    Ok(data_dir()?.join("session.json"))
}

async fn build_client(server: &str, passphrase: Option<&str>) -> Result<Client> {
    let dir = data_dir()?;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    Ok(Client::builder()
        .server_name_or_homeserver_url(server)
        .sqlite_store(dir.join("store"), passphrase)
        // Si un mensaje no se descifra, se busca su clave en la copia de seguridad.
        .with_encryption_settings(EncryptionSettings {
            backup_download_strategy: BackupDownloadStrategy::AfterDecryptionFailure,
            ..Default::default()
        })
        .build()
        .await?)
}

impl Session {
    fn new(client: Client) -> Self {
        Self {
            client,
            verification: Arc::default(),
            cache: Arc::default(),
            attachments: Arc::default(),
            keys_fetched: Arc::default(),
            media_index: Arc::default(),
        }
    }

    /// Login estándar de Matrix con usuario y contraseña. La contraseña no se guarda.
    pub async fn login(server: &str, user: &str, password: &str) -> Result<Self> {
        // Sin sesión guardada, un almacén previo es de un intento fallido o antiguo.
        let store = data_dir()?.join("store");
        if store.exists() {
            fs::remove_dir_all(store)?;
        }
        // Si hay llavero, la base nueva se cifra con una clave guardada en él.
        let probe_user = "@prueba:local";
        let usable = secrets::available(probe_user).await;
        let passphrase = if usable {
            Some(secrets::new_passphrase()?)
        } else {
            None
        };
        let client = build_client(server, passphrase.as_deref()).await?;
        client
            .matrix_auth()
            .login_username(user, password)
            .initial_device_display_name("beeper-client")
            .await?;
        let session = client
            .matrix_auth()
            .session()
            .context("el login no devolvió sesión")?;
        persist(
            client.homeserver().to_string(),
            secrets::Secrets {
                session,
                passphrase,
            },
        )
        .await?;
        Ok(Self::new(client))
    }

    /// Recupera la sesión guardada, si la hay.
    pub async fn restore() -> Result<Option<Self>> {
        let path = session_file()?;
        if !path.exists() {
            return Ok(None);
        }
        let saved: SavedSession = serde_json::from_slice(&fs::read(path)?)?;
        let (session, passphrase) = match (saved.session, saved.keyring_user) {
            (_, Some(user)) => {
                let secrets = secrets::load(&user).await?;
                (secrets.session, secrets.passphrase)
            }
            (Some(session), None) => (session, None),
            (None, None) => anyhow::bail!("archivo de sesión incompleto"),
        };
        let client = build_client(&saved.homeserver, passphrase.as_deref()).await?;
        client.restore_session(session.clone()).await?;
        // Una sesión que seguía en el archivo se pasa al llavero.
        let migrate = fs::read_to_string(session_file()?)?.contains("access_token");
        if migrate {
            persist(
                saved.homeserver,
                secrets::Secrets {
                    session,
                    passphrase,
                },
            )
            .await?;
        }
        Ok(Some(Self::new(client)))
    }

    pub fn user_id(&self) -> String {
        self.client
            .user_id()
            .map(ToString::to_string)
            .unwrap_or_default()
    }

    /// Descarga las claves de mensajes antiguos con la recovery key.
    pub async fn recover(&self, recovery_key: &str) -> Result<()> {
        self.client
            .encryption()
            .recovery()
            .recover(recovery_key)
            .await?;
        Ok(())
    }

    fn settings() -> SyncSettings {
        SyncSettings::new()
            .filter(FilterDefinition::with_lazy_loading().into())
            .timeout(Duration::from_secs(30))
    }

    /// Un sync; devuelve las salas que han recibido eventos.
    pub async fn sync_once(&self) -> Result<Vec<String>> {
        Ok(self.sync_update(u64::MAX).await?.changed)
    }

    /// Un sync; `since` es el momento a partir del cual un mensaje cuenta como nuevo.
    async fn sync_update(&self, since: u64) -> Result<SyncUpdate> {
        let response = self.client.sync_once(Self::settings()).await?;
        let changed = self.note_activity(&response).await;
        let mut typing = Vec::new();
        for (room_id, update) in &response.rooms.joined {
            let Some(room) = self.client.get_room(room_id) else {
                continue;
            };
            for event in &update.ephemeral {
                if event.get_field::<String>("type").ok().flatten().as_deref() != Some("m.typing") {
                    continue;
                }
                let content: serde_json::Value = event
                    .get_field("content")
                    .ok()
                    .flatten()
                    .unwrap_or_default();
                let ids = content["user_ids"].as_array().cloned().unwrap_or_default();
                let mut names = Vec::new();
                for user in ids.iter().filter_map(|u| u.as_str()) {
                    let Ok(user) = OwnedUserId::try_from(user) else {
                        continue;
                    };
                    if Some(&*user) != self.client.user_id() {
                        let member = room.get_member_no_sync(&user).await.ok().flatten();
                        names
                            .push(member.map_or_else(|| user.to_string(), |m| m.name().to_owned()));
                    }
                }
                typing.push(Typing {
                    room_id: room_id.to_string(),
                    names,
                });
            }
        }
        let mut incoming = Vec::new();
        for (room_id, update) in &response.rooms.joined {
            let Some(room) = self.client.get_room(room_id) else {
                continue;
            };
            for event in &update.timeline.events {
                let raw = event.raw();
                let kind: Option<String> = raw.get_field("type").ok().flatten();
                let sender: Option<OwnedUserId> = raw.get_field("sender").ok().flatten();
                let timestamp: u64 = raw
                    .get_field("origin_server_ts")
                    .ok()
                    .flatten()
                    .unwrap_or(0);
                let content: serde_json::Value =
                    raw.get_field("content").ok().flatten().unwrap_or_default();
                let message = matches!(
                    kind.as_deref(),
                    Some(
                        "m.room.message"
                            | "m.room.encrypted"
                            | "m.sticker"
                            | "org.matrix.msc3381.poll.start"
                    )
                );
                let edit = content
                    .pointer("/m.relates_to/rel_type")
                    .is_some_and(|r| r == "m.replace");
                let Some(sender) = sender else { continue };
                if !message || edit || timestamp < since || Some(&*sender) == self.client.user_id()
                {
                    continue;
                }
                let name = room.get_member_no_sync(&sender).await.ok().flatten();
                let body = content
                    .get("body")
                    .and_then(|b| b.as_str())
                    .unwrap_or("Mensaje nuevo");
                incoming.push(Incoming {
                    room_id: room_id.to_string(),
                    sender: name.map_or_else(|| sender.to_string(), |m| m.name().to_owned()),
                    body: body.chars().take(160).collect(),
                });
            }
        }
        Ok(SyncUpdate {
            error: None,
            changed,
            incoming,
            typing,
        })
    }

    /// Sincroniza sin parar; llama a `on_update` tras cada respuesta.
    pub async fn sync_forever(&self, on_update: impl Fn(SyncUpdate)) {
        self.watch_verification();
        // La ordenación inicial va en paralelo para no retrasar el sync.
        let activity = async {
            let error = self.load_activity().await.err().map(|e| format!("{e:#}"));
            on_update(SyncUpdate {
                error,
                changed: Vec::new(),
                incoming: Vec::new(),
                typing: Vec::new(),
            });
        };
        // Solo se notifica lo posterior al arranque, no el historial pendiente.
        let started = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(u64::MAX, |d| d.as_millis() as u64);
        let sync = async {
            loop {
                match self.sync_update(started).await {
                    Ok(update) => on_update(update),
                    Err(e) => {
                        on_update(SyncUpdate {
                            error: Some(e.to_string()),
                            changed: Vec::new(),
                            incoming: Vec::new(),
                            typing: Vec::new(),
                        });
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                }
            }
        };
        // Cuando llegan claves, se avisa para volver a leer esas salas.
        let keys = async {
            let Some(stream) = self.client.encryption().room_keys_received_stream().await else {
                return;
            };
            let mut stream = std::pin::pin!(stream);
            while let Some(update) = stream.next().await {
                let Ok(keys) = update else { continue };
                let rooms: BTreeSet<String> = keys.iter().map(|k| k.room_id.to_string()).collect();
                on_update(SyncUpdate {
                    error: None,
                    changed: rooms.into_iter().collect(),
                    incoming: Vec::new(),
                    typing: Vec::new(),
                });
            }
        };
        tokio::join!(activity, sync, keys);
    }
}
