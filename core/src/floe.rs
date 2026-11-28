//! Descifrado FLOE (<https://c2sp.org/FLOE>), que usan los puentes de Beeper en
//! los adjuntos (`com.beeper.floe.v1`, MSC4571). Solo AES-256-GCM y SHA-384.

use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use anyhow::{bail, ensure, Context, Result};
use hkdf::Hkdf;
use sha2::Sha384;

const PARAMS_LEN: usize = 10;
const IV_LEN: usize = 32;
const TAG_LEN: usize = 32;
const HEADER_LEN: usize = PARAMS_LEN + IV_LEN + TAG_LEN;
const NONCE_LEN: usize = 12;
/// Marca, nonce y etiqueta GCM que acompañan a cada segmento.
const OVERHEAD: usize = 4 + NONCE_LEN + 16;
/// Cada cuántos segmentos cambia la clave: 2^20.
const ROTATION_BITS: u32 = 20;

fn derive(
    key: &[u8],
    params: &[u8],
    iv: &[u8],
    purpose: &[u8],
    aad: &[u8],
    out: &mut [u8],
) -> Result<()> {
    let info = [params, iv, purpose, aad].concat();
    // La especificación usa HKDF-Expand directamente sobre la clave, de 32 bytes la
    // del archivo. Rellenar con ceros no cambia el HMAC y evita el mínimo del crate.
    let mut prk = [0u8; 48];
    prk[..key.len()].copy_from_slice(key);
    Hkdf::<Sha384>::from_prk(&prk)
        .ok()
        .context("clave no válida")?
        .expand(&info, out)
        .ok()
        .context("no se pudo derivar la clave")
}

/// Descifra el cuerpo completo. Falla si algo está alterado o truncado.
pub fn decrypt(key: &[u8], aad: &[u8], header: &[u8], mut body: &[u8]) -> Result<Vec<u8>> {
    ensure!(key.len() == 32, "la clave debe medir 32 bytes");
    ensure!(
        header.len() == HEADER_LEN,
        "cabecera FLOE de longitud incorrecta"
    );
    let (params, rest) = header.split_at(PARAMS_LEN);
    let (iv, tag) = rest.split_at(IV_LEN);
    // AES-256-GCM (0), SHA-384 (0), longitud de segmento y de IV.
    ensure!(params[..2] == [0, 0], "algoritmo FLOE no admitido");
    let segment_len = u32::from_be_bytes(params[2..6].try_into()?) as usize;
    ensure!(
        params[6..] == (IV_LEN as u32).to_be_bytes(),
        "IV FLOE no admitido"
    );
    ensure!(segment_len > OVERHEAD, "segmento FLOE demasiado pequeño");

    let mut expected = [0u8; TAG_LEN];
    derive(key, params, iv, b"HEADER_TAG:", aad, &mut expected)?;
    let difference = expected
        .iter()
        .zip(tag)
        .fold(0u8, |acc, (a, b)| acc | (a ^ b));
    ensure!(
        difference == 0,
        "la cabecera FLOE no corresponde a esta clave"
    );
    let mut message_key = [0u8; 48];
    derive(key, params, iv, b"MESSAGE_KEY:", aad, &mut message_key)?;

    let mut out = Vec::with_capacity(body.len());
    for number in 0u64.. {
        ensure!(body.len() >= OVERHEAD, "archivo FLOE truncado");
        let marker = u32::from_be_bytes(body[..4].try_into()?);
        let last = marker != u32::MAX;
        let length = if last { marker as usize } else { segment_len };
        if last {
            ensure!(
                length == body.len() && length <= segment_len,
                "último segmento no válido"
            );
        }
        ensure!(
            length >= OVERHEAD && length <= body.len(),
            "archivo FLOE truncado"
        );
        let (segment, remaining) = body.split_at(length);

        let masked = number >> ROTATION_BITS << ROTATION_BITS;
        let purpose = [b"DEK:".as_slice(), &masked.to_be_bytes()].concat();
        let mut segment_key = [0u8; 32];
        derive(&message_key, params, iv, &purpose, aad, &mut segment_key)?;
        let cipher = Aes256Gcm::new_from_slice(&segment_key)
            .ok()
            .context("clave no válida")?;
        let nonce = Nonce::from_slice(&segment[4..4 + NONCE_LEN]);
        let segment_aad = [number.to_be_bytes().as_slice(), &[u8::from(last)]].concat();
        let payload = Payload {
            msg: &segment[4 + NONCE_LEN..],
            aad: &segment_aad,
        };
        let Ok(plain) = cipher.decrypt(nonce, payload) else {
            bail!("el adjunto está dañado o la clave no es correcta");
        };
        out.extend_from_slice(&plain);
        body = remaining;
        if last {
            break;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(text: &str) -> Vec<u8> {
        let digits: Vec<u8> = text.bytes().filter(u8::is_ascii_hexdigit).collect();
        digits
            .chunks(2)
            .map(|c| u8::from_str_radix(std::str::from_utf8(c).unwrap(), 16).unwrap())
            .collect()
    }

    #[test]
    fn official_test_vectors() {
        for (ct, pt) in [
            (
                include_str!("floe_kats/go_GCM256_IV256_4K_ct.txt"),
                include_str!("floe_kats/go_GCM256_IV256_4K_pt.txt"),
            ),
            (
                include_str!("floe_kats/java_lastSegAligned_ct.txt"),
                include_str!("floe_kats/java_lastSegAligned_pt.txt"),
            ),
            (
                include_str!("floe_kats/java_lastSegEmpty_ct.txt"),
                include_str!("floe_kats/java_lastSegEmpty_pt.txt"),
            ),
        ] {
            let ciphertext = hex(ct);
            let (header, body) = ciphertext.split_at(HEADER_LEN);
            assert_eq!(
                decrypt(&[0; 32], b"This is AAD", header, body).unwrap(),
                hex(pt)
            );
            // Alterado o truncado debe fallar.
            assert!(decrypt(&[0; 32], b"This is AAD", header, &body[..body.len() - 1]).is_err());
            assert!(decrypt(&[1; 32], b"This is AAD", header, body).is_err());
        }
    }
}
