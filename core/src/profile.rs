//! Ficha de un chat y gestión de las cuentas conectadas a través de los puentes.

use anyhow::{Context, Result};
use matrix_sdk::{
    ruma::{api::client::presence::get_presence, RoomId, UserId},
    RoomMemberships,
};
use serde::Serialize;

use crate::{Message, Network, Session};

#[derive(Serialize)]
pub struct Member {
    pub id: String,
    pub name: String,
    pub avatar: Option<String>,
}

#[derive(Serialize)]
pub struct Presence {
    pub state: String,
    pub last_active_ms_ago: Option<u64>,
    pub status: Option<String>,
}

#[derive(Serialize)]
pub struct Profile {
    pub network: Network,
    pub group: bool,
    pub topic: Option<String>,
    pub encrypted: bool,
    pub members: Vec<Member>,
    /// Solo en chats directos y si el servidor la comparte.
    pub presence: Option<Presence>,
}

impl Session {
    pub async fn profile(&self, room_id: &str) -> Result<Profile> {
        let room = self
            .client
            .get_room(&RoomId::parse(room_id)?)
            .context("sala desconocida")?;
        let meta = self.meta_of(&room).await;
        let service = room.service_members().unwrap_or_default();
        let members: Vec<Member> = room
            .members(RoomMemberships::ACTIVE)
            .await?
            .iter()
            .filter(|m| {
                Some(m.user_id()) != self.client.user_id()
                    && !service.contains(m.user_id())
                    && Some(m.user_id().as_str()) != meta.bridge_bot.as_deref()
            })
            .map(|m| Member {
                id: m.user_id().to_string(),
                name: m.name().to_owned(),
                avatar: m.avatar_url().map(ToString::to_string),
            })
            .collect();

        let mut presence = None;
        if let (false, [only]) = (meta.group, members.as_slice()) {
            let request = get_presence::v3::Request::new(UserId::parse(&only.id)?);
            // Muchos puentes no publican presencia: un error aquí no es un fallo.
            if let Ok(response) = self.client.send(request).await {
                presence = Some(Presence {
                    state: response.presence.to_string(),
                    last_active_ms_ago: response.last_active_ago.map(|d| d.as_millis() as u64),
                    status: response.status_msg,
                });
            }
        }
        Ok(Profile {
            network: meta.network,
            group: meta.group,
            topic: room.topic(),
            encrypted: room.encryption_state().is_encrypted(),
            members,
            presence,
        })
    }

    /// Adjuntos entre los mensajes recientes del chat.
    pub async fn shared_media(&self, room_id: &str) -> Result<Vec<Message>> {
        let mut all = self.history(room_id, 300).await?;
        all.retain(|m| m.media.is_some());
        all.reverse();
        Ok(all)
    }
}
