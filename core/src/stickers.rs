//! Stickers: pack personal estándar (`m.image_pack`, MSC2545) en la cuenta.

use anyhow::{bail, Context, Result};
use matrix_sdk::ruma::{
    events::{AnyGlobalAccountDataEventContent, GlobalAccountDataEventType},
    serde::Raw,
    RoomId,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::Session;

const PACK: &str = "m.image_pack";
/// Campos propios: el orden y la categoría no existen en el formato estándar.
const ORDER: &str = "dev.beeperclient.order";
const GROUP: &str = "dev.beeperclient.group";
const FOLDERS: &str = "dev.beeperclient.folders";
const MAX_BYTES: usize = 1024 * 1024;

#[derive(Serialize)]
pub struct Sticker {
    pub id: String,
    pub body: String,
    pub url: String,
    pub group: String,
}

#[derive(Deserialize)]
pub struct StickerEdit {
    pub id: String,
    pub body: String,
    pub group: String,
}

fn list(pack: &Value) -> Vec<Sticker> {
    let images = pack.get("images").and_then(Value::as_object);
    let text = |image: &Value, key: &str| {
        image
            .get(key)
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
    };
    let mut out: Vec<Sticker> = images
        .into_iter()
        .flatten()
        .filter_map(|(id, image)| {
            Some(Sticker {
                id: id.clone(),
                body: text(image, "body").unwrap_or_else(|| id.clone()),
                url: text(image, "url")?,
                group: text(image, GROUP).unwrap_or_default(),
            })
        })
        .collect();
    let order: Vec<&str> = pack
        .get(ORDER)
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    // Los añadidos desde otro cliente no están en el orden: van al final.
    out.sort_by_key(|s| {
        order
            .iter()
            .position(|id| *id == s.id)
            .unwrap_or(order.len())
    });
    out
}

/// Aplica nombres, categorías, orden y borrados sin tocar los demás campos.
fn apply(pack: &mut Value, edits: &[StickerEdit], removed: &[String], folders: &[String]) {
    pack[FOLDERS] = json!(folders);
    if let Some(images) = pack.get_mut("images").and_then(Value::as_object_mut) {
        for id in removed {
            images.remove(id);
        }
        for edit in edits {
            if let Some(image) = images.get_mut(&edit.id).and_then(Value::as_object_mut) {
                image.insert("body".into(), json!(edit.body));
                image.insert(GROUP.into(), json!(edit.group));
            }
        }
    }
    if !edits.is_empty() {
        pack[ORDER] = json!(edits.iter().map(|e| &e.id).collect::<Vec<_>>());
    }
}

impl Session {
    pub async fn stickers(&self) -> Vec<Sticker> {
        list(&self.account_data(PACK).await)
    }

    /// Lee el pack del servidor, lo modifica y lo guarda.
    async fn edit_pack(&self, edit: impl FnOnce(&mut Value)) -> Result<()> {
        let kind = GlobalAccountDataEventType::from(PACK);
        let mut pack: Value = match self
            .client
            .account()
            .fetch_account_data(kind.clone())
            .await?
        {
            Some(raw) => serde_json::from_str(raw.json().get())?,
            None => json!({}),
        };
        if !pack.is_object() {
            bail!("pack de stickers no válido");
        }
        edit(&mut pack);
        let raw: Raw<AnyGlobalAccountDataEventContent> = Raw::new(&pack)?.cast_unchecked();
        self.client
            .account()
            .set_account_data_raw(kind, raw)
            .await?;
        Ok(())
    }

    /// `edits` va en el orden en que deben quedar.
    pub async fn update_stickers(
        &self,
        edits: &[StickerEdit],
        removed: &[String],
        folders: &[String],
    ) -> Result<()> {
        self.edit_pack(|pack| apply(pack, edits, removed, folders))
            .await
    }

    /// Carpetas en su orden, incluidas las vacías.
    pub async fn sticker_folders(&self) -> Vec<String> {
        let pack = self.account_data(PACK).await;
        serde_json::from_value(pack.get(FOLDERS).cloned().unwrap_or_default()).unwrap_or_default()
    }

    /// Añade una imagen al pack. Se sube sin cifrar, como cualquier sticker de un pack.
    pub async fn add_sticker(&self, name: &str, mime: &str, data: Vec<u8>) -> Result<()> {
        if data.len() > MAX_BYTES {
            bail!("el sticker supera 1 MB");
        }
        let mime: mime::Mime = mime.parse().context("tipo de imagen no válido")?;
        if mime.type_() != mime::IMAGE {
            bail!("solo se admiten imágenes");
        }
        let size = data.len();
        let response = self.client.media().upload(&mime, data, None).await?;
        let uri = response.content_uri.to_string();
        let id = uri.rsplit('/').next().unwrap_or("sticker").to_owned();
        let image = json!({"url": uri, "body": name, "usage": ["sticker"],
            "info": {"mimetype": mime.to_string(), "size": size, "w": 512, "h": 512}});
        self.edit_pack(|pack| {
            pack["images"][id.as_str()] = image;
        })
        .await
    }

    /// Guarda en el pack un sticker o imagen recibidos.
    pub async fn save_sticker(&self, event_id: &str) -> Result<()> {
        let (name, mime) = self.attachment_info(event_id).await?;
        let data = self.attachment_bytes(event_id).await?;
        self.add_sticker(&name, &mime, data).await
    }

    pub async fn send_sticker(&self, room_id: &str, id: &str) -> Result<()> {
        let room = self
            .client
            .get_room(&RoomId::parse(room_id)?)
            .context("sala desconocida")?;
        let pack = self.account_data(PACK).await;
        let image = pack
            .pointer("/images")
            .and_then(|i| i.get(id))
            .context("sticker no encontrado")?;
        let content = json!({
            "body": image.get("body").and_then(Value::as_str).unwrap_or("sticker"),
            "url": image.get("url").context("sticker sin imagen")?,
            "info": image.get("info").cloned().unwrap_or_else(|| json!({})),
        });
        room.send_raw("m.sticker", content).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_edits_and_removes_stickers() {
        let mut pack = json!({"pack": {"display_name": "x"}, "images": {
            "a": {"url": "mxc://h/a", "info": {"w": 1}}, "b": {"url": "mxc://h/b"}, "c": {"url": "mxc://h/c"}}});
        let edit = |id: &str| StickerEdit {
            id: id.into(),
            body: format!("n{id}"),
            group: "g".into(),
        };
        apply(
            &mut pack,
            &[edit("b"), edit("a")],
            &["c".into()],
            &["g".into(), "vacía".into()],
        );
        assert_eq!(pack[FOLDERS][1], "vacía");
        let stickers = list(&pack);
        assert_eq!(
            stickers.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
            ["b", "a"]
        );
        assert_eq!(
            (stickers[0].body.as_str(), stickers[0].group.as_str()),
            ("nb", "g")
        );
        // Los campos que no se editan se conservan.
        assert_eq!(pack["images"]["a"]["info"]["w"], 1);
        assert_eq!(pack["pack"]["display_name"], "x");
    }
}
