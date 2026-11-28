//! Plugins: acciones sobre un mensaje que ejecutan un programa local.
//!
//! Cada plugin es un JSON en `~/.config/beeper-client/plugins/`. La interfaz no
//! puede crearlos ni cambiar el comando: solo elegir uno y un mensaje.

use std::{path::PathBuf, process::Stdio, time::Duration};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use tokio::{io::AsyncWriteExt, process::Command};

use crate::{timeline::safe_filename, Session};

const TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Serialize, Deserialize, Clone)]
pub struct Requirement {
    /// Nombre del ejecutable que se busca en el PATH.
    pub bin: String,
    /// Paquete que lo trae, si se llama distinto.
    #[serde(default)]
    pub package: String,
}

/// Indica si hay un ejecutable con ese nombre en el PATH. No lo ejecuta.
pub fn program_available(name: &str) -> bool {
    let safe = !name.is_empty()
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-+".contains(c));
    let Some(path) = std::env::var_os("PATH").filter(|_| safe) else {
        return false;
    };
    std::env::split_paths(&path).any(|dir| {
        let candidates = [dir.join(name), dir.join(format!("{name}.exe"))];
        candidates.iter().any(|file| is_executable(file))
    })
}

#[cfg(unix)]
fn is_executable(path: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_executable(path: &std::path::Path) -> bool {
    path.is_file()
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Plugin {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// Tipos de mensaje: text, audio, video, image o file.
    pub applies_to: Vec<String>,
    /// Limita los documentos a estas extensiones (sin punto).
    #[serde(default)]
    pub extensions: Vec<String>,
    /// Programas que deben estar instalados.
    #[serde(default)]
    pub requires: Vec<Requirement>,
    /// "local" o "internet", según declara su autor.
    #[serde(default)]
    pub privacy: String,
    /// Cómo se ve el resultado.
    #[serde(default)]
    pub example: String,
    /// Programa y argumentos. `{file}` se sustituye por la ruta del adjunto;
    /// el texto del mensaje llega por la entrada estándar.
    pub command: Vec<String>,
}

pub fn plugin_dir() -> Result<PathBuf> {
    Ok(dirs::config_dir()
        .context("sin directorio de configuración")?
        .join("beeper-client/plugins"))
}

pub fn list_plugins() -> Result<Vec<Plugin>> {
    let Ok(entries) = std::fs::read_dir(plugin_dir()?) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for path in entries.filter_map(|e| e.ok().map(|e| e.path())) {
        if path.extension().is_none_or(|e| e != "json") {
            continue;
        }
        let parsed = serde_json::from_slice::<Plugin>(&std::fs::read(&path)?);
        match parsed {
            Ok(mut plugin) if !plugin.command.is_empty() => {
                plugin.id = path
                    .file_stem()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned();
                out.push(plugin);
            }
            Ok(_) => eprintln!("plugin sin comando: {}", path.display()),
            Err(e) => eprintln!("plugin no válido {}: {e}", path.display()),
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

async fn run(command: &[String], input: &str, file: &str) -> Result<String> {
    let mut args = command.iter().map(|a| a.replace("{file}", file));
    let program = args.next().context("plugin sin comando")?;
    let mut child = Command::new(&program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("no se pudo ejecutar {program}"))?;
    let mut stdin = child.stdin.take().context("sin entrada estándar")?;
    let input = input.to_owned();
    // Se escribe aparte para no bloquear si el programa no lee su entrada.
    tokio::spawn(async move { stdin.write_all(input.as_bytes()).await });
    let output = tokio::time::timeout(TIMEOUT, child.wait_with_output())
        .await
        .context("el plugin tardó demasiado")??;
    if !output.status.success() {
        let error = String::from_utf8_lossy(&output.stderr);
        let tail: String = error
            .trim()
            .lines()
            .rev()
            .take(3)
            .collect::<Vec<_>>()
            .join(" | ");
        bail!("el plugin falló: {tail}");
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .trim()
        .chars()
        .take(20_000)
        .collect())
}

impl Session {
    /// Ejecuta un plugin sobre un texto o sobre el adjunto de un evento.
    pub async fn run_plugin(&self, id: &str, event_id: Option<&str>, text: &str) -> Result<String> {
        let plugin = list_plugins()?
            .into_iter()
            .find(|p| p.id == id)
            .context("plugin no encontrado")?;
        let missing: Vec<&str> = plugin
            .requires
            .iter()
            .filter(|r| !program_available(&r.bin))
            .map(|r| r.bin.as_str())
            .collect();
        if !missing.is_empty() {
            bail!(
                "para usar «{}» falta instalar: {}",
                plugin.name,
                missing.join(", ")
            );
        }
        let Some(event_id) = event_id else {
            return run(&plugin.command, text, "").await;
        };
        let dir = dirs::cache_dir()
            .context("sin caché")?
            .join(format!("beeper-client/plugin-{}", safe_filename(event_id)));
        crate::fsutil::private_dir(&dir)?;
        let path = dir.join("adjunto");
        let result = async {
            std::fs::write(&path, self.attachment_bytes(event_id).await?)?;
            run(&plugin.command, text, &path.to_string_lossy()).await
        }
        .await;
        // El adjunto descifrado no se queda en disco.
        let _ = std::fs::remove_dir_all(&dir);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn passes_text_by_stdin_and_reports_failures() {
        assert_eq!(
            run(&["cat".into()], "hola; rm -rf x", "").await.unwrap(),
            "hola; rm -rf x"
        );
        let echo = ["echo".into(), "{file}".into()];
        assert_eq!(run(&echo, "", "/tmp/a b").await.unwrap(), "/tmp/a b");
        assert!(run(&["false".into()], "", "").await.is_err());
    }

    #[test]
    fn bundled_example_is_valid() {
        let example = include_str!("../../plugins/traducir-ollama.json");
        let plugin: Plugin = serde_json::from_str(example).unwrap();
        assert!(!plugin.command.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn finds_programs_without_running_them() {
        assert!(program_available("sh"));
        for bad in ["no-existe-xyz", "", "/bin/sh", "../sh", "sh;ls", ".."] {
            assert!(!program_available(bad), "{bad}");
        }
    }
}
