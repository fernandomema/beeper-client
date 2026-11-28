//! Cuentas conectadas y conversación con los bots de los puentes.

use anyhow::{bail, Result};
use matrix_sdk::ruma::UserId;
use serde::Serialize;
use serde_json::Value;

use crate::Session;

/// Puentes conocidos: clave de Beeper, nombre visible e identificador de red.
const BRIDGES: &[(&str, &str, &str)] = &[
    ("whatsapp", "WhatsApp", "whatsapp"),
    ("telegram", "Telegram", "telegram"),
    ("signal", "Signal", "signal"),
    ("discordgo", "Discord", "discord"),
    ("slackgo", "Slack", "slack"),
    ("instagramgo", "Instagram", "instagram"),
    ("facebookgo", "Facebook Messenger", "facebook"),
    ("gmessages", "Google Messages", "gmessages"),
    ("googlechat", "Google Chat", "googlechat"),
    ("linkedin", "LinkedIn", "linkedin"),
    ("twitter", "X (Twitter)", "twitter"),
    ("bluesky", "Bluesky", "bluesky"),
    ("gvoice", "Google Voice", "gvoice"),
    ("imessage", "iMessage", "imessage"),
    ("heisenbridge", "IRC", "irc"),
    ("sh-line", "LINE", "line"),
    ("sh-tiktok", "TikTok", "tiktok"),
];

#[derive(Serialize)]
pub struct Login {
    pub id: String,
    pub name: String,
    pub ok: bool,
    pub state: String,
}

#[derive(Serialize)]
pub struct Account {
    pub bridge: String,
    pub name: String,
    pub network: String,
    pub logins: Vec<Login>,
}

pub(crate) fn bot_of(bridge: &str) -> String {
    format!("@{bridge}bot:beeper.local")
}

fn parse_logins(bridge: &Value) -> Vec<Login> {
    let states = bridge.get("remoteState").and_then(Value::as_object);
    states
        .into_iter()
        .flatten()
        .map(|(id, state)| {
            let text = |key: &str| {
                state
                    .get(key)
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
            };
            Login {
                id: text("remote_id").unwrap_or(id).to_owned(),
                name: text("remote_name").unwrap_or(id).to_owned(),
                ok: state.get("ok").and_then(Value::as_bool).unwrap_or_default(),
                state: text("state_event").unwrap_or("UNKNOWN").to_owned(),
            }
        })
        .collect()
}

impl Session {
    /// Todas las redes conocidas; las que tienen sesiones van primero.
    pub async fn accounts(&self) -> Vec<Account> {
        let data = self.account_data("com.beeper.bridge_state").await;
        let bridges = data.get("bridges").and_then(Value::as_object);
        let logins = |key: &str| {
            bridges
                .and_then(|b| b.get(key))
                .map(parse_logins)
                .unwrap_or_default()
        };
        let mut out: Vec<Account> = BRIDGES
            .iter()
            .map(|(key, name, network)| Account {
                bridge: (*key).into(),
                name: (*name).into(),
                network: (*network).into(),
                logins: logins(key),
            })
            .collect();
        // Puentes de la cuenta que no están en la lista: los autoalojados, sobre todo.
        for key in bridges.into_iter().flat_map(|b| b.keys()) {
            if !out.iter().any(|a| a.bridge == *key) {
                let short = key.strip_prefix("sh-").unwrap_or(key);
                out.push(Account {
                    bridge: key.clone(),
                    name: format!("{short} (autoalojado)"),
                    network: short.to_owned(),
                    logins: logins(key),
                });
            }
        }
        out.sort_by_key(|a| a.logins.is_empty());
        out
    }

    /// Abre (o crea) la conversación con el bot de un puente conocido.
    pub async fn bridge_chat(&self, bridge: &str) -> Result<String> {
        let known = BRIDGES.iter().any(|(key, ..)| *key == bridge)
            || self.accounts().await.iter().any(|a| a.bridge == bridge);
        if !known && !is_self_hosted(bridge) {
            bail!("puente desconocido");
        }
        let bot = UserId::parse(bot_of(bridge))?;
        for room in self.client.joined_rooms() {
            let heroes = room.heroes().await;
            let only_bot = !heroes.is_empty() && heroes.iter().all(|h| h.user_id == bot);
            if only_bot
                && room.joined_members_count() <= 2
                && crate::rooms::state_json(&room, "m.bridge").await.is_empty()
            {
                return Ok(room.room_id().to_string());
            }
        }
        Ok(self.client.create_dm(&bot).await?.room_id().to_string())
    }
}

/// Nombre que Beeper admite para un puente propio: `sh-` y minúsculas, cifras o guiones.
fn is_self_hosted(bridge: &str) -> bool {
    bridge.strip_prefix("sh-").is_some_and(|name| {
        (1..=29).contains(&name.len())
            && name
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_safe_self_hosted_names() {
        assert!(is_self_hosted("sh-tiktok"));
        for bad in ["sh-", "tiktok", "sh-a:evil.org", "sh-A", "sh-a b"] {
            assert!(!is_self_hosted(bad), "{bad}");
        }
    }
}
