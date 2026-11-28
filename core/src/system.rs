//! Almacenamiento local y sesiones abiertas de la cuenta.

use std::collections::HashMap;

use anyhow::{bail, Context, Result};
use matrix_sdk::ruma::{
    api::client::uiaa::{AuthData, Password, UserIdentifier},
    MxcUri, OwnedDeviceId,
};
use serde::{Deserialize, Serialize};

use crate::Session;

/// Un adjunto descargado. El SDK no sabe a qué chat pertenece cada medio.
#[derive(Serialize, Deserialize, Clone)]
pub struct CachedFile {
    pub uri: String,
    pub room: String,
    pub kind: String,
    pub name: String,
    pub size: u64,
}

#[derive(Serialize)]
pub struct Storage {
    /// Nombre y bytes de cada base de datos local.
    pub databases: Vec<(&'static str, u64)>,
    pub files: Vec<CachedFile>,
}

#[derive(Serialize)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub last_seen_ip: Option<String>,
    pub last_seen: Option<u64>,
    pub current: bool,
    pub verified: bool,
}

fn index_file() -> Result<std::path::PathBuf> {
    Ok(crate::data_dir()?.join("media-index.json"))
}

fn read_index() -> HashMap<String, CachedFile> {
    let bytes = index_file().ok().and_then(|p| std::fs::read(p).ok());
    bytes
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn write_index(index: &HashMap<String, CachedFile>) -> Result<()> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(index_file()?)?
        .write_all(&serde_json::to_vec(index)?)?;
    Ok(())
}

impl Session {
    /// Anota un adjunto descargado para poder contarlo y borrarlo por chat.
    pub(crate) async fn remember_file(&self, file: CachedFile) {
        let _guard = self.media_index.lock().await;
        let mut index = read_index();
        index.insert(file.uri.clone(), file);
        if let Err(e) = write_index(&index) {
            eprintln!("no se pudo anotar el adjunto: {e}");
        }
    }

    pub async fn storage(&self) -> Result<Storage> {
        let sizes = self.client.get_store_sizes().await?;
        let databases = [
            ("Imágenes, audios y archivos", sizes.media_store),
            ("Mensajes en caché", sizes.event_cache_store),
            ("Salas y contactos", sizes.state_store),
            ("Claves de cifrado", sizes.crypto_store),
        ]
        .into_iter()
        .map(|(name, size)| (name, size.unwrap_or_default() as u64))
        .collect();
        let mut files: Vec<CachedFile> = read_index().into_values().collect();
        files.sort_by_key(|f| std::cmp::Reverse(f.size));
        Ok(Storage { databases, files })
    }

    /// Borra de la caché los adjuntos anotados que cumplan el filtro; `None` es todo.
    /// Se podrán volver a descargar.
    pub async fn clear_cache(&self, room: Option<&str>, kind: Option<&str>) -> Result<usize> {
        let _guard = self.media_index.lock().await;
        let mut index = read_index();
        let matching: Vec<String> = index
            .values()
            .filter(|f| room.is_none_or(|r| f.room == r) && kind.is_none_or(|k| f.kind == k))
            .map(|f| f.uri.clone())
            .collect();
        for uri in &matching {
            let mxc: &MxcUri = uri.as_str().into();
            self.client
                .media()
                .remove_media_content_for_uri(mxc)
                .await?;
            index.remove(uri);
        }
        write_index(&index)?;
        self.client.optimize_stores().await?;
        Ok(matching.len())
    }

    pub async fn devices(&self) -> Result<Vec<Device>> {
        let me = self.client.user_id().context("sin sesión")?;
        let current = self.client.device_id();
        let crypto = self.client.encryption().get_user_devices(me).await?;
        let mut out: Vec<Device> = self
            .client
            .devices()
            .await?
            .devices
            .into_iter()
            .map(|d| Device {
                current: Some(&*d.device_id) == current,
                verified: crypto
                    .get(&d.device_id)
                    .is_some_and(|c| c.is_verified_with_cross_signing()),
                name: d.display_name.unwrap_or_else(|| "Sin nombre".into()),
                last_seen_ip: d.last_seen_ip,
                last_seen: d.last_seen_ts.map(|t| u64::from(t.0)),
                id: d.device_id.to_string(),
            })
            .collect();
        out.sort_by_key(|d| (!d.current, std::cmp::Reverse(d.last_seen)));
        Ok(out)
    }

    /// Cierra otra sesión. El servidor exige volver a escribir la contraseña.
    pub async fn delete_device(&self, device_id: &str, password: &str) -> Result<()> {
        if self
            .client
            .device_id()
            .is_some_and(|d| d.as_str() == device_id)
        {
            bail!("para cerrar esta sesión usa «Cerrar sesión»");
        }
        let id: OwnedDeviceId = device_id.into();
        let ids = [id];
        let Err(error) = self.client.delete_devices(&ids, None).await else {
            return Ok(());
        };
        let info = error
            .as_uiaa_response()
            .context("el servidor rechazó la petición")?;
        let user = self.client.user_id().context("sin sesión")?.to_owned();
        let mut auth = Password::new(UserIdentifier::Matrix(user.into()), password.to_owned());
        auth.session = info.session.clone();
        self.client
            .delete_devices(&ids, Some(AuthData::Password(auth)))
            .await
            .context("no se pudo cerrar la sesión; ¿contraseña correcta?")?;
        Ok(())
    }

    /// Cierra la sesión de este equipo y borra la copia local.
    pub async fn logout(&self) -> Result<()> {
        let user = self.client.user_id().map(ToString::to_string);
        self.client.logout().await?;
        if let Some(user) = user {
            crate::secrets::delete(&user).await;
        }
        let dir = crate::data_dir()?;
        let _ = std::fs::remove_file(dir.join("session.json"));
        let _ = std::fs::remove_file(index_file()?);
        let _ = std::fs::remove_dir_all(dir.join("store"));
        Ok(())
    }

    /// Avisa (o deja de avisar) de que estamos escribiendo.
    pub async fn set_typing(&self, room_id: &str, typing: bool) -> Result<()> {
        let id = matrix_sdk::ruma::RoomId::parse(room_id)?;
        self.client
            .get_room(&id)
            .context("sala desconocida")?
            .typing_notice(typing)
            .await?;
        Ok(())
    }
}
