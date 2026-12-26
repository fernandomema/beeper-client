//! Lista de chats: red de origen de cada sala y última actividad.

use std::{collections::HashMap, time::Duration};

use anyhow::Result;
use matrix_sdk::{
    config::RequestConfig,
    deserialized_responses::RawAnySyncOrStrippedState,
    notification_settings::RoomNotificationMode,
    ruma::{
        api::client::{filter::FilterDefinition, sync::sync_events},
        assign,
        events::{RoomAccountDataEventType, StateEventType},
        serde::Raw,
        OwnedMxcUri, OwnedRoomId, RoomId, UInt,
    },
    sync::{State, SyncResponse},
    Room, RoomMemberships,
};
use serde::Serialize;
use serde_json::Value;

use crate::Session;

#[derive(Serialize, Clone)]
pub struct Network {
    pub id: String,
    pub name: String,
}

#[derive(Serialize, Clone)]
pub struct Server {
    pub id: String,
    pub name: String,
    pub avatar: Option<String>,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum RoomKind {
    Chat,
    Channel,
}

/// Datos de una sala que salen de su puente y apenas cambian.
#[derive(Clone)]
pub(crate) struct Meta {
    pub network: Network,
    pub kind: RoomKind,
    pub group: bool,
    pub server: Option<Server>,
    pub category: Option<String>,
    pub channel_name: Option<String>,
    pub avatar: Option<OwnedMxcUri>,
    pub bridge_bot: Option<String>,
    /// Identificador del chat en la red de origen.
    pub remote_id: Option<String>,
    /// Nombre del contacto en chats directos sin nombre propio.
    pub contact_name: Option<String>,
    pub request: bool,
    pub blocked: bool,
}

#[derive(Serialize)]
pub struct RoomSummary {
    pub id: String,
    pub name: String,
    pub network: Network,
    pub kind: RoomKind,
    pub group: bool,
    pub server: Option<Server>,
    pub category: Option<String>,
    pub unread: u64,
    pub last_activity: u64,
    pub preview: Option<String>,
    /// Posición entre los fijados, si lo está.
    pub pinned: Option<usize>,
    pub muted: bool,
    pub archived: bool,
    /// Solicitud de mensaje pendiente de aceptar.
    pub request: bool,
    pub blocked: bool,
    /// Identificador del chat en su red ("34600000000@s.whatsapp.net"), para abrir enlaces.
    pub remote_id: Option<String>,
}

#[derive(Default)]
pub(crate) struct Cache {
    activity: HashMap<OwnedRoomId, Activity>,
    meta: HashMap<OwnedRoomId, Meta>,
}

#[derive(Default)]
struct Activity {
    timestamp: u64,
    preview: Option<String>,
    event_id: Option<String>,
}

fn is_message(kind: &str) -> bool {
    matches!(kind, "m.room.message" | "m.room.encrypted" | "m.sticker")
}

/// Fecha y, si va en claro, texto de un evento que sea un mensaje.
fn message_info<T>(raw: &Raw<T>) -> Option<(u64, Option<String>)> {
    let kind: String = raw.get_field("type").ok()??;
    if !is_message(&kind) {
        return None;
    }
    let timestamp = raw.get_field("origin_server_ts").ok()??;
    let content: Option<Value> = raw.get_field("content").ok().flatten();
    let preview = content.and_then(|c| {
        let body = c.get("body")?.as_str()?;
        Some(body.chars().take(120).collect())
    });
    Some((timestamp, preview))
}

/// Interpreta el estado `m.bridge` que publican los puentes.
fn parse_network(content: &Value) -> Option<Network> {
    let protocol = content.get("protocol")?;
    let id = protocol.get("id")?.as_str()?;
    // Los puentes sin nombre (identificadores UUID) se agrupan en "Otras".
    let Some(display) = protocol.get("displayname").and_then(Value::as_str) else {
        return Some(Network {
            id: "other".into(),
            name: "Otras".into(),
        });
    };
    let id = id.rsplit(['/', '-']).next().unwrap_or(id);
    let id = id.strip_suffix("go").unwrap_or(id);
    // Un mismo puente usa a veces dos nombres ("LinkedIn" y "LinkedIn Messages").
    let name = display
        .trim_end_matches(" Messages")
        .trim_end_matches(" DM");
    Some(Network {
        id: id.to_owned(),
        name: name.to_owned(),
    })
}

fn text(value: &Value, path: &str) -> Option<String> {
    value
        .pointer(path)?
        .as_str()
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

/// Parte de usuario de un identificador remoto: "123@lid" -> "123".
fn remote_user(id: &str) -> String {
    id.split('@').next().unwrap_or(id).to_owned()
}

/// Lo mismo desde un usuario fantasma: "whatsapp_lid-123" -> "123".
fn ghost_user(localpart: &str) -> String {
    let id = localpart.split_once('_').map_or(localpart, |(_, id)| id);
    id.trim_start_matches("lid-").to_owned()
}

fn completeness(content: &Value) -> u8 {
    u8::from(content.get("com.beeper.room_type.v2").is_some()) * 2
        + u8::from(content.get("com.beeper.room_type").is_some())
}

/// Datos de una sala a partir del contenido de `m.bridge`.
fn parse_meta(content: &Value) -> Option<Meta> {
    let network = parse_network(content)?;
    let room_type = text(content, "/com.beeper.room_type.v2")
        .or_else(|| text(content, "/com.beeper.room_type"));
    let direct = room_type.as_deref() == Some("dm");
    let group_dm = room_type.as_deref() == Some("group_dm");
    // Solo Discord y Slack organizan canales dentro de servidores.
    let has_servers = matches!(network.id.as_str(), "discord" | "slack");
    // Beeper publica el mismo servidor como "123" y como "*123".
    let server = text(content, "/network/id")
        .filter(|_| has_servers)
        .map(|id| Server {
            name: text(content, "/network/displayname").unwrap_or_else(|| id.clone()),
            avatar: text(content, "/network/avatar_url"),
            id: id.trim_start_matches('*').to_owned(),
        });
    let channel = server.is_some() && !direct && !group_dm;
    Some(Meta {
        network,
        kind: if channel {
            RoomKind::Channel
        } else {
            RoomKind::Chat
        },
        group: !direct,
        server,
        category: None,
        channel_name: text(content, "/channel/displayname")
            .map(|n| n.trim_start_matches('#').to_owned()),
        avatar: text(content, "/channel/avatar_url").map(Into::into),
        bridge_bot: text(content, "/bridgebot"),
        remote_id: text(content, "/channel/id"),
        contact_name: None,
        request: content["com.beeper.message_request"]
            .as_bool()
            .unwrap_or(false),
        blocked: content["com.beeper.user_blocked"]
            .as_bool()
            .unwrap_or(false),
    })
}

/// Eventos de estado de un tipo, como JSON.
pub(crate) async fn state_json(room: &Room, kind: &str) -> Vec<Value> {
    let events = room.get_state_events(StateEventType::from(kind)).await;
    events
        .unwrap_or_default()
        .iter()
        .filter_map(|event| {
            let json = match event {
                RawAnySyncOrStrippedState::Sync(raw) => raw.json(),
                RawAnySyncOrStrippedState::Stripped(raw) => raw.json(),
            };
            serde_json::from_str(json.get()).ok()
        })
        .collect()
}

impl Session {
    /// Consulta aparte, sin token, de los últimos eventos de cada sala. No pasa por
    /// el almacén del SDK ni avanza el punto de sincronización.
    pub async fn load_activity(&self) -> Result<()> {
        let start = std::time::Instant::now();
        let mut filter = FilterDefinition::default();
        filter.room.timeline.limit = Some(UInt::from(8u32));
        filter.room.state.types = Some(Vec::new());
        filter.presence.types = Some(Vec::new());
        let request = assign!(sync_events::v3::Request::new(), { filter: Some(filter.into()) });
        let response = self
            .client
            .send(request)
            .with_request_config(RequestConfig::new().timeout(Duration::from_secs(180)))
            .await?;

        eprintln!(
            "actividad: {} salas en {:.1?}",
            response.rooms.join.len(),
            start.elapsed()
        );
        let mut cache = self.cache.lock().await;
        for (room_id, room) in response.rooms.join {
            let events = &room.timeline.events;
            let (timestamp, preview) =
                events
                    .iter()
                    .rev()
                    .find_map(message_info)
                    .unwrap_or_else(|| {
                        // Sin mensajes entre los últimos eventos: usamos el más antiguo.
                        let oldest = events
                            .first()
                            .and_then(|e| e.get_field("origin_server_ts").ok().flatten());
                        (oldest.unwrap_or_default(), None)
                    });
            let event_id = events
                .last()
                .and_then(|e| e.get_field("event_id").ok().flatten());
            let entry = cache.activity.entry(room_id).or_default();
            if timestamp > entry.timestamp {
                *entry = Activity {
                    timestamp,
                    preview,
                    event_id,
                };
            }
        }
        Ok(())
    }

    /// Anota la actividad de una respuesta de sync y devuelve las salas con novedades.
    pub(crate) async fn note_activity(&self, response: &SyncResponse) -> Vec<String> {
        let mut cache = self.cache.lock().await;
        let mut changed = Vec::new();
        for (room_id, room) in &response.rooms.joined {
            let bridge_changed = room.timeline.events.iter().any(|e| {
                e.raw()
                    .get_field::<String>("type")
                    .ok()
                    .flatten()
                    .as_deref()
                    == Some("m.bridge")
            });
            let state_changed = match &room.state {
                State::Before(events) | State::After(events) => events.iter().any(|e| {
                    e.get_field::<String>("type").ok().flatten().as_deref() == Some("m.bridge")
                }),
            };
            if bridge_changed || state_changed {
                cache.meta.remove(room_id);
            }
            if room.timeline.events.is_empty() {
                continue;
            }
            changed.push(room_id.to_string());
            // Estos eventos ya vienen descifrados cuando tenemos la clave.
            if let Some((timestamp, preview)) = room
                .timeline
                .events
                .iter()
                .rev()
                .find_map(|e| message_info(e.raw()))
            {
                let last = room.timeline.events.last();
                let event_id = last.and_then(|e| e.raw().get_field("event_id").ok().flatten());
                let entry = cache.activity.entry(room_id.clone()).or_default();
                if timestamp >= entry.timestamp {
                    *entry = Activity {
                        timestamp,
                        preview,
                        event_id,
                    };
                }
            }
        }
        changed
    }

    /// Nombre de la categoría de un canal: su espacio padre, si no es el propio servidor.
    async fn category_of(&self, room: &Room) -> Option<String> {
        for event in state_json(room, "m.space.parent").await {
            let Some(parent_id) = text(&event, "/state_key") else {
                continue;
            };
            let Ok(parent_id) = RoomId::parse(parent_id) else {
                continue;
            };
            let Some(parent) = self.client.get_room(&parent_id) else {
                continue;
            };
            let is_category = state_json(&parent, "m.bridge").await.iter().any(|e| {
                let kind = text(e, "/content/com.beeper.room_type.v2");
                e.pointer("/content/network/id").is_some() && kind.as_deref() != Some("space")
            });
            if is_category {
                return parent.display_name().await.ok().map(|n| n.to_string());
            }
        }
        None
    }

    /// En un chat directo, WhatsApp mete dos identidades del mismo contacto y el
    /// nombre calculado queda como "X y 2 más". Se elige la que es el chat.
    async fn fill_contact(&self, room: &Room, meta: &mut Meta) {
        let Ok(members) = room.members_no_sync(RoomMemberships::ACTIVE).await else {
            return;
        };
        let service = room.service_members().unwrap_or_default();
        let others: Vec<_> = members
            .iter()
            .filter(|m| {
                Some(m.user_id()) != self.client.user_id()
                    && !service.contains(m.user_id())
                    && Some(m.user_id().as_str()) != meta.bridge_bot.as_deref()
            })
            .collect();
        let chat = meta.remote_id.as_deref().map(remote_user);
        let contact = others
            .iter()
            .find(|m| Some(ghost_user(m.user_id().localpart())) == chat)
            .or_else(|| others.iter().find(|m| m.display_name().is_some()));
        if let Some(contact) = contact {
            meta.contact_name = contact.display_name().map(ToOwned::to_owned);
            if meta.avatar.is_none() {
                meta.avatar = contact.avatar_url().map(ToOwned::to_owned);
            }
        }
    }

    pub(crate) async fn last_event_id(&self, room_id: &RoomId) -> Option<String> {
        self.cache
            .lock()
            .await
            .activity
            .get(room_id)?
            .event_id
            .clone()
    }

    /// Sala de gestión de un bot: Beeper no la muestra como chat.
    async fn is_bot_room(&self, room: &Room) -> bool {
        let heroes = room.heroes().await;
        room.joined_members_count() <= 2
            && !heroes.is_empty()
            && heroes.iter().all(|h| {
                h.user_id.server_name() == "beeper.local" && h.user_id.localpart().ends_with("bot")
            })
    }

    async fn is_beeper_muted(&self, room: &Room) -> bool {
        let kind = RoomAccountDataEventType::from("com.beeper.mute");
        let Ok(Some(raw)) = room.account_data(kind).await else {
            return false;
        };
        let data: Value = serde_json::from_str(raw.json().get()).unwrap_or_default();
        // -1 es para siempre; otro valor, el momento en que termina.
        data.pointer("/content/muted_until")
            .and_then(Value::as_i64)
            .is_some_and(|until| {
                let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
                until == -1 || now.is_ok_and(|n| i128::from(until) > n.as_millis() as i128)
            })
    }

    async fn is_archived(&self, room: &Room, last_activity: u64) -> bool {
        let kind = RoomAccountDataEventType::from("com.beeper.inbox.done");
        let Ok(Some(raw)) = room.account_data(kind).await else {
            return false;
        };
        let done: Option<Value> = serde_json::from_str(raw.json().get()).ok();
        // Un mensaje posterior al archivado devuelve el chat a la bandeja.
        done.and_then(|d| d.pointer("/content/at_ts")?.as_u64())
            .is_some_and(|at| last_activity <= at)
    }

    pub(crate) async fn meta_of(&self, room: &Room) -> Meta {
        if let Some(meta) = self.cache.lock().await.meta.get(room.room_id()) {
            return meta.clone();
        }
        for kind in ["m.bridge", "uk.half-shot.bridge"] {
            let events = state_json(room, kind).await;
            // Una sala puede tener un `m.bridge` antiguo sin tipo: se prefiere el completo.
            let best = events
                .iter()
                .filter_map(|e| e.get("content"))
                .max_by_key(|content| completeness(content));
            let found = best.and_then(parse_meta);
            if let Some(mut meta) = found {
                // Un solo contacto sin nombre de sala es un chat directo aunque no se diga.
                if meta.group && meta.kind == RoomKind::Chat && room.name().is_none() {
                    meta.group = room.heroes().await.len() > 1;
                }
                if meta.kind == RoomKind::Channel {
                    meta.category = self.category_of(room).await;
                }
                if !meta.group && room.name().is_none() {
                    self.fill_contact(room, &mut meta).await;
                }
                self.cache
                    .lock()
                    .await
                    .meta
                    .insert(room.room_id().to_owned(), meta.clone());
                return meta;
            }
        }
        // No se cachea: el estado del puente puede llegar en un sync posterior.
        Meta {
            network: Network {
                id: "matrix".into(),
                name: "Matrix".into(),
            },
            kind: RoomKind::Chat,
            group: room.joined_members_count() > 2,
            server: None,
            category: None,
            channel_name: None,
            avatar: None,
            bridge_bot: None,
            remote_id: None,
            contact_name: None,
            request: false,
            blocked: false,
        }
    }

    /// Chats ordenados por actividad, el más reciente primero.
    pub async fn rooms(&self) -> Vec<RoomSummary> {
        let favourites = self.favourites_order().await;
        let mut out = Vec::new();
        for room in self.client.joined_rooms() {
            if room.is_space() {
                continue;
            }
            let meta = self.meta_of(&room).await;
            if meta.bridge_bot.is_none() && self.is_bot_room(&room).await {
                continue;
            }
            let channel_name = meta.channel_name.filter(|_| meta.kind == RoomKind::Channel);
            let name = match channel_name.or(meta.contact_name) {
                Some(name) => name,
                None => room
                    .display_name()
                    .await
                    .map(|n| n.to_string())
                    .unwrap_or_else(|_| room.room_id().to_string()),
            };
            let (last_activity, preview) = {
                let cache = self.cache.lock().await;
                let activity = cache.activity.get(room.room_id());
                (
                    activity.map(|a| a.timestamp).unwrap_or_default(),
                    activity.and_then(|a| a.preview.clone()),
                )
            };
            let position = favourites
                .iter()
                .position(|id| id == room.room_id().as_str());
            let pinned = position.or(room.is_favourite().then_some(favourites.len()));
            let muted = room.cached_user_defined_notification_mode()
                == Some(RoomNotificationMode::Mute)
                || self.is_beeper_muted(&room).await;
            let archived = self.is_archived(&room, last_activity).await;
            let (request, blocked) = (meta.request, meta.blocked);
            let unread = room.unread_notification_counts().notification_count;
            out.push(RoomSummary {
                id: room.room_id().to_string(),
                name,
                network: meta.network,
                kind: meta.kind,
                group: meta.group,
                server: meta.server,
                category: meta.category,
                unread: unread.max(u64::from(room.is_marked_unread())),
                last_activity,
                preview,
                pinned,
                muted,
                archived,
                request,
                blocked,
                remote_id: meta.remote_id,
            });
        }
        out.sort_by(|a, b| {
            b.last_activity
                .cmp(&a.last_activity)
                .then_with(|| a.name.cmp(&b.name))
        });
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn network(id: &str, name: Option<&str>) -> (String, String) {
        let n = parse_network(&json!({"protocol": {"id": id, "displayname": name}})).unwrap();
        (n.id, n.name)
    }

    #[test]
    fn normalizes_bridge_protocols() {
        assert_eq!(
            network("discordgo", Some("Discord")),
            ("discord".into(), "Discord".into())
        );
        assert_eq!(network("instagramgo", Some("Instagram DM")).1, "Instagram");
        assert_eq!(
            network("github.com/x/matrix-tiktok", Some("TikTok")).0,
            "tiktok"
        );
        assert_eq!(network("690ebee2-b145", None).0, "other");
    }

    #[test]
    fn matches_contacts_and_merges_server_ids() {
        assert_eq!(remote_user("123@lid"), ghost_user("whatsapp_lid-123"));
        assert_ne!(remote_user("123@lid"), ghost_user("whatsapp_999"));
        let content = json!({"protocol": {"id": "discordgo", "displayname": "Discord"},
            "network": {"id": "*55", "displayname": "S"}, "channel": {"id": "1"}});
        assert_eq!(parse_meta(&content).unwrap().server.unwrap().id, "55");
    }

    #[test]
    fn separates_channels_from_direct_messages() {
        let bridge = |id: &str, extra: Value| {
            let mut content = json!({"protocol": {"id": id, "displayname": "Discord"}});
            content
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            parse_meta(&content).unwrap()
        };
        let guild = json!({"network": {"id": "1", "displayname": "Servidor"},
            "channel": {"id": "2", "displayname": "#general"}});
        let channel = bridge("discordgo", guild.clone());
        assert_eq!(channel.kind, RoomKind::Channel);
        assert_eq!(channel.channel_name.as_deref(), Some("general"));
        let dm = bridge(
            "discordgo",
            json!({"com.beeper.room_type.v2": "dm", "network": {}}),
        );
        assert_eq!((dm.kind, dm.group), (RoomKind::Chat, false));
        // El campo `network` en otras redes no las convierte en canales.
        assert_eq!(bridge("telegram", guild).kind, RoomKind::Chat);
    }
}
