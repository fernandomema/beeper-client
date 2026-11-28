//! Descarga de avatares como URL `data:` para la interfaz.

use anyhow::Result;
use base64::{engine::general_purpose::STANDARD, Engine};
use matrix_sdk::{
    media::{MediaFormat, MediaRequestParameters, MediaThumbnailSettings},
    ruma::{events::room::MediaSource, MxcUri, OwnedMxcUri, RoomId, UInt},
    Room, RoomMemberships,
};

use crate::Session;

const MAX_BYTES: usize = 2 * 1024 * 1024;

fn mime(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', ..] => Some("image/png"),
        [0xFF, 0xD8, 0xFF, ..] => Some("image/jpeg"),
        [b'G', b'I', b'F', b'8', ..] => Some("image/gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        _ => None,
    }
}

impl Session {
    /// Imagen de un `mxc://`, en miniatura si el servidor sabe generarla.
    pub async fn media_data_url(&self, uri: &str) -> Result<Option<String>> {
        let uri: &MxcUri = uri.into();
        if !uri.is_valid() {
            return Ok(None);
        }
        let side = UInt::from(96u32);
        let formats = [
            MediaFormat::Thumbnail(MediaThumbnailSettings::new(side, side)),
            MediaFormat::File,
        ];
        let mut last_error = None;
        for format in formats {
            let request = MediaRequestParameters {
                source: MediaSource::Plain(uri.to_owned()),
                format,
            };
            match self.client.media().get_media_content(&request, true).await {
                Ok(bytes) if bytes.len() <= MAX_BYTES => {
                    if let Some(mime) = mime(&bytes) {
                        let data = STANDARD.encode(&bytes);
                        return Ok(Some(format!("data:{mime};base64,{data}")));
                    }
                }
                Ok(_) => {}
                Err(e) => last_error = Some(e),
            }
        }
        match last_error {
            Some(e) => Err(e.into()),
            None => Ok(None),
        }
    }

    /// Avatar de un chat: el de la sala, el que da el puente o el del contacto.
    pub async fn room_avatar(&self, room_id: &str) -> Result<Option<String>> {
        let room_id = RoomId::parse(room_id)?;
        let Some(room) = self.client.get_room(&room_id) else {
            return Ok(None);
        };
        let meta = self.meta_of(&room).await;
        let uri = match room.avatar_url().or(meta.avatar) {
            Some(uri) => Some(uri),
            None if !meta.group => {
                self.contact_avatar(&room, meta.bridge_bot.as_deref())
                    .await?
            }
            None => None,
        };
        match uri {
            Some(uri) => self.media_data_url(uri.as_str()).await,
            None => Ok(None),
        }
    }

    /// En un chat directo, el avatar de la otra persona (sin contar los bots del puente).
    async fn contact_avatar(&self, room: &Room, bot: Option<&str>) -> Result<Option<OwnedMxcUri>> {
        let mut members = room.members_no_sync(RoomMemberships::ACTIVE).await?;
        // Con la carga perezosa puede que aún no tengamos a los miembros.
        if members.len() < 2 {
            members = room.members(RoomMemberships::ACTIVE).await?;
        }
        let service = room.service_members().unwrap_or_default();
        let others: Vec<_> = members
            .iter()
            .filter(|m| {
                Some(m.user_id()) != self.client.user_id()
                    && !service.contains(m.user_id())
                    && Some(m.user_id().as_str()) != bot
            })
            .collect();
        // Puede aparecer además nuestro propio usuario "fantasma" del puente.
        let name = room.display_name().await?.to_string();
        let contact = others
            .iter()
            .find(|m| m.display_name() == Some(name.as_str()))
            .or(match others.as_slice() {
                [only] => Some(only),
                _ => None,
            });
        Ok(contact.and_then(|m| m.avatar_url().map(ToOwned::to_owned)))
    }
}
