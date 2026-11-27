/** @jsxImportSource @opentui/solid */

// Plugin TUI de OpenCode: muestra en el sidebar el estado de un modelo y su
// historial de 7 días según status.opencode.ai.
//
// Al pasar el mouse por un segmento de la barra muestra el periodo, el estado,
// el motivo y la duración del incidente, con las horas en America/Tijuana.
//
// Se instala con:
//   opencode plugin add github:cristiancibrian/opencode-model-status
// y se configura en ~/.config/opencode/opencode.json (ver README.md).
// Consulta la API pública cada minuto, guarda el último resultado en el storage
// del plugin y lo pinta de inmediato al arrancar, aunque la red falle.

import "@opentui/solid"
import { Plugin } from "@opencode/plugin/tui"
import { createMemo, createSignal, For, Show } from "solid-js"

/** Endpoint público que alimenta status.opencode.ai (sin autenticación). */
const URL_ESTADO = "https://status.opencode.ai/api/status"
/** La página se recalcula cada minuto; consultamos con la misma cadencia. */
const INTERVALO_MS = 60_000
/** Tiempo máximo de espera antes de conservar el último dato. */
const TIEMPO_LIMITE_MS = 10_000
/** La API publica 7 días en periodos de 3 horas: 56 puntos. */
const PUNTOS_HISTORIAL = 56
/** Cada punto del historial cubre 3 horas. */
const DURACION_PERIODO_MS = 3 * 60 * 60 * 1_000
/** El sidebar es angosto: cada segmento de la barra resume 2 periodos (6 h). */
const PERIODOS_POR_SEGMENTO = 2
/** Zona horaria en la que se muestran las horas del tooltip. */
const ZONA_HORARIA = "America/Tijuana"

/** Nombres legibles de los planes que publica la API. */
const PLANES: Record<string, string> = {
  go: "Go",
  payg: "Pay-as-you-go",
  free: "Free",
}

/** Motivos que reporta la API cuando un modelo no está operativo. */
const RAZONES: Record<string, string> = {
  errors: "errores",
  latency: "lentitud",
  upstream: "proveedor",
  availability: "disponibilidad",
  none: "",
}

/** Texto del tooltip para cada motivo de incidente. */
const PROBLEMAS: Record<string, string> = {
  errors: "Errores",
  latency: "Respuestas lentas",
  upstream: "Proveedor",
  availability: "Sin disponibilidad",
  none: "Sin detalle",
}

type EstadoModelo = "operational" | "degraded" | "outage" | "unknown"

type DatosModelo = {
  estado: EstadoModelo
  razon: string
  ttft: number
  tps: number
}

type PuntoHistorial = {
  /** Inicio del periodo de 3 horas, en epoch ms. */
  inicio: number
  estado: EstadoModelo
  /** Motivo del incidente que cubre este periodo. */
  razon: string
  /** Duración del incidente dentro del periodo. */
  duracionMs: number
}

function normalizarEstado(valor: unknown): EstadoModelo {
  const estado = String(valor ?? "").toLowerCase()
  return estado === "operational" || estado === "degraded" || estado === "outage"
    ? estado
    : "unknown"
}

/** Extrae del JSON el estado del modelo dentro del plan configurado. */
function leerEstado(cuerpo: any, plan: string, modelo: string): DatosModelo | undefined {
  const componentes = Array.isArray(cuerpo?.components) ? cuerpo.components : []
  const componente = componentes.find((item: any) => item?.service === plan)
  if (!componente) return undefined

  const desglose = Array.isArray(componente.breakdown) ? componente.breakdown : []
  const entrada = desglose.find((item: any) => item?.id === modelo)
  if (entrada) {
    return {
      estado: normalizarEstado(entrada.status),
      razon: String(entrada.reason ?? ""),
      ttft: Number(entrada.speed?.ttft) || 0,
      tps: Number(entrada.speed?.tps) || 0,
    }
  }

  // Si el plan degradado nombra al modelo, el problema sí es suyo.
  const mencionado =
    Array.isArray(componente.models) && componente.models.some((item: any) => item?.id === modelo)
  if (mencionado) {
    return {
      estado: normalizarEstado(componente.status),
      razon: String(componente.reason ?? ""),
      ttft: 0,
      tps: 0,
    }
  }

  return { estado: "unknown", razon: "", ttft: 0, tps: 0 }
}

/** Un estado desconocido no compite contra uno observado. */
const PRIORIDAD: Record<EstadoModelo, number> = {
  unknown: 0,
  operational: 1,
  degraded: 2,
  outage: 3,
}

/**
 * Busca el incidente más relevante que toca este periodo y este modelo.
 * Devuelve el motivo y cuánto duró dentro del periodo.
 */
function buscarIncidente(
  incidentes: any[],
  plan: string,
  modelo: string,
  inicio: number,
  fin: number,
): { razon: string; duracionMs: number } {
  let mejor: { prioridad: number; duracionMs: number; razon: string } | undefined

  for (const incidente of incidentes) {
    if (incidente?.service !== plan) continue

    const modelos = Array.isArray(incidente?.models) ? incidente.models : []
    const propio = modelos.find((item: any) => item?.id === modelo)
    // Un incidente con modelos afectados sólo aplica si nombra al nuestro.
    if (modelos.length > 0 && !propio) continue

    const estado = normalizarEstado(incidente?.status)
    if (estado !== "degraded" && estado !== "outage") continue

    const desde = Math.max(inicio, Number(incidente?.startedAt) || inicio)
    const hasta = Math.min(fin, Number(incidente?.resolvedAt) || fin)
    const duracionMs = Math.max(0, hasta - desde)
    if (duracionMs <= 0) continue

    const prioridad = PRIORIDAD[estado]
    const razon = String(propio?.reason ?? incidente?.reason ?? "")
    if (
      !mejor ||
      prioridad > mejor.prioridad ||
      (prioridad === mejor.prioridad && duracionMs > mejor.duracionMs)
    ) {
      mejor = { prioridad, duracionMs, razon }
    }
  }

  return { razon: mejor?.razon ?? "", duracionMs: mejor?.duracionMs ?? 0 }
}

/** Recorta a la última semana y rellena con "sin datos" si aún falta historial. */
function completarHistorial(puntos: PuntoHistorial[]): PuntoHistorial[] {
  const recortado = puntos.slice(-PUNTOS_HISTORIAL)
  if (recortado.length >= PUNTOS_HISTORIAL) return recortado

  const primero = recortado[0]?.inicio ?? Date.now()
  const faltantes = PUNTOS_HISTORIAL - recortado.length
  const relleno = Array.from({ length: faltantes }, (_, indice) => ({
    inicio: primero - (faltantes - indice) * DURACION_PERIODO_MS,
    estado: "unknown" as EstadoModelo,
    razon: "",
    duracionMs: 0,
  }))
  return [...relleno, ...recortado]
}

/** Historial de 7 días del modelo: 56 puntos con su estado e incidente. */
function leerHistorial(cuerpo: any, plan: string, modelo: string): PuntoHistorial[] {
  const historial = Array.isArray(cuerpo?.history) ? cuerpo.history : []
  const incidentes = Array.isArray(cuerpo?.incidents) ? cuerpo.incidents : []

  const puntos = historial.map((entrada: any) => {
    const inicio = Number(entrada?.start) || 0
    const estado = normalizarEstado(entrada?.models?.[plan]?.[modelo])
    const { razon, duracionMs } = buscarIncidente(
      incidentes,
      plan,
      modelo,
      inicio,
      inicio + DURACION_PERIODO_MS,
    )
    return { inicio, estado, razon, duracionMs }
  })

  return completarHistorial(puntos)
}

/** Junta periodos consecutivos y conserva el peor estado de cada grupo. */
function agruparHistorial(puntos: PuntoHistorial[], tamano: number): PuntoHistorial[] {
  const grupos: PuntoHistorial[] = []
  for (let indice = 0; indice < puntos.length; indice += tamano) {
    const grupo = puntos.slice(indice, indice + tamano)
    let peor = grupo[0]
    for (const punto of grupo) {
      if (
        PRIORIDAD[punto.estado] > PRIORIDAD[peor.estado] ||
        (PRIORIDAD[punto.estado] === PRIORIDAD[peor.estado] &&
          punto.duracionMs > peor.duracionMs)
      ) {
        peor = punto
      }
    }
    grupos.push(peor)
  }
  return grupos
}

const formatoNumero = new Intl.NumberFormat("es-MX", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
})

/** "hace 5 min", "hace 3 h", "hace 2 d". */
function hace(momento: number): string {
  const minutos = Math.max(0, Math.round((Date.now() - momento) / 60_000))
  if (minutos < 1) return "hace unos segundos"
  if (minutos < 60) return `hace ${minutos} min`
  const horas = Math.round(minutos / 60)
  if (horas < 24) return `hace ${horas} h`
  const dias = Math.round(horas / 24)
  return `hace ${dias} d`
}

const formatoHora = new Intl.DateTimeFormat("es-MX", {
  timeZone: ZONA_HORARIA,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
})

const formatoDia = new Intl.DateTimeFormat("es-MX", {
  timeZone: ZONA_HORARIA,
  day: "2-digit",
  month: "short",
})

/** Clave yyyy-mm-dd del día en Tijuana, para comparar "hoy" y "ayer". */
function diaClave(momento: number): string {
  const partes = new Intl.DateTimeFormat("en-CA", {
    timeZone: ZONA_HORARIA,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(momento))
  const valor = (tipo: string) => partes.find((parte) => parte.type === tipo)?.value ?? ""
  return `${valor("year")}-${valor("month")}-${valor("day")}`
}

function etiquetaDia(momento: number): string {
  const dia = diaClave(momento)
  if (dia === diaClave(Date.now())) return "Hoy"
  if (dia === diaClave(Date.now() - 86_400_000)) return "Ayer"
  return formatoDia.format(new Date(momento))
}

function rangoHoras(inicio: number): string {
  return `${formatoHora.format(new Date(inicio))}–${formatoHora.format(
    new Date(inicio + DURACION_PERIODO_MS),
  )}`
}

function duracion(ms: number): string {
  const minutos = Math.max(0, Math.round(ms / 60_000))
  if (minutos < 60) return `${minutos} min`
  const horas = Math.floor(minutos / 60)
  const resto = minutos % 60
  return resto ? `${horas} h ${resto} min` : `${horas} h`
}

/** Texto del tooltip: motivo y duración del incidente en ese periodo. */
function detallePunto(punto: PuntoHistorial): string {
  if (punto.estado === "operational") return "Sin incidentes"
  if (punto.estado === "unknown") return "Sin datos"
  const problema = PROBLEMAS[punto.razon] ?? "Sin detalle"
  if (punto.duracionMs <= 0) return problema
  return `${problema} · ${duracion(punto.duracionMs)}`
}

function etiquetaEstado(estado: EstadoModelo): string {
  if (estado === "operational") return "Operando normal"
  if (estado === "degraded") return "Degradado"
  if (estado === "outage") return "Caído"
  return "Sin datos"
}

/** Color semántico del tema activo para el estado del modelo. */
function colorEstado(contexto: any, estado: EstadoModelo) {
  const tema = contexto.theme
  const feedback = tema?.text?.feedback ?? {}
  if (estado === "operational") return feedback.success?.base ?? tema.text.base
  if (estado === "degraded") return feedback.warning?.base ?? tema.text.base
  if (estado === "outage") return feedback.error?.base ?? tema.text.base
  return tema.text.faint ?? tema.text.muted
}

function BloqueEstado(props: any) {
  const tema = props.contexto.theme
  const datos = props.datos

  const estado = createMemo(() => datos.estado as EstadoModelo)
  const color = createMemo(() =>
    datos.sinConexion ? tema.text.muted : colorEstado(props.contexto, estado()),
  )
  const segmentos = createMemo(() =>
    agruparHistorial(
      completarHistorial((datos.historial ?? []) as PuntoHistorial[]),
      props.periodosPorSegmento,
    ),
  )

  const textoEstado = createMemo(() => {
    if (datos.sinConexion) return "Sin conexión"
    if (estado() === "unknown" && !datos.consultadoEn) return "Consultando…"
    return etiquetaEstado(estado())
  })

  const detalle = createMemo(() => {
    const partes: string[] = [props.plan]
    if (datos.sinConexion) {
      if (datos.consultadoEn) {
        partes.push(`último: ${etiquetaEstado(estado())}`)
        partes.push(hace(datos.consultadoEn))
      } else {
        partes.push("no se pudo consultar")
      }
      return partes.join(" · ")
    }

    const razon = RAZONES[datos.razon] ?? datos.razon
    if (razon) {
      partes.push(razon)
    } else if (datos.ttft > 0 && datos.tps > 0) {
      partes.push(`${formatoNumero.format(datos.ttft / 1000)} s`)
      partes.push(`${Math.round(datos.tps)} tok/s`)
    }
    if (datos.consultadoEn) partes.push(hace(datos.consultadoEn))
    return partes.join(" · ")
  })

  return (
    <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} flexShrink={0}>
      <text fg={tema.text.muted}>{"Estado del modelo"}</text>
      <text fg={tema.text.base}>{props.nombreModelo}</text>
      <text fg={color()}>{`● ${textoEstado()}`}</text>
      <box flexDirection="row" flexShrink={0}>
        <For each={segmentos()}>
          {(segmento, indice) => (
            <text
              fg={colorEstado(props.contexto, segmento.estado)}
              selectable={false}
              onMouseOver={(evento: any) => props.alPasar(segmento, evento, indice())}
              onMouseOut={() => props.alSalir(indice())}
            >
              {"▌"}
            </text>
          )}
        </For>
        <text fg={tema.text.faint} selectable={false}>{" 7 d"}</text>
      </box>
      <text fg={tema.text.muted}>{detalle()}</text>
    </box>
  )
}

export default Plugin.define({
  id: "model-status",
  setup(contexto: any) {
    const opciones = contexto.options ?? {}
    const plan = typeof opciones.plan === "string" && opciones.plan ? opciones.plan : "go"
    const modelo =
      typeof opciones.model === "string" && opciones.model
        ? opciones.model
        : "deepseek-v4.1-flash"
    const nombreModelo =
      typeof opciones.label === "string" && opciones.label
        ? opciones.label
        : "DeepSeek V4.1 Flash"
    const nombrePlan =
      typeof opciones.planLabel === "string" && opciones.planLabel
        ? opciones.planLabel
        : (PLANES[plan] ?? plan)
    const intervalo =
      Number(opciones.refreshSeconds) > 0
        ? Math.max(30, Number(opciones.refreshSeconds)) * 1_000
        : INTERVALO_MS
    const periodosPorSegmento =
      Number(opciones.historyGroup) > 0
        ? Math.max(1, Math.floor(Number(opciones.historyGroup)))
        : PERIODOS_POR_SEGMENTO

    const [datos, actualizarDatos] = contexto.storage.store("estado-del-modelo-v2", {
      initial: {
        estado: "unknown" as EstadoModelo,
        razon: "",
        ttft: 0,
        tps: 0,
        consultadoEn: 0,
        sinConexion: false,
        historial: [] as PuntoHistorial[],
      },
    })

    let activo = true
    let salirTimer: ReturnType<typeof setTimeout> | undefined
    let hoverSeq = 0
    let hoverIndice = -1
    const [hover, setHover] = createSignal<
      { punto: PuntoHistorial; x: number; y: number } | undefined
    >(undefined)

    /** Muestra el tooltip del segmento; el retraso evita parpadeos al saltar entre segmentos. */
    const alPasar = (punto: PuntoHistorial, evento: any, indice: number) => {
      hoverSeq++
      hoverIndice = indice
      if (salirTimer) {
        clearTimeout(salirTimer)
        salirTimer = undefined
      }
      setHover({ punto, x: Number(evento?.x) || 0, y: Number(evento?.y) || 0 })
    }

    const alSalir = (indice: number) => {
      // Si ya estamos en otro segmento, este "out" es del anterior y no debe cerrar el tooltip.
      if (indice !== hoverIndice) return
      const secuencia = hoverSeq
      if (salirTimer) clearTimeout(salirTimer)
      salirTimer = setTimeout(() => {
        salirTimer = undefined
        if (secuencia === hoverSeq && indice === hoverIndice) setHover(undefined)
      }, 100)
    }

    /** Consulta la API; si falla conserva el último dato y lo marca sin conexión. */
    const consultar = async (forzar: boolean) => {
      if (!activo) return
      const vigente = datos.consultadoEn > 0 && Date.now() - datos.consultadoEn < intervalo
      if (vigente && !forzar) return

      try {
        const respuesta = await fetch(URL_ESTADO, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(TIEMPO_LIMITE_MS),
        })
        if (!respuesta.ok) throw new Error(`HTTP ${respuesta.status}`)
        const cuerpo = await respuesta.json()
        const resultado = leerEstado(cuerpo, plan, modelo)
        if (!resultado) throw new Error(`plan ${plan} no encontrado`)
        const historial = leerHistorial(cuerpo, plan, modelo)

        await actualizarDatos((borrador: any) => {
          borrador.estado = resultado.estado
          borrador.razon = resultado.razon
          borrador.ttft = resultado.ttft
          borrador.tps = resultado.tps
          borrador.historial = historial
          borrador.consultadoEn = Date.now()
          borrador.sinConexion = false
        })
      } catch {
        await actualizarDatos((borrador: any) => {
          borrador.sinConexion = true
        })
      }
    }

    const quitarSlot = contexto.ui.slot({
      append: "sidebar.content",
      render: () => (
        <BloqueEstado
          contexto={contexto}
          datos={datos}
          nombreModelo={nombreModelo}
          plan={nombrePlan}
          periodosPorSegmento={periodosPorSegmento}
          alPasar={alPasar}
          alSalir={alSalir}
        />
      ),
    })

    const quitarTooltip = contexto.ui.slot({
      append: "app",
      render: () => (
        <Show keyed when={hover()}>
          {(actual) => {
            const tema = contexto.theme
            const ancho = 36
            const alto = 5
            const pantalla = Number((contexto.renderer as any)?.width) || 80
            const punto = actual.punto
            const left = Math.max(0, Math.min(actual.x - 4, pantalla - ancho))
            const top = actual.y >= alto + 1 ? actual.y - alto - 1 : actual.y + 1
            return (
              <box
                position="absolute"
                left={left}
                top={top}
                width={ancho}
                flexDirection="column"
                backgroundColor={tema.background.raised.max}
                border
                borderColor={tema.border.base}
                paddingLeft={1}
                paddingRight={1}
                zIndex={1000}
              >
                <text fg={tema.text.base} wrapMode="none">
                  <b>{`${etiquetaDia(punto.inicio)}, ${rangoHoras(punto.inicio)} (Tijuana)`}</b>
                </text>
                <text fg={colorEstado(contexto, punto.estado)} wrapMode="none">{`● ${etiquetaEstado(
                  punto.estado,
                )}`}</text>
                <text fg={tema.text.muted} wrapMode="none">{detallePunto(punto)}</text>
              </box>
            )
          }}
        </Show>
      ),
    })

    contexto.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "model-status.refresh",
          title: `Actualizar estado de ${nombreModelo}`,
          group: "Estado",
          palette: true,
          run: async () => {
            await consultar(true)
            if (datos.sinConexion) {
              contexto.ui.toast.show({
                message: "No se pudo consultar status.opencode.ai",
                variant: "warning",
              })
              return
            }
            const razon = RAZONES[datos.razon] ?? datos.razon
            const sufijo = razon ? ` · ${razon}` : ""
            contexto.ui.toast.show({
              message: `${etiquetaEstado(datos.estado)} (${nombrePlan})${sufijo}`,
              variant:
                datos.estado === "operational"
                  ? "success"
                  : datos.estado === "degraded"
                    ? "warning"
                    : "error",
            })
          },
        },
      ],
    }))

    void consultar(false)
    const temporizador = setInterval(() => void consultar(false), intervalo)

    return () => {
      activo = false
      clearInterval(temporizador)
      if (salirTimer) clearTimeout(salirTimer)
      if (typeof quitarSlot === "function") quitarSlot()
      if (typeof quitarTooltip === "function") quitarTooltip()
    }
  },
})
