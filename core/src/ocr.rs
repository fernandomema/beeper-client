//! Texto de una imagen con la posición de cada palabra, para poder seleccionarlo.
//! Usa Tesseract en el propio equipo: la imagen no sale de él.

use std::{os::unix::fs::DirBuilderExt, time::Duration};

use anyhow::{bail, Context, Result};
use serde::Serialize;

use crate::Session;

/// Posiciones en píxeles de la imagen original.
#[derive(Serialize, Debug, PartialEq)]
pub struct Word {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    pub text: String,
    /// Palabras con el mismo número están en la misma línea.
    pub line: u32,
}

#[derive(Serialize)]
pub struct ImageText {
    pub width: u32,
    pub height: u32,
    pub words: Vec<Word>,
}

fn parse_tsv(tsv: &str) -> ImageText {
    let mut out = ImageText {
        width: 0,
        height: 0,
        words: Vec::new(),
    };
    let mut line = 0;
    let mut previous = None;
    for row in tsv.lines().skip(1) {
        let cells: Vec<&str> = row.splitn(12, '\t').collect();
        if cells.len() < 12 {
            continue;
        }
        let number = |i: usize| cells[i].parse::<u32>().unwrap_or(0);
        match cells[0] {
            // Nivel 1: la página entera.
            "1" => (out.width, out.height) = (number(8), number(9)),
            // Nivel 5: palabras. Se descartan las poco fiables.
            "5" => {
                let confidence: f32 = cells[10].parse().unwrap_or(0.0);
                if confidence < 40.0 || cells[11].trim().is_empty() {
                    continue;
                }
                let key = (number(2), number(3), number(4));
                if previous != Some(key) {
                    line += 1;
                    previous = Some(key);
                }
                out.words.push(Word {
                    x: number(6),
                    y: number(7),
                    width: number(8),
                    height: number(9),
                    text: cells[11].trim().to_owned(),
                    line,
                });
            }
            _ => {}
        }
    }
    out
}

impl Session {
    pub async fn image_text(&self, event_id: &str) -> Result<ImageText> {
        let bytes = self.attachment_bytes(event_id).await?;
        let dir = dirs::cache_dir().context("sin caché")?.join(format!(
            "beeper-client/ocr-{}",
            crate::timeline::safe_filename(event_id)
        ));
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)?;
        let path = dir.join("imagen");
        let result = async {
            std::fs::write(&path, bytes)?;
            let run = tokio::process::Command::new("tesseract")
                .arg(&path)
                .args(["stdout", "-l", "spa+eng", "tsv"])
                .kill_on_drop(true)
                .output();
            let output = tokio::time::timeout(Duration::from_secs(60), run)
                .await
                .context("la lectura tardó demasiado")?
                .context("no se pudo ejecutar tesseract")?;
            if !output.status.success() {
                bail!("tesseract no pudo leer la imagen");
            }
            Ok(parse_tsv(&String::from_utf8_lossy(&output.stdout)))
        }
        .await;
        // La imagen descifrada no se queda en disco.
        let _ = std::fs::remove_dir_all(&dir);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_words_and_lines() {
        let tsv = "level\tpage\tblock\tpar\tline\tword\tleft\ttop\twidth\theight\tconf\ttext\n\
            1\t1\t0\t0\t0\t0\t0\t0\t100\t50\t-1\t\n\
            5\t1\t1\t1\t1\t1\t5\t6\t20\t10\t96.5\tHola\n\
            5\t1\t1\t1\t1\t2\t30\t6\t20\t10\t10.0\truido\n\
            5\t1\t1\t1\t2\t1\t5\t20\t20\t10\t90.0\tmundo\n";
        let read = parse_tsv(tsv);
        assert_eq!((read.width, read.height, read.words.len()), (100, 50, 2));
        assert_eq!(
            (
                read.words[0].text.as_str(),
                read.words[0].line,
                read.words[1].line
            ),
            ("Hola", 1, 2)
        );
    }
}
