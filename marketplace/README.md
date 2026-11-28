# Marketplace

`catalog.json` va incluido en la app. También se puede apuntar la app a otro
catálogo con la misma forma, publicado en una dirección `https`.

Para proponer una entrada, añádela a `catalog.json` en una petición de cambios.

- **plugins**: `id` (minúsculas, cifras y guiones), `name`, `description`,
  `applies_to` (text, image, video, audio, file) y `command`. El texto del mensaje
  llega por la entrada estándar y `{file}` es la ruta del adjunto.
  Quien revise debe leer el comando: se ejecuta en el equipo de cada usuario.
- **themes**: `id`, `name`, `scheme` (light o dark) y `vars` con colores `#rrggbb`.
- **styles**: `id`, `name` y `parts` (shape, fill, tail, bar, shadow).
