//! Prueba de viabilidad: login, tiempo de sync y descifrado. No envía mensajes.
use std::{io::Write, time::Instant};

use anyhow::Result;
use core_client::Session;

fn ask(label: &str) -> Result<String> {
    print!("{label}");
    std::io::stdout().flush()?;
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    Ok(line.trim().to_owned())
}

#[tokio::main]
async fn main() -> Result<()> {
    let session = match Session::restore().await? {
        Some(s) => s,
        None => {
            let server = ask("Servidor (p. ej. matrix.org): ")?;
            let user = ask("Usuario: ")?;
            let password = rpassword::prompt_password("Contraseña (no se muestra): ")?;
            Session::login(&server, &user, &password).await?
        }
    };
    println!("Sesión: {}", session.user_id());

    let start = Instant::now();
    session.sync_once().await?;
    println!("Primer sync: {:.1?}", start.elapsed());

    let key = rpassword::prompt_password("Recovery key (Enter para omitir): ")?;
    if !key.trim().is_empty() {
        session.recover(key.trim()).await?;
        println!("Claves recuperadas");
    }

    let start = Instant::now();
    session.sync_once().await?;
    println!("Sync incremental: {:.1?}", start.elapsed());

    let rooms = session.rooms().await;
    println!("Salas: {}", rooms.len());

    // Solo recuentos: no se imprime contenido de ningún chat.
    let (mut total, mut failed) = (0, 0);
    for room in rooms.iter().take(20) {
        for message in session.messages(&room.id, 80).await? {
            total += 1;
            failed += usize::from(message.kind == "undecryptable");
        }
    }
    println!("Mensajes revisados: {total}, sin descifrar: {failed}");
    Ok(())
}
