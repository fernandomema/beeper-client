//! Acciones sobre un chat y datos de cuenta propios de Beeper.

use anyhow::{bail, Context, Result};
use matrix_sdk::{
    notification_settings::RoomNotificationMode,
    ruma::{
        api::client::receipt::create_receipt::v3::ReceiptType,
        events::{
            receipt::ReceiptThread, AnyGlobalAccountDataEventContent, GlobalAccountDataEventType,
        },
        serde::Raw,
        EventId, RoomId,
    },
};
use serde_json::{json, Value};

use crate::Session;

const FAVOURITES: &str = "com.beeper.favourites_order";
/// Chats unificados. Es un dato propio de este cliente, sincronizado en la cuenta.
const MERGED: &str = "dev.beeperclient.merged";

impl Session {
    /// Contenido de un dato de cuenta global, o `Null` si no existe.
    pub(crate) async fn account_data(&self, kind: &str) -> Value {
        let kind = GlobalAccountDataEventType::from(kind);
        let raw = self
            .client
            .account()
            .account_data_raw(kind)
            .await
            .ok()
            .flatten();
        raw.and_then(|r| serde_json::from_str(r.json().get()).ok())
            .unwrap_or_default()
    }

    /// Chats fijados, en el orden que usa Beeper.
    pub(crate) async fn favourites_order(&self) -> Vec<String> {
        let data = self.account_data(FAVOURITES).await;
        let list = data.get("Inbox").and_then(Value::as_array);
        list.into_iter()
            .flatten()
            .filter_map(|v| v.as_str().map(ToOwned::to_owned))
            .collect()
    }

    /// Añade o quita un chat de la lista ordenada sin tocar lo demás.
    async fn set_favourite_order(&self, room_id: &str, pinned: bool) -> Result<()> {
        let kind = GlobalAccountDataEventType::from(FAVOURITES);
        // Se lee del servidor para no pisar cambios recientes de otro dispositivo.
        let current = self
            .client
            .account()
            .fetch_account_data(kind.clone())
            .await?;
        let mut data: Value = match current {
            Some(raw) => serde_json::from_str(raw.json().get())?,
            None => json!({}),
        };
        let object = data.as_object_mut().context("lista de fijados no válida")?;
        let list = object.entry("Inbox").or_insert_with(|| json!([]));
        let list = list.as_array_mut().context("lista de fijados no válida")?;
        list.retain(|v| v.as_str() != Some(room_id));
        if pinned {
            list.push(json!(room_id));
        }
        let raw: Raw<AnyGlobalAccountDataEventContent> = Raw::new(&data)?.cast_unchecked();
        self.client
            .account()
            .set_account_data_raw(kind, raw)
            .await?;
        Ok(())
    }

    /// Grupos de salas que se muestran como un solo chat.
    pub async fn merged_chats(&self) -> Vec<Vec<String>> {
        let data = self.account_data(MERGED).await;
        serde_json::from_value(data.get("groups").cloned().unwrap_or_default()).unwrap_or_default()
    }

    /// Hace que `room_id` dé nombre y avatar al grupo: pasa a ser el primero.
    pub async fn set_primary_chat(&self, room_id: &str) -> Result<Vec<Vec<String>>> {
        self.edit_groups(|groups| make_primary(groups, room_id))
            .await
    }

    async fn edit_groups(
        &self,
        edit: impl FnOnce(&mut Vec<Vec<String>>),
    ) -> Result<Vec<Vec<String>>> {
        let kind = GlobalAccountDataEventType::from(MERGED);
        let current = self
            .client
            .account()
            .fetch_account_data(kind.clone())
            .await?;
        let mut groups: Vec<Vec<String>> = match current {
            Some(raw) => {
                let value: Value = serde_json::from_str(raw.json().get())?;
                serde_json::from_value(value.get("groups").cloned().unwrap_or_default())?
            }
            None => Vec::new(),
        };
        edit(&mut groups);
        let data = json!({ "groups": groups });
        let raw: Raw<AnyGlobalAccountDataEventContent> = Raw::new(&data)?.cast_unchecked();
        self.client
            .account()
            .set_account_data_raw(kind, raw)
            .await?;
        Ok(groups)
    }

    /// Une `room_id` con `others`, o lo separa si la lista está vacía.
    pub async fn merge_chats(&self, room_id: &str, others: &[String]) -> Result<Vec<Vec<String>>> {
        RoomId::parse(room_id)?;
        for other in others {
            RoomId::parse(other)?;
        }
        self.edit_groups(|groups| {
            // Sin otras salas, se separa esta de su grupo.
            if others.is_empty() {
                regroup(groups, room_id, None);
            }
            for other in others {
                regroup(groups, room_id, Some(other));
            }
        })
        .await
    }

    /// pin, unpin, mute, unmute, read o unread.
    pub async fn room_action(&self, room_id: &str, action: &str) -> Result<()> {
        let id = RoomId::parse(room_id)?;
        let room = self.client.get_room(&id).context("sala desconocida")?;
        match action {
            "pin" | "unpin" => {
                let pinned = action == "pin";
                room.set_is_favourite(pinned, None).await?;
                self.set_favourite_order(room_id, pinned).await?;
            }
            "mute" => {
                let settings = self.client.notification_settings().await;
                settings
                    .set_room_notification_mode(&id, RoomNotificationMode::Mute)
                    .await?;
                self.set_beeper_mute(&room, true).await?;
            }
            "unmute" => {
                let settings = self.client.notification_settings().await;
                settings.delete_user_defined_room_rules(&id).await?;
                self.set_beeper_mute(&room, false).await?;
            }
            "read" => {
                let last = self.last_event_id(&id).await;
                if let Some(event_id) = last.and_then(|e| EventId::parse(e).ok()) {
                    // Lectura privada: los contactos no reciben confirmación.
                    room.send_single_receipt(
                        ReceiptType::ReadPrivate,
                        ReceiptThread::Unthreaded,
                        event_id,
                    )
                    .await?;
                }
                room.set_unread_flag(false).await?;
            }
            "unread" => room.set_unread_flag(true).await?,
            _ => bail!("acción desconocida"),
        }
        Ok(())
    }
}

fn make_primary(groups: &mut [Vec<String>], room: &str) {
    for group in groups {
        if let Some(index) = group.iter().position(|r| r == room) {
            group[..=index].rotate_right(1);
        }
    }
}

fn regroup(groups: &mut Vec<Vec<String>>, room: &str, other: Option<&str>) {
    let take = |groups: &mut Vec<Vec<String>>, id: &str| match groups
        .iter()
        .position(|g| g.iter().any(|r| r == id))
    {
        Some(i) => groups.remove(i),
        None => vec![id.to_owned()],
    };
    let mut group = take(groups, room);
    match other {
        Some(other) if !group.iter().any(|r| r == other) => group.extend(take(groups, other)),
        Some(_) => {}
        None => group.retain(|r| r != room),
    }
    if group.len() > 1 {
        groups.push(group);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_and_splits_chats() {
        let mut groups = Vec::new();
        regroup(&mut groups, "a", Some("b"));
        regroup(&mut groups, "c", Some("a"));
        assert_eq!(groups, [["c", "a", "b"]]);
        make_primary(&mut groups, "b");
        assert_eq!(groups, [["b", "c", "a"]]);
        make_primary(&mut groups, "c");
        regroup(&mut groups, "a", None);
        assert_eq!(groups, [["c", "b"]]);
        regroup(&mut groups, "b", None);
        assert!(groups.is_empty());
    }
}
