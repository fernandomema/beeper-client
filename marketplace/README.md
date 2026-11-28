# Marketplace

`catalog.json` va incluido en la app. También se puede apuntar la app a otro
catálogo con la misma forma, publicado en una dirección `https`.

Para proponer una entrada, añádela a `catalog.json` en una petición de cambios.

- **plugins**: `id` (minúsculas, cifras y guiones), `name`, `description`,
  `applies_to` (text, image, video, audio, file) y `command`. El texto del mensaje
  llega por la entrada estándar y `{file}` es la ruta del adjunto. Además:
  - `description` y `example`: en lenguaje normal, sin nombres de programas.
  - `requires`: `[{ "bin": "unzip", "package": "unzip" }]`. La app comprueba que
    estén instalados sin ejecutarlos.
  - `privacy`: `local` si nada sale del equipo, o `internet`.
  - `extensions`: opcional, para limitar los documentos (`["zip"]`).

  Quien revise debe leer el comando: se ejecuta en el equipo de cada usuario.
  Al cambiar el catálogo hay que subir `revision`.
- **themes**: `id`, `name`, `scheme` (light o dark) y `vars` con colores `#rrggbb`.
- **styles**: `id`, `name` y `parts` (shape, fill, tail, bar, shadow).

## Enlazar tu propio catálogo

La app lee el `catalog.json` de la rama `main` de este repositorio. Para ofrecer
tus plugins, temas o estilos sin copiarlos aquí, publica un JSON con la misma
forma en una dirección `https` y propón añadirlo a `catalogs`:

```json
"catalogs": [{ "name": "Mi catálogo", "url": "https://ejemplo.org/catalog.json" }]
```

Solo se siguen los enlaces del catálogo principal (los enlazados no pueden enlazar
más), hasta 20. Cada entrada se muestra con su origen. El contenido de un catálogo
enlazado puede cambiar sin pasar por revisión: la app pide confirmación con el
comando a la vista en cada instalación.
