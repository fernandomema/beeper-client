//! Mensajes de una sala: contenido, adjuntos, estado de entrega y lectura.

use std::collections::HashMap;

use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use matrix_sdk::{
    attachment::AttachmentConfig,
    deserialized_responses::TimelineEvent,
    media::{MediaFormat, MediaRequestParameters},
    room::MessagesOptions,
    ruma::{events::Mentions, OwnedUserId},
    ruma::{
        events::{
            reaction::ReactionEventContent,
            receipt::{ReceiptThread, ReceiptType},
            relation::Annotation,
            room::{
                message::{RoomMessageEventContent, TextMessageEventContent},
                MediaSource,
            },
        },
        EventId, RoomId, UInt,
    },
    Room,
};
use serde::Serialize;
use serde_json::{json, Value};

use crate::Session;

#[derive(Serialize, Clone)]
pub struct Media {
    pub mime: String,
    pub size: u64,
    pub filename: String,
    pub width: u64,
    pub height: u64,
    /// Audio: duración en milisegundos y forma de onda.
    pub duration: u64,
    pub waveform: Vec<u64>,
}

#[derive(Serialize, Clone)]
pub struct Reply {
    pub id: String,
    pub sender: String,
    pub text: String,
}

#[derive(Serialize, Clone)]
pub struct PollOption {
    pub id: String,
    pub text: String,
    pub votes: u32,
    pub mine: bool,
}

#[derive(Serialize, Clone)]
pub struct Poll {
    pub question: String,
    pub multiple: bool,
    pub options: Vec<PollOption>,
}

#[derive(Serialize, Clone)]
pub struct LinkPreview {
    pub url: String,
    pub title: String,
    pub description: String,
}

#[derive(Serialize, Clone)]
pub struct CustomEmoji {
    pub code: String,
    pub url: String,
}

#[derive(Serialize, Clone)]
pub struct Reaction {
    /// Nombre de un emoji personalizado cuando `key` es un `mxc://`.
    pub code: Option<String>,
    pub key: String,
    pub count: u32,
    /// Id de nuestra reacción, para poder quitarla.
    pub mine: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct Message {
    pub id: String,
    pub sender: String,
    pub body: String,
    pub timestamp: u64,
    pub own: bool,
    /// text, notice, image, sticker, video, audio, file, location, poll, deleted o undecryptable.
    pub kind: &'static str,
    pub media: Option<Media>,
    pub edited: bool,
    /// Solo en los propios: sent, delivered, read o failed.
    pub status: Option<&'static str>,
    pub read_at: Option<u64>,
    pub reactions: Vec<Reaction>,
    pub sender_id: String,
    pub reply_to: Option<Reply>,
    pub poll: Option<Poll>,
    /// `geo:lat,lon` en las ubicaciones.
    pub geo: Option<String>,
    /// Nos mencionan en este mensaje.
    pub mentions_me: bool,
    /// Emojis personalizados del servidor que aparecen en el texto.
    pub emojis: Vec<CustomEmoji>,
    /// Texto con formato (HTML sin sanear: la interfaz lo reconstruye con una lista blanca).
    pub html: Option<String>,
    /// Vistas previas que adjunta el puente: la app no visita los enlaces.
    pub previews: Vec<LinkPreview>,
    /// Quién ha leído hasta aquí (nombres), en mensajes propios.
    pub readers: Vec<String>,
    /// Mensaje que abrió el hilo al que pertenece.
    pub thread_root: Option<String>,
}

/// Descriptor para volver a pedir un adjunto.
#[derive(Clone)]
pub(crate) struct Attachment {
    source: Source,
    filename: String,
    mime: String,
    room: String,
}

#[derive(Clone)]
enum Source {
    /// Sin cifrar o con el cifrado estándar de Matrix.
    Matrix(MediaSource),
    /// Cifrado FLOE de Beeper: URL del cifrado, clave y cabecera en base64.
    Floe {
        url: String,
        key: String,
        header: String,
    },
}

fn str_at<'a>(value: &'a Value, path: &str) -> Option<&'a str> {
    value.pointer(path).and_then(Value::as_str)
}

fn media_source(content: &Value) -> Option<Source> {
    if str_at(content, "/file/v") == Some("com.beeper.floe.v1") {
        let field = |path: &str| str_at(content, path).map(ToOwned::to_owned);
        return Some(Source::Floe {
            url: field("/file/url")?,
            key: field("/file/floe_key")?,
            header: field("/file/floe_header")?,
        });
    }
    let source = match (content.get("file"), content.get("url")) {
        (Some(file), _) => json!({ "file": file }),
        (None, Some(url)) => json!({ "url": url }),
        _ => return None,
    };
    serde_json::from_value(source).ok().map(Source::Matrix)
}

fn is_undecrypted(event: &TimelineEvent) -> bool {
    let kind = event.raw().get_field::<String>("type").ok().flatten();
    let content = event.raw().get_field::<Value>("content").ok().flatten();
    // Un evento cifrado y borrado queda sin contenido: no le falta ninguna clave.
    kind.as_deref() == Some("m.room.encrypted")
        && content.is_some_and(|c| c.get("ciphertext").is_some())
}

/// Avisos de la red que no son algo que haya escrito nadie.
fn is_notice(content: &Value) -> bool {
    str_at(content, "/msgtype") == Some("m.notice")
        && (content.get("com.beeper.action_message").is_some()
            || str_at(content, "/body")
                .is_some_and(|b| b.starts_with("You received a one-time passcode")))
}

/// Convierte el contenido de un mensaje. `None` si no se muestra.
fn parse_content(kind: &str, content: &Value) -> Option<(&'static str, String, Option<Media>)> {
    if content.as_object().is_some_and(serde_json::Map::is_empty) {
        return Some(("deleted", "Mensaje eliminado".into(), None));
    }
    if kind == "m.room.encrypted" {
        return Some(("undecryptable", "[no se pudo descifrar]".into(), None));
    }
    let msgtype = if kind == "m.sticker" {
        "m.image"
    } else {
        str_at(content, "/msgtype")?
    };
    let body = str_at(content, "/body").unwrap_or_default();
    let media_kind = match msgtype {
        "m.image" => "image",
        "m.video" => "video",
        "m.audio" => "audio",
        "m.file" => "file",
        "m.location" => return Some(("location", body.to_owned(), None)),
        _ if is_notice(content) => return Some(("notice", body.to_owned(), None)),
        _ => return Some(("text", body.to_owned(), None)),
    };
    let filename = str_at(content, "/filename").unwrap_or(body);
    // Con `filename` distinto del cuerpo, el cuerpo es el pie de foto.
    let caption = if filename != body && kind != "m.sticker" {
        body
    } else {
        ""
    };
    // Sin un origen que sepamos descargar, no se ofrece un adjunto que fallaría.
    if media_source(content).is_none() {
        return Some(("text", format!("[adjunto no disponible] {body}"), None));
    }
    let media = Media {
        mime: str_at(content, "/info/mimetype")
            .unwrap_or("application/octet-stream")
            .to_owned(),
        size: content
            .pointer("/info/size")
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        filename: filename.to_owned(),
        width: content
            .pointer("/info/w")
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        height: content
            .pointer("/info/h")
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        duration: content
            .pointer("/info/duration")
            .or_else(|| content.pointer("/org.matrix.msc1767.audio/duration"))
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        waveform: content
            .pointer("/org.matrix.msc1767.audio/waveform")
            .and_then(Value::as_array)
            .map(|w| w.iter().filter_map(Value::as_u64).take(256).collect())
            .unwrap_or_default(),
    };
    let media_kind = if kind == "m.sticker" {
        "sticker"
    } else {
        media_kind
    };
    Some((media_kind, caption.to_owned(), Some(media)))
}

/// Estado según los avisos `com.beeper.message_send_status` del puente.
fn bridge_status(content: &Value) -> &'static str {
    let delivered = content
        .get("delivered_to_users")
        .and_then(Value::as_array)
        .is_some_and(|u| !u.is_empty());
    match str_at(content, "/status") {
        Some("SUCCESS") | None if delivered => "delivered",
        Some(s) if s.starts_with("FAIL") => "failed",
        _ => "sent",
    }
}

/// Una lectura de un mensaje vale para todos los anteriores. `messages` va del más
/// antiguo al más reciente y `reads` indica cuándo leyó alguien cada evento.
fn apply_reads(messages: &mut [Message], reads: &HashMap<String, u64>) {
    let mut read_at = None;
    for message in messages.iter_mut().rev() {
        if let Some(at) = reads.get(&message.id) {
            read_at = Some(read_at.map_or(*at, |previous: u64| previous.min(*at)));
        }
        if message.own && read_at.is_some() && message.status != Some("failed") {
            message.status = Some("read");
            message.read_at = read_at;
        }
    }
}

impl Session {
    fn room(&self, room_id: &str) -> Result<Room> {
        self.client
            .get_room(&RoomId::parse(room_id)?)
            .context("sala desconocida")
    }

    /// Descarga de la copia de seguridad las claves de una sala, una vez por sesión.
    /// Devuelve `true` si merece la pena volver a leer los mensajes.
    async fn fetch_room_keys(&self, room: &Room) -> bool {
        let id = room.room_id().to_owned();
        if self.keys_fetched.lock().await.contains(&id) {
            return false;
        }
        let backups = self.client.encryption().backups();
        // Sin copia activa no hay nada que bajar; se reintentará más tarde.
        if !backups.are_enabled().await {
            return false;
        }
        match backups.download_room_keys_for_room(&id).await {
            Ok(()) => {
                self.keys_fetched.lock().await.insert(id);
                true
            }
            Err(e) => {
                eprintln!("no se pudieron descargar claves: {e}");
                false
            }
        }
    }

    /// Últimos mensajes de una sala, del más antiguo al más reciente.
    pub async fn messages(&self, room_id: &str, limit: u32) -> Result<Vec<Message>> {
        self.history(room_id, limit.clamp(1, 800)).await
    }

    pub(crate) async fn history(&self, room_id: &str, limit: u32) -> Result<Vec<Message>> {
        let room = self.room(room_id)?;
        let bot = self.meta_of(&room).await.bridge_bot;
        let fetch = || {
            let mut options = MessagesOptions::backward();
            options.limit = UInt::from(limit);
            room.messages(options)
        };
        let mut chunk = fetch().await?.chunk;
        // Si falta alguna clave, se traen las de la sala antes de mostrar nada.
        if chunk.iter().any(is_undecrypted) && self.fetch_room_keys(&room).await {
            chunk = fetch().await?.chunk;
        }

        let mut out: Vec<Message> = Vec::new();
        let mut edits: HashMap<String, Value> = HashMap::new();
        let mut statuses: HashMap<String, &'static str> = HashMap::new();
        let mut attachments = Vec::new();
        let mut reactions: HashMap<String, Vec<Reaction>> = HashMap::new();
        // Votos por encuesta: quién -> opciones (cuenta solo el último de cada uno).
        let mut votes: HashMap<String, HashMap<String, Vec<String>>> = HashMap::new();
        let mut event_ids = Vec::new();

        // Del más reciente al más antiguo: así vemos antes las ediciones y estados.
        for event in chunk {
            let Ok(raw) = serde_json::from_str::<Value>(event.raw().json().get()) else {
                continue;
            };
            let (Some(kind), Some(id)) = (str_at(&raw, "/type"), str_at(&raw, "/event_id")) else {
                continue;
            };
            event_ids.push(id.to_owned());
            let content = raw.get("content").cloned().unwrap_or_default();
            let target = str_at(&content, "/m.relates_to/event_id").map(ToOwned::to_owned);
            if kind == "com.beeper.message_send_status" {
                if let Some(target) = target {
                    statuses
                        .entry(target)
                        .or_insert_with(|| bridge_status(&content));
                }
                continue;
            }
            if kind == "m.reaction" {
                let key = str_at(&content, "/m.relates_to/key");
                if let (Some(target), Some(key)) = (target, key) {
                    let mine = str_at(&raw, "/sender") == self.client.user_id().map(|u| u.as_str());
                    let code = str_at(&content, "/com.beeper.reaction.shortcode");
                    add_reaction(
                        reactions.entry(target).or_default(),
                        key,
                        code,
                        mine.then_some(id),
                    );
                }
                continue;
            }
            if kind.ends_with("poll.response") {
                let answers = content
                    .get("org.matrix.msc3381.poll.response")
                    .or_else(|| content.get("m.poll.response"))
                    .and_then(|r| r.get("answers"))
                    .and_then(Value::as_array);
                if let (Some(target), Some(sender)) = (target, str_at(&raw, "/sender")) {
                    let chosen = answers.into_iter().flatten().filter_map(|a| a.as_str());
                    // Se recorre del más reciente al más antiguo: manda el primero visto.
                    votes
                        .entry(target)
                        .or_default()
                        .entry(sender.to_owned())
                        .or_insert_with(|| chosen.map(ToOwned::to_owned).collect());
                }
                continue;
            }
            let is_poll = kind.ends_with("poll.start");
            if !is_poll && !matches!(kind, "m.room.message" | "m.sticker" | "m.room.encrypted") {
                continue;
            }
            if str_at(&content, "/m.relates_to/rel_type") == Some("m.replace") {
                if let (Some(target), Some(new)) = (target, content.get("m.new_content")) {
                    edits.entry(target).or_insert_with(|| new.clone());
                }
                continue;
            }
            let edit = edits.get(id);
            let content = edit.unwrap_or(&content);
            let me = self.client.user_id().map(|u| u.as_str());
            let poll = is_poll
                .then(|| parse_poll(content, votes.get(id), me))
                .flatten();
            let parsed = match &poll {
                Some(poll) => Some(("poll", poll.question.clone(), None)),
                None => parse_content(kind, content),
            };
            let Some((kind, mut body, media)) = parsed else {
                continue;
            };
            let relation = raw.pointer("/content/m.relates_to");
            let thread_root = relation
                .filter(|r| r["rel_type"] == "m.thread")
                .and_then(|r| r["event_id"].as_str())
                .map(ToOwned::to_owned);
            // En un hilo la "respuesta" de compatibilidad no es una cita.
            let falling_back = relation.is_some_and(|r| r["is_falling_back"] == true);
            let reply_to = str_at(&raw, "/content/m.relates_to/m.in_reply_to/event_id")
                .filter(|_| !falling_back);
            if reply_to.is_some() {
                body = strip_reply_fallback(&body);
            }
            let geo = str_at(content, "/geo_uri").map(ToOwned::to_owned);
            let reply_to = reply_to.map(|id| Reply {
                id: id.to_owned(),
                sender: String::new(),
                text: String::new(),
            });
            if let (Some(source), Some(media)) = (media_source(content), &media) {
                attachments.push((
                    id.to_owned(),
                    Attachment {
                        source,
                        filename: media.filename.clone(),
                        mime: media.mime.clone(),
                        room: room_id.to_owned(),
                    },
                ));
            }
            let Some(sender) = str_at(&raw, "/sender").and_then(|s| s.try_into().ok()) else {
                continue;
            };
            let sender: OwnedUserId = sender;
            let own = Some(&*sender) == self.client.user_id();
            let name = room
                .get_member_no_sync(&sender)
                .await?
                .and_then(|m| m.display_name().map(ToOwned::to_owned));
            out.push(Message {
                id: id.to_owned(),
                sender: name.unwrap_or_else(|| sender.to_string()),
                body,
                timestamp: raw
                    .get("origin_server_ts")
                    .and_then(Value::as_u64)
                    .unwrap_or_default(),
                own,
                kind,
                media,
                edited: edit.is_some(),
                status: own.then(|| statuses.get(id).copied().unwrap_or("sent")),
                read_at: None,
                reactions: reactions.remove(id).unwrap_or_default(),
                sender_id: sender.to_string(),
                reply_to,
                poll,
                geo,
                mentions_me: !own
                    && me.is_some_and(|me| {
                        content
                            .pointer("/m.mentions/user_ids")
                            .and_then(Value::as_array)
                            .is_some_and(|l| l.iter().any(|u| u == me))
                    }),
                thread_root,
                previews: link_previews(content),
                readers: Vec::new(),
                html: (str_at(content, "/format") == Some("org.matrix.custom.html"))
                    .then(|| str_at(content, "/formatted_body").map(ToOwned::to_owned))
                    .flatten(),
                emojis: custom_emojis(str_at(content, "/formatted_body").unwrap_or_default()),
            });
        }
        out.reverse();
        fill_replies(&mut out);

        // Lecturas de otras personas (ni nosotros ni el bot del puente).
        let mut reads = HashMap::new();
        let mut readers: HashMap<String, Vec<OwnedUserId>> = HashMap::new();
        for id in event_ids {
            let Ok(event_id) = EventId::parse(&id) else {
                continue;
            };
            for thread in [ReceiptThread::Unthreaded, ReceiptThread::Main] {
                let receipts = room
                    .load_event_receipts(ReceiptType::Read, &thread, &event_id)
                    .await?;
                for (user, receipt) in receipts {
                    if Some(&*user) == self.client.user_id()
                        || Some(user.as_str()) == bot.as_deref()
                    {
                        continue;
                    }
                    readers.entry(id.clone()).or_default().push(user.clone());
                    let at = receipt.ts.map(|t| u64::from(t.0)).unwrap_or_default();
                    let slot = reads.entry(id.clone()).or_insert(at);
                    *slot = (*slot).min(at);
                }
            }
        }
        apply_reads(&mut out, &reads);
        // Cada persona figura en el último mensaje propio que ha leído.
        let mut seen = std::collections::HashSet::new();
        for message in out.iter_mut().rev() {
            for user in readers.get(&message.id).into_iter().flatten() {
                if seen.insert(user.clone()) {
                    let member = room.get_member_no_sync(user).await?;
                    let name = member.map_or_else(|| user.to_string(), |m| m.name().to_owned());
                    message.readers.push(name);
                }
            }
        }

        self.attachments.lock().await.extend(attachments);
        Ok(out)
    }

    async fn attachment(&self, event_id: &str) -> Result<Attachment> {
        let found = self.attachments.lock().await.get(event_id).cloned();
        found.context("adjunto desconocido; vuelve a abrir el chat")
    }

    /// Nombre y tipo de un adjunto ya listado.
    pub(crate) async fn attachment_info(&self, event_id: &str) -> Result<(String, String)> {
        let found = self.attachment(event_id).await?;
        Ok((found.filename, found.mime))
    }

    pub async fn react(&self, room_id: &str, event_id: &str, key: &str) -> Result<()> {
        let annotation = Annotation::new(EventId::parse(event_id)?, key.to_owned());
        self.room(room_id)?
            .send(ReactionEventContent::new(annotation))
            .await?;
        Ok(())
    }

    pub async fn unreact(&self, room_id: &str, reaction_id: &str) -> Result<()> {
        self.room(room_id)?
            .redact(&EventId::parse(reaction_id)?, None, None)
            .await?;
        Ok(())
    }

    /// Bytes de un adjunto ya descifrados.
    pub async fn attachment_bytes(&self, event_id: &str) -> Result<Vec<u8>> {
        let found = self.attachment(event_id).await?;
        let (name, mime, room) = (
            found.filename.clone(),
            found.mime.clone(),
            found.room.clone(),
        );
        let source = found.source;
        let (source, floe) = match source {
            Source::Matrix(source) => (source, None),
            Source::Floe { url, key, header } => {
                (MediaSource::Plain(url.into()), Some((key, header)))
            }
        };
        let request = MediaRequestParameters {
            source,
            format: MediaFormat::File,
        };
        let bytes = self
            .client
            .media()
            .get_media_content(&request, true)
            .await?;
        let uri = match &request.source {
            MediaSource::Plain(uri) => uri.to_string(),
            MediaSource::Encrypted(file) => file.url.to_string(),
        };
        let kind = mime.split('/').next().unwrap_or("otro").to_owned();
        let size = bytes.len() as u64;
        self.remember_file(crate::system::CachedFile {
            uri,
            room,
            kind,
            name,
            size,
        })
        .await;
        match floe {
            Some((key, header)) => {
                let decode = |text: &str| STANDARD_NO_PAD.decode(text.trim_end_matches('='));
                crate::floe::decrypt(&decode(&key)?, b"", &decode(&header)?, &bytes)
            }
            None => Ok(bytes),
        }
    }

    /// Guarda un vídeo para abrirlo con el reproductor del sistema. La extensión se
    /// impone: el nombre lo elige quien envía y no debe decidir con qué se abre.
    pub async fn save_video(&self, event_id: &str) -> Result<String> {
        let (name, mime) = self.attachment_info(event_id).await?;
        if !mime.starts_with("video/") {
            bail!("no es un vídeo");
        }
        let extension = match mime.as_str() {
            "video/webm" => "webm",
            "video/quicktime" => "mov",
            _ => "mp4",
        };
        let stem = safe_filename(&name);
        let stem = stem
            .rsplit_once('.')
            .map_or(stem.as_str(), |(stem, _)| stem);
        self.save_as(event_id, &format!("{stem}.{extension}")).await
    }

    /// Guarda un adjunto en Descargas sin sobrescribir nada.
    pub async fn save_attachment(&self, event_id: &str) -> Result<String> {
        let name = safe_filename(&self.attachment(event_id).await?.filename);
        self.save_as(event_id, &name).await
    }

    async fn save_as(&self, event_id: &str, name: &str) -> Result<String> {
        let name = name.to_owned();
        let bytes = self.attachment_bytes(event_id).await?;
        let dir = dirs::download_dir().context("no hay carpeta de descargas")?;
        for n in 0..1000 {
            let path = dir.join(if n == 0 {
                name.clone()
            } else {
                format!("{n}-{name}")
            });
            let file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path);
            match file {
                Ok(mut file) => {
                    std::io::Write::write_all(&mut file, &bytes)?;
                    return Ok(path.display().to_string());
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e.into()),
            }
        }
        bail!("demasiados archivos con el mismo nombre")
    }

    /// `emojis` son pares (`:nombre:`, `mxc://`) presentes en el texto.
    pub async fn send_text(
        &self,
        room_id: &str,
        text: &str,
        emojis: &[(String, String)],
        mentions: &[(String, String)],
    ) -> Result<()> {
        let markdown = markdown_html(text);
        let mut content = if markdown.is_none() && emojis.is_empty() && mentions.is_empty() {
            RoomMessageEventContent::text_plain(text)
        } else {
            let base = markdown.unwrap_or_else(|| escape_html(text).replace('\n', "<br>"));
            let html = html_with_mentions(&insert_emojis(base, emojis), mentions);
            RoomMessageEventContent::text_html(text, html)
        };
        let users: Vec<OwnedUserId> = mentions
            .iter()
            .filter(|(name, _)| text.contains(&format!("@{name}")))
            .filter_map(|(_, id)| OwnedUserId::try_from(id.as_str()).ok())
            .collect();
        if !users.is_empty() {
            content = content.add_mentions(Mentions::with_user_ids(users));
        }
        self.room(room_id)?.send(content).await?;
        Ok(())
    }

    pub async fn send_file(
        &self,
        room_id: &str,
        filename: &str,
        mime: &str,
        data: Vec<u8>,
        caption: &str,
    ) -> Result<()> {
        let mime = mime
            .parse::<mime::Mime>()
            .unwrap_or(mime::APPLICATION_OCTET_STREAM);
        self.room(room_id)?
            .send_attachment(safe_filename(filename), &mime, data, {
                let caption = (!caption.trim().is_empty())
                    .then(|| TextMessageEventContent::plain(caption.trim()));
                AttachmentConfig::new().caption(caption)
            })
            .await?;
        Ok(())
    }

    /// Lo que admite la red de este chat, según `com.beeper.room_features`.
    pub async fn room_features(&self, room_id: &str) -> Result<Value> {
        let room = self.room(room_id)?;
        let state = crate::rooms::state_json(&room, "com.beeper.room_features").await;
        Ok(state
            .into_iter()
            .find_map(|e| e.get("content").cloned())
            .unwrap_or(Value::Null))
    }
}

fn parse_poll(
    content: &Value,
    votes: Option<&HashMap<String, Vec<String>>>,
    me: Option<&str>,
) -> Option<Poll> {
    let start = content
        .get("org.matrix.msc3381.poll.start")
        .or_else(|| content.get("m.poll"))?;
    // El texto viene como cadena (inestable) o como lista de representaciones (estable).
    let text = |value: &Value| {
        let direct = value.get("org.matrix.msc1767.text").and_then(Value::as_str);
        let list = value.pointer("/m.text/0/body").and_then(Value::as_str);
        direct
            .or(list)
            .or_else(|| value.get("body").and_then(Value::as_str))
            .map(ToOwned::to_owned)
    };
    let options = start
        .get("answers")?
        .as_array()?
        .iter()
        .filter_map(|answer| {
            let id = answer.get("id").or_else(|| answer.get("m.id"))?.as_str()?;
            let chose = |list: &Vec<String>| list.iter().any(|a| a == id);
            Some(PollOption {
                id: id.to_owned(),
                text: text(answer)?,
                votes: votes.map_or(0, |v| v.values().filter(|l| chose(l)).count() as u32),
                mine: me.and_then(|m| votes?.get(m)).is_some_and(chose),
            })
        })
        .collect();
    Some(Poll {
        question: text(start.get("question")?)?,
        multiple: start
            .get("max_selections")
            .and_then(Value::as_u64)
            .unwrap_or(1)
            > 1,
        options,
    })
}

/// Quita las líneas "> ..." con las que las respuestas antiguas citaban el original.
fn strip_reply_fallback(body: &str) -> String {
    if !body.starts_with("> ") {
        return body.to_owned();
    }
    let rest: Vec<&str> = body.lines().skip_while(|l| l.starts_with('>')).collect();
    rest.join("\n").trim_start().to_owned()
}

/// Completa autor y texto del mensaje citado, si está entre los cargados.
fn fill_replies(messages: &mut [Message]) {
    let known: HashMap<String, (String, String)> = messages
        .iter()
        .map(|m| {
            let text = match m.kind {
                "image" => "📷 Foto".to_owned(),
                "video" => "🎬 Vídeo".to_owned(),
                "audio" => "🎤 Audio".to_owned(),
                "sticker" => "💟 Sticker".to_owned(),
                "file" => "📄 Documento".to_owned(),
                _ => m.body.chars().take(140).collect(),
            };
            (m.id.clone(), (m.sender.clone(), text))
        })
        .collect();
    for reply in messages.iter_mut().filter_map(|m| m.reply_to.as_mut()) {
        if let Some((sender, text)) = known.get(&reply.id) {
            reply.sender.clone_from(sender);
            reply.text.clone_from(text);
        }
    }
}

/// Extrae `<img data-mx-emoticon src="mxc://…" alt=":nombre:">` sin interpretar el HTML.
fn custom_emojis(html: &str) -> Vec<CustomEmoji> {
    let mut out: Vec<CustomEmoji> = Vec::new();
    for tag in html
        .split("<img")
        .skip(1)
        .filter_map(|rest| rest.split_once('>'))
    {
        let attribute = |name: &str| {
            let (_, rest) = tag.0.split_once(&format!("{name}=\""))?;
            rest.split_once('"').map(|(value, _)| value.to_owned())
        };
        let (Some(url), Some(code)) = (attribute("src"), attribute("alt")) else {
            continue;
        };
        let is_emoji = tag.0.contains("data-mx-emoticon");
        if is_emoji && url.starts_with("mxc://") && !out.iter().any(|e| e.code == code) {
            out.push(CustomEmoji { code, url });
        }
    }
    out
}

/// Cuerpo HTML para enviar texto con emojis personalizados. Escapa todo lo demás.
fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// HTML de un texto escrito en Markdown, o `None` si no usa ningún formato.
/// El HTML que escriba el usuario se envía como texto.
fn markdown_html(text: &str) -> Option<String> {
    use pulldown_cmark::{html, Event, Options, Parser, Tag, TagEnd};
    let mut formatted = false;
    let events = Parser::new_ext(text, Options::ENABLE_STRIKETHROUGH).map(|event| {
        match &event {
            Event::Start(Tag::Paragraph) | Event::End(TagEnd::Paragraph) => {}
            Event::Start(_) | Event::End(_) | Event::Code(_) => formatted = true,
            _ => {}
        }
        match event {
            Event::Html(raw) | Event::InlineHtml(raw) => Event::Text(raw),
            Event::SoftBreak => Event::HardBreak,
            other => other,
        }
    });
    let mut out = String::new();
    html::push_html(&mut out, events);
    let out = out.trim();
    // Un solo párrafo no necesita envoltorio.
    let single = out.strip_prefix("<p>").and_then(|s| s.strip_suffix("</p>"));
    let out = single.filter(|s| !s.contains("<p>")).unwrap_or(out);
    formatted.then(|| out.to_owned())
}

/// Sustituye los nombres de emojis personalizados dentro del texto de un HTML.
fn insert_emojis(mut html: String, emojis: &[(String, String)]) -> String {
    let escape = escape_html;
    for (code, url) in emojis {
        if url.starts_with("mxc://") && !code.is_empty() {
            let (code, url) = (escape(code), escape(url));
            let image = format!(
                "<img data-mx-emoticon src=\"{url}\" alt=\"{code}\" title=\"{code}\" height=\"32\">"
            );
            // Solo en el texto: dentro de las etiquetas ya puestas no se toca.
            let mut out = String::new();
            let mut rest = html.as_str();
            while let Some(start) = rest.find('<') {
                let end = rest[start..]
                    .find('>')
                    .map_or(rest.len(), |e| start + e + 1);
                out.push_str(&rest[..start].replace(&code, &image));
                out.push_str(&rest[start..end]);
                rest = &rest[end..];
            }
            out.push_str(&rest.replace(&code, &image));
            html = out;
        }
    }
    html
}

/// Convierte "@Nombre" en un enlace a ese usuario dentro de un HTML ya escapado.
fn html_with_mentions(html: &str, mentions: &[(String, String)]) -> String {
    let escape = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    };
    let mut out = html.to_owned();
    // Los nombres largos primero, para que "Ana María" no se quede en "Ana".
    let mut sorted: Vec<_> = mentions.iter().collect();
    sorted.sort_by_key(|(name, _)| std::cmp::Reverse(name.len()));
    for (name, id) in sorted {
        if name.is_empty() || OwnedUserId::try_from(id.as_str()).is_err() {
            continue;
        }
        let (name, id) = (escape(name), escape(id));
        let mut next = String::new();
        let mut rest = out.as_str();
        // Solo se sustituye en el texto, nunca dentro de etiquetas o de otro enlace.
        while let Some(start) = rest.find('<') {
            let end = if rest[start..].starts_with("<a ") {
                rest[start..]
                    .find("</a>")
                    .map_or(rest.len(), |e| start + e + 4)
            } else {
                rest[start..]
                    .find('>')
                    .map_or(rest.len(), |e| start + e + 1)
            };
            next.push_str(&mention_text(&rest[..start], &name, &id));
            next.push_str(&rest[start..end]);
            rest = &rest[end..];
        }
        next.push_str(&mention_text(rest, &name, &id));
        out = next;
    }
    out
}

fn mention_text(text: &str, name: &str, id: &str) -> String {
    text.replace(
        &format!("@{name}"),
        &format!("<a href=\"https://matrix.to/#/{id}\">{name}</a>"),
    )
}

fn link_previews(content: &Value) -> Vec<LinkPreview> {
    let list = content
        .get("com.beeper.linkpreviews")
        .and_then(Value::as_array);
    list.into_iter()
        .flatten()
        .filter_map(|p| {
            let text = |key: &str| {
                p.get(key)
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_owned()
            };
            let url = Some(text("matched_url"))
                .filter(|u| !u.is_empty())
                .unwrap_or_else(|| text("og:url"));
            let title = text("og:title");
            (url.starts_with("http") && !title.is_empty()).then(|| LinkPreview {
                url,
                title,
                description: text("og:description").chars().take(220).collect(),
            })
        })
        .take(3)
        .collect()
}

fn add_reaction(list: &mut Vec<Reaction>, key: &str, code: Option<&str>, mine: Option<&str>) {
    let index = list.iter().position(|r| r.key == key).unwrap_or_else(|| {
        list.push(Reaction {
            code: code.map(ToOwned::to_owned),
            key: key.to_owned(),
            count: 0,
            mine: None,
        });
        list.len() - 1
    });
    list[index].count += 1;
    if let Some(id) = mine {
        list[index].mine = Some(id.to_owned());
    }
}

/// Nombre de archivo sin rutas ni caracteres de control.
pub(crate) fn safe_filename(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| {
            if c.is_control() || c == '/' || c == '\\' {
                '_'
            } else {
                c
            }
        })
        .take(120)
        .collect();
    let clean = clean.trim_start_matches('.').trim();
    if clean.is_empty() {
        "archivo".into()
    } else {
        clean.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: &str, own: bool) -> Message {
        Message {
            id: id.into(),
            sender: "x".into(),
            body: String::new(),
            timestamp: 0,
            own,
            kind: "text",
            media: None,
            edited: false,
            status: own.then_some("sent"),
            read_at: None,
            reactions: Vec::new(),
            sender_id: String::new(),
            reply_to: None,
            poll: None,
            geo: None,
            mentions_me: false,
            emojis: Vec::new(),
            html: None,
            previews: Vec::new(),
            readers: Vec::new(),
            thread_root: None,
        }
    }

    #[test]
    fn a_receipt_marks_earlier_messages_as_read() {
        let mut all = vec![message("a", true), message("b", false), message("c", true)];
        apply_reads(&mut all, &HashMap::from([("b".to_owned(), 7)]));
        assert_eq!((all[0].status, all[0].read_at), (Some("read"), Some(7)));
        assert_eq!(all[2].status, Some("sent"));
    }

    #[test]
    fn tells_notices_from_bot_messages() {
        let kind = |content: Value| parse_content("m.room.message", &content).unwrap().0;
        let action = json!({"msgtype": "m.notice", "body": "x", "com.beeper.action_message": {}});
        assert_eq!(kind(action), "notice");
        // Un bot normal también usa m.notice y debe verse como mensaje.
        assert_eq!(kind(json!({"msgtype": "m.notice", "body": "hola"})), "text");
    }

    #[test]
    fn counts_poll_votes_and_strips_reply_quotes() {
        let content = json!({"org.matrix.msc3381.poll.start": {
            "question": {"org.matrix.msc1767.text": "¿?"},
            "answers": [{"id": "a", "org.matrix.msc1767.text": "A"}, {"id": "b", "org.matrix.msc1767.text": "B"}]}});
        let votes = HashMap::from([
            ("@yo:x".to_owned(), vec!["b".to_owned()]),
            ("@o:x".to_owned(), vec!["b".to_owned()]),
        ]);
        let poll = parse_poll(&content, Some(&votes), Some("@yo:x")).unwrap();
        assert_eq!(
            (
                poll.options[0].votes,
                poll.options[1].votes,
                poll.options[1].mine
            ),
            (0, 2, true)
        );
        assert_eq!(
            strip_reply_fallback("> <@a:b> hola\n> mundo\n\nvale"),
            "vale"
        );
        assert_eq!(strip_reply_fallback("2 > 1"), "2 > 1");
    }

    #[test]
    fn reads_and_writes_custom_emojis() {
        let html = "hola <img data-mx-emoticon src=\"mxc://s/e\" alt=\":pog:\" height=\"32\"> <img src=\"https://x/y\" alt=\"no\">";
        let found = custom_emojis(html);
        assert_eq!((found.len(), found[0].code.as_str()), (1, ":pog:"));
        let out = insert_emojis(
            escape_html("<b> :a: :b:"),
            &[
                (":a:".into(), "mxc://s/a".into()),
                (":b:".into(), "https://mal".into()),
            ],
        );
        assert!(out.starts_with("&lt;b&gt; <img data-mx-emoticon src=\"mxc://s/a\" alt=\":a:\""));
        // Una URL que no es mxc se ignora, y el nombre no se sustituye dentro de etiquetas.
        assert!(out.ends_with("> :b:") && out.matches("<img").count() == 1);
    }

    #[test]
    fn links_mentions_once() {
        let who = [
            ("Ana".to_owned(), "@a:x".to_owned()),
            ("Ana María".to_owned(), "@m:x".to_owned()),
        ];
        let html = html_with_mentions("hola @Ana María y @Ana", &who);
        assert_eq!(html, "hola <a href=\"https://matrix.to/#/@m:x\">Ana María</a> y <a href=\"https://matrix.to/#/@a:x\">Ana</a>");
    }

    #[test]
    fn formats_markdown_without_letting_html_through() {
        assert_eq!(markdown_html("hola 2*3 y a_b"), None);
        assert_eq!(
            markdown_html("**hola** `x`").unwrap(),
            "<strong>hola</strong> <code>x</code>"
        );
        let html = markdown_html("*a* <script>x</script>").unwrap();
        assert!(!html.contains("<script>") && html.contains("&lt;script&gt;"));
    }

    #[test]
    fn recognizes_floe_attachments() {
        let content = json!({"file": {"v": "com.beeper.floe.v1", "url": "mxc://a/b",
            "floe_key": "k", "floe_header": "h"}});
        assert!(matches!(media_source(&content), Some(Source::Floe { .. })));
    }

    #[test]
    fn parses_media_status_and_filenames() {
        let content =
            json!({"msgtype": "m.image", "body": "pie", "filename": "a.png", "url": "mxc://a/b"});
        let (kind, body, media) = parse_content("m.room.message", &content).unwrap();
        assert_eq!(
            (kind, body.as_str(), media.unwrap().filename.as_str()),
            ("image", "pie", "a.png")
        );
        assert_eq!(
            parse_content("m.room.encrypted", &json!({})).unwrap().0,
            "deleted"
        );
        assert_eq!(
            bridge_status(&json!({"status": "SUCCESS", "delivered_to_users": ["@a:b"]})),
            "delivered"
        );
        assert_eq!(
            bridge_status(&json!({"status": "FAIL_RETRIABLE"})),
            "failed"
        );
        assert_eq!(safe_filename("../../etc/passwd"), "_.._etc_passwd");
    }
}
