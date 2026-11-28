//! Editar, reenviar y fijar mensajes; archivar, bloquear, solicitudes, miembros y grupos.
//!
//! Las acciones que dependen del puente usan sus eventos `com.beeper.*` (mautrix).

use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, ensure, Context, Result};
use matrix_sdk::{
    room::edit::EditedContent,
    ruma::{
        api::client::{receipt::create_receipt::v3::ReceiptType, room::create_room},
        events::{
            receipt::ReceiptThread, room::message::RoomMessageEventContentWithoutRelation,
            AnyRoomAccountDataEventContent, RoomAccountDataEventType,
        },
        serde::Raw,
        EventId, RoomId, UserId,
    },
    Room,
};
use serde::Serialize;
use serde_json::{json, Value};

use crate::Session;

#[derive(Serialize)]
pub struct Pinned {
    pub id: String,
    pub sender: String,
    pub text: String,
}

#[derive(Serialize)]
pub struct Invite {
    pub id: String,
    pub name: String,
    pub inviter: Option<String>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// Contenido de un mensaje tal como debe reenviarse: sin respuestas ni menciones.
fn forwardable(mut content: Value) -> Option<Value> {
    // Si se editó, vale la versión nueva.
    if let Some(new) = content.get("m.new_content").cloned() {
        content = new;
    }
    let object = content.as_object_mut()?;
    for key in [
        "m.relates_to",
        "m.mentions",
        "com.beeper.disappearing_timer",
        "m.new_content",
    ] {
        object.remove(key);
    }
    // Un mensaje borrado se queda sin contenido.
    (!object.is_empty()).then_some(content)
}

impl Session {
    fn known_room(&self, room_id: &str) -> Result<Room> {
        self.client
            .get_room(&RoomId::parse(room_id)?)
            .context("sala desconocida")
    }

    /// Evento descifrado como JSON.
    async fn event_json(&self, room: &Room, event_id: &str) -> Result<Value> {
        let event = room
            .load_or_fetch_event(&EventId::parse(event_id)?, None)
            .await?;
        Ok(serde_json::from_str(event.raw().json().get())?)
    }

    pub async fn edit_message(&self, room_id: &str, event_id: &str, text: &str) -> Result<()> {
        ensure!(!text.trim().is_empty(), "el mensaje no puede quedar vacío");
        let room = self.known_room(room_id)?;
        let content =
            EditedContent::RoomMessage(RoomMessageEventContentWithoutRelation::text_plain(text));
        let edit = room
            .make_edit_event(&EventId::parse(event_id)?, content)
            .await?;
        room.send(edit).await?;
        Ok(())
    }

    /// Reenvía mensajes, en orden, a otro chat. Los adjuntos no se vuelven a subir.
    pub async fn forward(&self, from: &str, event_ids: &[String], to: &str) -> Result<usize> {
        let source = self.known_room(from)?;
        let target = self.known_room(to)?;
        let mut sent = 0;
        for id in event_ids {
            let event = self.event_json(&source, id).await?;
            let kind = event["type"].as_str().unwrap_or_default();
            if !matches!(kind, "m.room.message" | "m.sticker") {
                continue;
            }
            // Una edición posterior no viene en el evento original.
            let Some(content) = forwardable(event["content"].clone()) else {
                continue;
            };
            target.send_raw(kind, content).await?;
            sent += 1;
        }
        ensure!(sent > 0, "no hay nada que se pueda reenviar");
        Ok(sent)
    }

    pub async fn set_pinned_message(
        &self,
        room_id: &str,
        event_id: &str,
        pinned: bool,
    ) -> Result<()> {
        let room = self.known_room(room_id)?;
        let event = EventId::parse(event_id)?;
        if pinned {
            room.pin_event(&event).await?;
        } else {
            room.unpin_event(&event).await?;
        }
        Ok(())
    }

    pub async fn pinned_messages(&self, room_id: &str) -> Result<Vec<Pinned>> {
        let room = self.known_room(room_id)?;
        let mut out = Vec::new();
        for id in room
            .pinned_event_ids()
            .unwrap_or_default()
            .into_iter()
            .rev()
            .take(20)
        {
            let Ok(event) = self.event_json(&room, id.as_str()).await else {
                continue;
            };
            let sender = event["sender"].as_str().unwrap_or_default();
            let name = match UserId::parse(sender) {
                Ok(user) => room
                    .get_member_no_sync(&user)
                    .await?
                    .map(|m| m.name().to_owned()),
                Err(_) => None,
            };
            let text = event["content"]["body"].as_str().unwrap_or("Mensaje");
            out.push(Pinned {
                id: id.to_string(),
                sender: name.unwrap_or_else(|| sender.to_owned()),
                text: text.chars().take(160).collect(),
            });
        }
        Ok(out)
    }

    /// Marca como leído hasta `event_id`. Con `public` los demás ven la confirmación.
    pub async fn mark_read(&self, room_id: &str, event_id: &str, public: bool) -> Result<()> {
        let room = self.known_room(room_id)?;
        let kind = if public {
            ReceiptType::Read
        } else {
            ReceiptType::ReadPrivate
        };
        room.send_single_receipt(kind, ReceiptThread::Unthreaded, EventId::parse(event_id)?)
            .await?;
        if room.is_marked_unread() {
            room.set_unread_flag(false).await?;
        }
        Ok(())
    }

    async fn set_room_data(&self, room: &Room, kind: &str, content: Value) -> Result<()> {
        let raw: Raw<AnyRoomAccountDataEventContent> = Raw::new(&content)?.cast_unchecked();
        room.set_account_data_raw(RoomAccountDataEventType::from(kind), raw)
            .await?;
        Ok(())
    }

    pub async fn set_archived(&self, room_id: &str, archived: bool) -> Result<()> {
        let room = self.known_room(room_id)?;
        let mut content = json!({"updated_ts": now_ms()});
        if archived {
            content["at_ts"] = json!(now_ms());
            // Beeper ordena además por su propio contador de eventos.
            if let Some(last) = self.last_event_id(room.room_id()).await {
                let order =
                    self.event_json(&room, &last).await?["unsigned"]["com.beeper.hs.order"].clone();
                if !order.is_null() {
                    content["at_order"] = order;
                }
            }
        }
        self.set_room_data(&room, "com.beeper.inbox.done", content)
            .await
    }

    /// Silencio como lo guarda Beeper, además de la regla estándar de Matrix.
    pub(crate) async fn set_beeper_mute(&self, room: &Room, muted: bool) -> Result<()> {
        let content = if muted {
            json!({"muted_until": -1})
        } else {
            json!({})
        };
        self.set_room_data(room, "com.beeper.mute", content).await
    }

    pub async fn block(&self, room_id: &str, block: bool) -> Result<()> {
        let room = self.known_room(room_id)?;
        room.send_raw("com.beeper.block_user", json!({"block": block}))
            .await?;
        Ok(())
    }

    pub async fn accept_request(&self, room_id: &str) -> Result<()> {
        let room = self.known_room(room_id)?;
        room.send_raw("com.beeper.accept_message_request", json!({}))
            .await?;
        Ok(())
    }

    /// Pide al puente borrar el chat en la red. No deshace nada en los demás.
    pub async fn delete_chat(&self, room_id: &str, request: bool) -> Result<()> {
        let room = self.known_room(room_id)?;
        let content = json!({"from_message_request": request});
        room.send_raw("com.beeper.delete_chat", content).await?;
        Ok(())
    }

    /// `millis` a cero desactiva los mensajes temporales.
    pub async fn set_disappearing(&self, room_id: &str, millis: u64) -> Result<()> {
        let room = self.known_room(room_id)?;
        let content = if millis == 0 {
            json!({})
        } else {
            json!({"type": "after_send", "timer": millis})
        };
        room.send_state_event_raw("com.beeper.disappearing_timer", "", content)
            .await
            .context("la red no deja cambiarlo en este chat")?;
        Ok(())
    }

    pub async fn report(&self, room_id: &str, event_id: &str, reason: &str) -> Result<()> {
        let room = self.known_room(room_id)?;
        let reason = Some(reason.trim().to_owned()).filter(|r| !r.is_empty());
        room.report_content(EventId::parse(event_id)?, reason)
            .await?;
        Ok(())
    }

    /// Tema, quién puede escribir e invitar, y cómo se entra.
    pub async fn room_settings(&self, room_id: &str) -> Result<Value> {
        let room = self.known_room(room_id)?;
        let levels = room.power_levels().await?;
        let rules = crate::rooms::state_json(&room, "m.room.join_rules").await;
        Ok(json!({
            "topic": room.topic().unwrap_or_default(),
            "only_admins_write": i64::from(levels.events_default) > 0,
            "only_admins_invite": i64::from(levels.invite) > 0,
            "join_rule": rules.first().and_then(|e| e.pointer("/content/join_rule")).cloned(),
        }))
    }

    pub async fn set_room_setting(&self, room_id: &str, setting: &str, value: &str) -> Result<()> {
        let room = self.known_room(room_id)?;
        let flag = value == "true";
        match setting {
            "topic" => {
                room.set_room_topic(value).await?;
            }
            "only_admins_write" | "only_admins_invite" => {
                let mut content = crate::rooms::state_json(&room, "m.room.power_levels")
                    .await
                    .into_iter()
                    .find_map(|e| e.get("content").cloned())
                    .context("la sala no tiene permisos definidos")?;
                let key = if setting == "only_admins_write" {
                    "events_default"
                } else {
                    "invite"
                };
                content[key] = json!(if flag { 50 } else { 0 });
                room.send_state_event_raw("m.room.power_levels", "", content)
                    .await?;
            }
            "join_rule" => {
                ensure!(
                    matches!(value, "invite" | "public" | "knock"),
                    "regla no válida"
                );
                room.send_state_event_raw("m.room.join_rules", "", json!({"join_rule": value}))
                    .await?;
            }
            _ => bail!("ajuste desconocido"),
        }
        Ok(())
    }

    pub async fn set_room_avatar(&self, room_id: &str, mime: &str, data: Vec<u8>) -> Result<()> {
        let room = self.known_room(room_id)?;
        let mime: mime::Mime = mime.parse().context("tipo de imagen no válido")?;
        ensure!(mime.type_() == mime::IMAGE, "solo se admiten imágenes");
        room.upload_avatar(&mime, data, None).await?;
        Ok(())
    }

    pub async fn leave(&self, room_id: &str) -> Result<()> {
        self.known_room(room_id)?.leave().await?;
        Ok(())
    }

    pub async fn rename(&self, room_id: &str, name: &str) -> Result<()> {
        ensure!(!name.trim().is_empty(), "falta el nombre");
        self.known_room(room_id)?
            .set_name(name.trim().to_owned())
            .await?;
        Ok(())
    }

    /// invite o kick.
    pub async fn member_action(&self, room_id: &str, user_id: &str, action: &str) -> Result<()> {
        let room = self.known_room(room_id)?;
        let user =
            UserId::parse(user_id.trim()).context("identificador no válido (@usuario:servidor)")?;
        match action {
            "invite" => room.invite_user_by_id(&user).await?,
            "kick" => room.kick_user(&user, None).await?,
            _ => bail!("acción desconocida"),
        }
        Ok(())
    }

    /// Chat o grupo nuevo en Matrix. Un solo invitado y sin nombre es un chat directo.
    pub async fn create_chat(&self, name: &str, invites: &[String]) -> Result<String> {
        let users = invites
            .iter()
            .map(|u| {
                UserId::parse(u.trim()).with_context(|| format!("identificador no válido: {u}"))
            })
            .collect::<Result<Vec<_>>>()?;
        ensure!(!users.is_empty(), "falta a quién invitar");
        if users.len() == 1 && name.trim().is_empty() {
            return Ok(self
                .client
                .create_dm(&users[0])
                .await?
                .room_id()
                .to_string());
        }
        let mut request = create_room::v3::Request::new();
        request.name = Some(name.trim().to_owned()).filter(|n| !n.is_empty());
        request.invite = users;
        request.preset = Some(create_room::v3::RoomPreset::PrivateChat);
        let room = self.client.create_room(request).await?;
        room.enable_encryption().await?;
        Ok(room.room_id().to_string())
    }

    pub async fn invites(&self) -> Vec<Invite> {
        let mut out = Vec::new();
        for room in self.client.invited_rooms() {
            let name = room.display_name().await.map(|n| n.to_string());
            let inviter = room.invite_details().await.ok().and_then(|d| d.inviter);
            out.push(Invite {
                id: room.room_id().to_string(),
                name: name.unwrap_or_else(|_| room.room_id().to_string()),
                inviter: inviter.map(|m| m.name().to_owned()),
            });
        }
        out
    }

    pub async fn answer_invite(&self, room_id: &str, accept: bool) -> Result<()> {
        let id = RoomId::parse(room_id)?;
        let room = self
            .client
            .get_room(&id)
            .context("invitación no encontrada")?;
        if accept {
            room.join().await?;
        } else {
            room.leave().await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwards_without_relations() {
        let content = json!({"msgtype": "m.text", "body": "hola",
            "m.relates_to": {"m.in_reply_to": {"event_id": "$a"}}, "m.mentions": {}});
        assert_eq!(
            forwardable(content).unwrap(),
            json!({"msgtype": "m.text", "body": "hola"})
        );
        assert!(forwardable(json!({})).is_none());
    }
}
