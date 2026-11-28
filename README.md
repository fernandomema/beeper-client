# beeper-client

Cliente de escritorio **no oficial** para cuentas de Beeper (y Matrix), escrito en
Rust con Tauri 2 y `matrix-rust-sdk`. No está afiliado a Beeper ni avalado por ellos.

Está en desarrollo y solo se ha probado en Linux. Úsalo bajo tu responsabilidad:
actúa sobre tu cuenta real.

## Compilar

Necesita Rust y las librerías de desarrollo de Tauri para Linux (WebKitGTK 4.1,
GTK 3, librsvg, libayatana-appindicator). Para leer el texto de las imágenes,
además `tesseract` con los idiomas `spa` y `eng`.

```bash
cargo run -p beeper-client
cargo test -p core-client
```

## Estructura

- `core/`: sesión, sincronización, cifrado y todo lo que habla con Matrix.
- `app/`: ventana Tauri y la interfaz en `app/ui/` (HTML, CSS y JS sin bundler).
- `marketplace/`: catálogo de plugins, temas y estilos.
- `plugins/`: ejemplo de plugin.

## Terceros incluidos

- [Leaflet](https://leafletjs.com) (BSD-2, ver `app/ui/vendor/LICENSE`).
- Logotipos de [Simple Icons](https://simpleicons.org) (CC0; las marcas son de sus dueños).
- Datos de emojis de [emojibase](https://emojibase.dev) (MIT).
- Vectores de prueba de [FLOE](https://github.com/Snowflake-Labs/floe-specification) (Apache-2.0).
