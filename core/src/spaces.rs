//! Espacios (carpetas de chats) propios, unirse por dirección e hilos.

use anyhow::{ensure, Context, Result};
use matrix_sdk::{
    ruma::{
        api::client::room::create_room, room::RoomType, serde::Raw, EventId, RoomId, RoomOrAliasId,
    },
    Room,
};
use serde::Serialize;
use serde_json::{json, Value};

use crate::Session;

#[derive(Serialize)]
pub struct Space {
    pub id: String,
    pub name: String,
    pub rooms: Vec<String>,
}

/// Identificadores de los hijos activos: un hijo quitado queda sin `via`.
fn children(events: &[Value]) -> Vec<String> {
    events
        .iter()
        .filter(|e| {
            e.pointer("/content/via")
                .and_then(Value::as_array)
                .is_some_and(|v| !v.is_empty())
        })
        .filter_map(|e| e["state_key"].as_str().map(ToOwned::to_owned))
        .collect()
}

fn thread_content(text: &str, root: &str, last: &str) -> Value {
    json!({
        "msgtype": "m.text",
        "body": text,
        "m.relates_to": {
            "rel_type": "m.thread",
            "event_id": root,
            // Para clientes sin hilos se ve como respuesta al último.
            "is_falling_back": true,
            "m.in_reply_to": {"event_id": last},
        },
    })
}

impl Session {
    async fn own_space(&self, room: &Room) -> bool {
        if !room.is_space() {
            return false;
        }
        // Beeper crea espacios por puente: solo interesan los hechos por nosotros.
        let create = crate::rooms::state_json(room, "m.room.create").await;
        let me = self.client.user_id().map(ToString::to_string);
        create
            .first()
            .and_then(|e| e["sender"].as_str().map(ToOwned::to_owned))
            == me
    }

    pub async fn spaces(&self) -> Vec<Space> {
        let mut out = Vec::new();
        for room in self.client.joined_rooms() {
            if !self.own_space(&room).await {
                continue;
            }
            let name = room.display_name().await.map(|n| n.to_string());
            out.push(Space {
                id: room.room_id().to_string(),
                name: name.unwrap_or_else(|_| "Carpeta".into()),
                rooms: children(&crate::rooms::state_json(&room, "m.space.child").await),
            });
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }

    pub async fn create_space(&self, name: &str) -> Result<String> {
        ensure!(!name.trim().is_empty(), "falta el nombre");
        let mut creation = create_room::v3::CreationContent::new();
        creation.room_type = Some(RoomType::Space);
        let mut request = create_room::v3::Request::new();
        request.name = Some(name.trim().to_owned());
        request.preset = Some(create_room::v3::RoomPreset::PrivateChat);
        request.creation_content = Some(Raw::new(&creation)?);
        Ok(self
            .client
            .create_room(request)
            .await?
            .room_id()
            .to_string())
    }

    pub async fn set_space_child(&self, space: &str, room: &str, add: bool) -> Result<()> {
        let space = self
            .client
            .get_room(&RoomId::parse(space)?)
            .context("carpeta no encontrada")?;
        let child = RoomId::parse(room)?;
        let server = self
            .client
            .user_id()
            .context("sin sesión")?
            .server_name()
            .to_string();
        let content = if add {
            json!({"via": [server]})
        } else {
            json!({})
        };
        space
            .send_state_event_raw("m.space.child", child.as_str(), content)
            .await?;
        Ok(())
    }

    pub async fn delete_space(&self, space: &str) -> Result<()> {
        let room = self
            .client
            .get_room(&RoomId::parse(space)?)
            .context("carpeta no encontrada")?;
        ensure!(
            self.own_space(&room).await,
            "solo se pueden borrar tus carpetas"
        );
        room.leave().await?;
        Ok(())
    }

    /// Entra en una sala o espacio público o con invitación, por `#alias:servidor` o id.
    pub async fn join_address(&self, address: &str) -> Result<String> {
        let id =
            RoomOrAliasId::parse(address.trim()).context("dirección no válida (#sala:servidor)")?;
        let room = self.client.join_room_by_id_or_alias(&id, &[]).await?;
        Ok(room.room_id().to_string())
    }

    pub async fn send_thread(
        &self,
        room_id: &str,
        text: &str,
        root: &str,
        last: &str,
    ) -> Result<()> {
        EventId::parse(root)?;
        EventId::parse(last)?;
        ensure!(!text.trim().is_empty(), "mensaje vacío");
        let room = self
            .client
            .get_room(&RoomId::parse(room_id)?)
            .context("sala desconocida")?;
        room.send_raw("m.room.message", thread_content(text, root, last))
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_active_children_and_builds_thread_replies() {
        let events = [
            json!({"state_key": "!a:x", "content": {"via": ["x"]}}),
            json!({"state_key": "!b:x", "content": {}}),
        ];
        assert_eq!(children(&events), ["!a:x"]);
        let reply = thread_content("hola", "$r", "$l");
        assert_eq!(reply["m.relates_to"]["rel_type"], "m.thread");
        assert_eq!(reply["m.relates_to"]["m.in_reply_to"]["event_id"], "$l");
    }
}
