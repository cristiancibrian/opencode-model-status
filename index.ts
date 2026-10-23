import { Plugin } from "@opencode/plugin"

/**
 * Entrada de servidor.
 *
 * El plugin vive en la TUI (`./tui`); esta entrada existe para que el paquete
 * se pueda listar en `opencode.json` e instalar con `opencode plugin add`.
 * El CLI detecta el export `./tui` y monta el componente automáticamente.
 */
export default Plugin.define({
  id: "model-status.server",
  setup() {},
})
