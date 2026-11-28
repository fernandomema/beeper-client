//! Token y clave de la base local en el llavero del sistema (Secret Service).

use anyhow::{Context, Result};
use matrix_sdk::authentication::matrix::MatrixSession;
use serde::{Deserialize, Serialize};

const SERVICE: &str = "beeper-client";

#[derive(Serialize, Deserialize, PartialEq, Clone)]
pub(crate) struct Secrets {
    pub session: MatrixSession,
    /// Clave de cifrado de la base local; `None` en bases creadas sin cifrar.
    pub passphrase: Option<String>,
}

fn entry(account: &str) -> Result<keyring::Entry> {
    keyring::Entry::new(SERVICE, account).context("llavero no disponible")
}

/// Guarda y comprueba que se puede volver a leer antes de darlo por bueno.
pub(crate) async fn save(secrets: &Secrets) -> Result<()> {
    let account = secrets.session.meta.user_id.to_string();
    let data = serde_json::to_string(secrets)?;
    tokio::task::spawn_blocking(move || {
        let entry = entry(&account)?;
        entry.set_password(&data)?;
        anyhow::ensure!(
            entry.get_password()? == data,
            "el llavero no devuelve lo guardado"
        );
        Ok(())
    })
    .await?
}

pub(crate) async fn load(account: &str) -> Result<Secrets> {
    let account = account.to_owned();
    tokio::task::spawn_blocking(move || {
        let data = entry(&account)?
            .get_password()
            .context("no se pudo leer la sesión del llavero; comprueba que está desbloqueado")?;
        Ok(serde_json::from_str(&data)?)
    })
    .await?
}

pub(crate) async fn delete(account: &str) {
    let account = account.to_owned();
    let _ =
        tokio::task::spawn_blocking(move || entry(&account).map(|e| e.delete_credential())).await;
}

/// Comprueba que el llavero funciona antes de depender de él.
pub(crate) async fn available(account: &str) -> bool {
    let account = account.to_owned();
    tokio::task::spawn_blocking(move || {
        let entry = entry(&account)?;
        entry.set_password("prueba")?;
        entry.delete_credential()?;
        Ok::<_, anyhow::Error>(())
    })
    .await
    .is_ok_and(|r| r.is_ok())
}

/// 32 bytes aleatorios en hexadecimal.
pub(crate) fn new_passphrase() -> Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)
        .ok()
        .context("sin generador aleatorio")?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
