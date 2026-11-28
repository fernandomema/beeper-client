//! Envío de respuestas, notas de voz, encuestas y ubicaciones.

use std::time::Duration;

use anyhow::{bail, ensure, Context, Result};
use matrix_sdk::{
    attachment::{AttachmentConfig, AttachmentInfo, BaseAudioInfo},
    ruma::{EventId, RoomId, UInt, UserId},
    Room,
};
use serde_json::{json, Value};

use crate::Session;

const POLL_START: &str = "org.matrix.msc3381.poll.start";
const POLL_RESPONSE: &str = "org.matrix.msc3381.poll.response";
const TEXT: &str = "org.matrix.msc1767.text";

fn reply_content(text: &str, event_id: &str, sender: &str) -> Value {
    json!({
        "msgtype": "m.text",
        "body": text,
        "m.relates_to": {"m.in_reply_to": {"event_id": event_id}},
        "m.mentions": {"user_ids": [sender]},
    })
}

fn poll_content(question: &str, answers: &[String], multiple: bool) -> Result<Value> {
    let question = question.trim();
    let answers: Vec<&str> = answers
        .iter()
        .map(|a| a.trim())
        .filter(|a| !a.is_empty())
        .collect();
    ensure!(!question.is_empty(), "falta la pregunta");
    ensure!(
        (2..=20).contains(&answers.len()),
        "hacen falta entre 2 y 20 opciones"
    );
    let fallback = answers
        .iter()
        .enumerate()
        .fold(question.to_owned(), |text, (i, a)| {
            format!("{text}\n{}. {a}", i + 1)
        });
    let list: Vec<Value> = answers
        .iter()
        .enumerate()
        .map(|(i, a)| json!({"id": format!("o{i}"), TEXT: a}))
        .collect();
    Ok(json!({
        POLL_START: {
            "question": {TEXT: question},
            "kind": "org.matrix.msc3381.poll.disclosed",
            "max_selections": if multiple { answers.len() } else { 1 },
            "answers": list,
        },
        TEXT: fallback,
    }))
}

fn location_content(latitude: f64, longitude: f64) -> Result<Value> {
    ensure!(
        (-90.0..=90.0).contains(&latitude) && (-180.0..=180.0).contains(&longitude),
        "coordenadas fuera de rango"
    );
    let uri = format!("geo:{latitude:.6},{longitude:.6}");
    Ok(json!({
        "msgtype": "m.location",
        "body": format!("Ubicación: {latitude:.6}, {longitude:.6}"),
        "geo_uri": uri,
        "org.matrix.msc3488.location": {"uri": uri},
    }))
}

impl Session {
    fn joined(&self, room_id: &str) -> Result<Room> {
        self.client
            .get_room(&RoomId::parse(room_id)?)
            .context("sala desconocida")
    }

    pub async fn send_reply(
        &self,
        room_id: &str,
        text: &str,
        event_id: &str,
        sender: &str,
    ) -> Result<()> {
        EventId::parse(event_id)?;
        UserId::parse(sender)?;
        let content = reply_content(text, event_id, sender);
        self.joined(room_id)?
            .send_raw("m.room.message", content)
            .await?;
        Ok(())
    }

    /// Nota de voz en Ogg/Opus, con duración y forma de onda (valores de 0 a 1).
    pub async fn send_voice(
        &self,
        room_id: &str,
        data: Vec<u8>,
        duration_ms: u64,
        waveform: Vec<f32>,
    ) -> Result<()> {
        if !data.starts_with(b"OggS") {
            bail!("la grabación no está en formato Ogg");
        }
        let info = BaseAudioInfo {
            duration: Some(Duration::from_millis(duration_ms)),
            size: UInt::new(data.len() as u64),
            waveform: Some(
                waveform
                    .into_iter()
                    .map(|v| v.clamp(0.0, 1.0))
                    .take(100)
                    .collect(),
            ),
        };
        let mime: mime::Mime = "audio/ogg; codecs=opus".parse()?;
        let config = AttachmentConfig::new().info(AttachmentInfo::Voice(info));
        self.joined(room_id)?
            .send_attachment("voice.ogg", &mime, data, config)
            .await?;
        Ok(())
    }

    pub async fn send_poll(
        &self,
        room_id: &str,
        question: &str,
        answers: &[String],
        multiple: bool,
    ) -> Result<()> {
        let content = poll_content(question, answers, multiple)?;
        self.joined(room_id)?.send_raw(POLL_START, content).await?;
        Ok(())
    }

    pub async fn vote_poll(&self, room_id: &str, poll_id: &str, answers: &[String]) -> Result<()> {
        EventId::parse(poll_id)?;
        let content = json!({
            POLL_RESPONSE: {"answers": answers},
            "m.relates_to": {"rel_type": "m.reference", "event_id": poll_id},
        });
        self.joined(room_id)?
            .send_raw(POLL_RESPONSE, content)
            .await?;
        Ok(())
    }

    pub async fn send_location(&self, room_id: &str, latitude: f64, longitude: f64) -> Result<()> {
        let content = location_content(latitude, longitude)?;
        self.joined(room_id)?
            .send_raw("m.room.message", content)
            .await?;
        Ok(())
    }

    /// Borra un mensaje propio para todos.
    pub async fn delete_message(&self, room_id: &str, event_id: &str) -> Result<()> {
        self.joined(room_id)?
            .redact(&EventId::parse(event_id)?, None, None)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_polls_and_locations() {
        let poll =
            poll_content(" ¿Cena? ", &["Sí".into(), " ".into(), "No".into()], false).unwrap();
        assert_eq!(poll[POLL_START]["answers"].as_array().unwrap().len(), 2);
        assert_eq!(poll[POLL_START]["max_selections"], 1);
        assert_eq!(poll[TEXT], "¿Cena?\n1. Sí\n2. No");
        assert!(poll_content("x", &["solo una".into()], false).is_err());
        assert_eq!(
            location_content(40.4, -3.7).unwrap()["geo_uri"],
            "geo:40.400000,-3.700000"
        );
        assert!(location_content(91.0, 0.0).is_err());
        assert!(location_content(f64::NAN, 0.0).is_err());
    }
}
