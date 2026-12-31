// ============================================================
//  CHATBOT DE WHATSAPP + OPENAI  (openwa-api + webhooks)
//  Memoria conmutable (JSON / PostgreSQL) + panel de administracion.
//
//  npm start ->  servidor + tunel + registro de webhook + panel
// ============================================================

require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const express = require('express');
const multer = require('multer');
const { PDFParse } = require('pdf-parse');
const OpenAI = require('openai');
const { toFile } = require('openai');

// Recibe archivos en memoria (para la base de conocimiento)
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

const { createStore, probarPostgres } = require('./lib/store');
const cfg = require('./lib/config');
const flow = require('./lib/flow');
const calendar = require('./lib/calendar');
const mailer = require('./lib/mailer');
const glpi = require('./lib/glpi');
const tienda = require('./lib/tienda');
const saldoOpenai = require('./lib/saldo-openai');

// ---------------- Configuracion fija (.env) ----------------
const {
  OPENAI_API_KEY,
  OPENWA_API_URL,
  OPENWA_API_KEY,
  OPENWA_SESSION_ID,
  OPENWA_WEBHOOK_SECRET = '',
  PORT = '3000',
  ADMIN_USER = 'admin',
  ADMIN_PASSWORD = '',
} = process.env;

const USE_TUNNEL = (process.env.USE_TUNNEL ?? 'true') === 'true';
const PUBLIC_URL_ENV = process.env.PUBLIC_URL || '';

// Configuracion EDITABLE en caliente desde el panel
const runtime = {
  systemPrompt: process.env.SYSTEM_PROMPT || 'Eres un asistente amable que responde por WhatsApp.',
  model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
  maxHistory: parseInt(process.env.MAX_HISTORY || '10', 10) || 10,
  enableImages: (process.env.ENABLE_IMAGES ?? 'true') === 'true',
  enableAudio: (process.env.ENABLE_AUDIO ?? 'true') === 'true',
  replyInGroups: (process.env.REPLY_IN_GROUPS ?? 'false') === 'true',
  enableFlow: (process.env.ENABLE_FLOW ?? 'false') === 'true',
  nativeButtons: (process.env.NATIVE_BUTTONS ?? 'false') === 'true',
  paused: (process.env.BOT_PAUSED ?? 'false') === 'true',
  enableAutoHandoff: (process.env.ENABLE_AUTO_HANDOFF ?? 'true') === 'true',
  handoffMinutes: parseInt(process.env.HANDOFF_MINUTES || '30', 10) || 30,
  delayMin: parseFloat(process.env.RESPONSE_DELAY_MIN || '1') || 0,
  delayMax: parseFloat(process.env.RESPONSE_DELAY_MAX || '4') || 0,
  showTyping: (process.env.SHOW_TYPING ?? 'true') === 'true',
  sessionId: OPENWA_SESSION_ID, // sesión de WhatsApp activa (cambiable desde el panel)
  ignored: (process.env.IGNORED_CHATS || '').split(',').map((s) => s.trim()).filter(Boolean),
  knowledge: '', // base de conocimiento (precios, datos, FAQs) — se carga al arrancar
  strict: (process.env.STRICT_MODE ?? 'true') === 'true', // solo responder con la info dada
  enableCalendar: (process.env.ENABLE_CALENDAR ?? 'false') === 'true',
  enableSmtp: (process.env.ENABLE_SMTP ?? 'false') === 'true',
  enablePagos: (process.env.ENABLE_PAGOS ?? 'false') === 'true',
  enableGlpi: (process.env.ENABLE_GLPI ?? 'false') === 'true',
  enableTienda: (process.env.ENABLE_TIENDA ?? 'false') === 'true',
  // Recordatorio por inactividad: si el cliente deja de escribir, el bot pregunta si sigue ahí
  enableNudge: (process.env.ENABLE_NUDGE ?? 'true') === 'true',
  nudgeSeconds: parseInt(process.env.NUDGE_SECONDS || '60', 10) || 60,
  // Máximo de recordatorios por conversación (para no insistir una y otra vez)
  nudgeMax: Math.max(0, parseInt(process.env.NUDGE_MAX ?? '1', 10) || 0),
};

// Configura el módulo de la tienda virtual con los valores del entorno
function configurarTienda() {
  tienda.configurar({ url: process.env.STORE_URL || '' });
}
configurarTienda();

// Configura el módulo de GLPI (tickets de soporte) con los valores del entorno
function configurarGlpi() {
  glpi.configurar({
    url: process.env.GLPI_URL || '',
    appToken: process.env.GLPI_APP_TOKEN || '',
    userToken: process.env.GLPI_USER_TOKEN || '',
  });
}
configurarGlpi();

// Configura el módulo de Google Calendar con los valores del entorno
function configurarCalendario() {
  calendar.configurar({
    calendarId: process.env.GOOGLE_CALENDAR_ID || '',
    timezone: process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Bogota',
    credsFile: process.env.GOOGLE_CREDENTIALS_FILE || 'data/google-credentials.json',
    meetLink: process.env.GOOGLE_MEET_LINK || '',
  });
}
configurarCalendario();

// Configura el envío de correo (SMTP) con los valores del entorno
function configurarCorreo() {
  mailer.configurar({
    host: process.env.SMTP_HOST || '',
    port: process.env.SMTP_PORT || 587,
    secure: (process.env.SMTP_SECURE ?? 'false') === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASSWORD || '',
    from: process.env.SMTP_FROM || '',
  });
}
configurarCorreo();

// Plantillas de confirmación de cita (se cargan una vez). La genérica (POSFAC/otros)
// y las personalizadas de Taty (correo HTML + texto de WhatsApp).
const _plantillasCache = {};
function leerPlantilla(archivo) {
  if (_plantillasCache[archivo] === undefined) {
    try { _plantillasCache[archivo] = fs.readFileSync(path.join(__dirname, 'templates', archivo), 'utf8'); }
    catch { _plantillasCache[archivo] = ''; }
  }
  return _plantillasCache[archivo];
}
function plantillaCita() { return leerPlantilla('cita.html'); }
function plantillaCitaTatyHtml() { return leerPlantilla('taty-citacion-demo.html'); }
function plantillaCitaTatyTxt() { return leerPlantilla('taty-citacion-demo.txt'); }

// ¿La demo/cita es del producto Taty? (según la interfaz o el título)
function esDemoTaty(datos = {}) {
  return /\btaty\b/i.test(`${datos.interfaz || ''} ${datos.titulo || ''}`);
}

// Marcadores comunes de las plantillas de cita ([NOMBRE_CLIENTE], [FECHA_DEMO], etc.)
function replCita(evento, datos) {
  const d = datosCita(evento, datos);
  return {
    '[NOMBRE_CLIENTE]': d.nombreCliente || 'cliente',
    '[NOMBRE_EMPRESA]': d.empresa || '—',
    '[FECHA_DEMO]': d.fFecha,
    '[HORA_INICIO]': d.fHoraIni,
    '[HORA_FIN]': d.fHoraFin,
    '[DURACION]': d.dur,
    '[ENLACE_MEET]': d.meet,
  };
}
function aplicarPlantilla(tpl, repl) {
  let out = tpl;
  for (const [k, v] of Object.entries(repl)) out = out.split(k).join(v || '');
  return out;
}

// Calcula los datos formateados de una cita (fecha/hora en español, Colombia)
function datosCita(evento, datos = {}) {
  if (typeof datos === 'string') datos = { emailCliente: datos };
  const tz = calendar.conf.timezone || 'America/Bogota';
  const dIni = evento.inicio && evento.inicio.dateTime ? new Date(evento.inicio.dateTime) : null;
  const dFin = evento.fin && evento.fin.dateTime ? new Date(evento.fin.dateTime) : null;
  const fFecha = dIni
    ? dIni.toLocaleDateString('es-CO', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: tz })
    : ((evento.inicio && evento.inicio.date) || '');
  const fHoraIni = dIni ? dIni.toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz }) : '';
  const fHoraFin = dFin ? dFin.toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz }) : '';
  let dur = '';
  if (dIni && dFin) {
    const min = Math.round((dFin - dIni) / 60000);
    const h = Math.floor(min / 60), mm = min % 60;
    dur = [h ? h + (h === 1 ? ' hora' : ' horas') : '', mm ? mm + ' min' : ''].filter(Boolean).join(' ') || (min + ' min');
  }
  return {
    nombreCliente: datos.nombreCliente || '',
    empresa: datos.empresa || '',
    emailCliente: datos.emailCliente || '',
    titulo: evento.titulo || 'Cita',
    fFecha, fHoraIni, fHoraFin, dur,
    meet: evento.meet || evento.link || '',
  };
}

// Mensaje de confirmación de cita para WhatsApp (mismo formato, en texto)
function mensajeCitaWhatsApp(evento, datos = {}) {
  const d = datosCita(evento, datos);
  const L = ['✅ *¡Cita confirmada!*', '', '📅 *Detalles de la cita*'];
  if (d.empresa) L.push(`🏢 Empresa: ${d.empresa}`);
  if (d.nombreCliente) L.push(`👤 Contacto: ${d.nombreCliente}`);
  if (d.fFecha) L.push(`🗓️ Fecha: ${d.fFecha}`);
  if (d.fHoraIni) L.push(`🕐 Hora: ${d.fHoraIni}${d.fHoraFin ? ' – ' + d.fHoraFin : ''} (hora Colombia)`);
  if (d.dur) L.push(`⏱️ Duración: ${d.dur}`);
  if (d.meet) L.push('💻 Modalidad: Virtual por Google Meet', '', '💻 *Enlace de la reunión*', d.meet);
  if (d.emailCliente) L.push('', `📧 Le enviamos la confirmación con todos los detalles al correo ${d.emailCliente}. Si no la ve en su bandeja de entrada, por favor revise la carpeta de *spam* o correo no deseado.`);
  L.push('', 'Si necesita reagendar o tiene alguna duda, respóndanos por aquí. ¡Le esperamos!');
  return L.join('\n');
}

// Confirmación de cita para WhatsApp con la plantilla PERSONALIZADA de Taty.
// Si la plantilla no está disponible, cae en el mensaje genérico.
function mensajeCitaTatyWhatsApp(evento, datos = {}) {
  const tpl = plantillaCitaTatyTxt();
  if (!tpl) return mensajeCitaWhatsApp(evento, datos);
  return aplicarPlantilla(tpl, replCita(evento, datos)).trim();
}

// Envía la confirmación de una cita por correo (al cliente y/o a ti)
//  datos: { emailCliente, nombreCliente, empresa }  (también acepta solo el email como string)
async function confirmarCita(evento, datos = {}) {
  if (!runtime.enableSmtp || !mailer.disponible()) return;
  if (typeof datos === 'string') datos = { emailCliente: datos };
  const destinatarios = [];
  if (datos.emailCliente) destinatarios.push(datos.emailCliente);
  if (process.env.NOTIFY_EMAIL) destinatarios.push(process.env.NOTIFY_EMAIL);
  if (!destinatarios.length) return;

  const { fFecha, fHoraIni, fHoraFin, dur, meet } = datosCita(evento, datos);

  // Plantilla: la personalizada de Taty si la demo es de Taty; si no, la genérica.
  const taty = esDemoTaty(datos);
  const tpl = (taty && plantillaCitaTatyHtml()) || plantillaCita();
  let html;
  if (tpl) {
    html = aplicarPlantilla(tpl, replCita(evento, datos));
  } else {
    const cuando = (evento.inicio && (evento.inicio.dateTime || evento.inicio.date)) || '';
    html = `<p>Hola,</p><p>Tu cita ha quedado <b>agendada</b>:</p><ul>
      <li><b>${evento.titulo || 'Cita'}</b></li><li>Fecha/hora: ${cuando}</li>
      ${meet ? `<li>Google Meet: <a href="${meet}">${meet}</a></li>` : ''}</ul>
      ${evento.link ? `<p><a href="${evento.link}">Ver en el calendario</a></p>` : ''}<p>¡Te esperamos!</p>`;
  }

  try {
    const asunto = taty ? 'Confirmación de su demostración de Taty' : `Confirmación de su cita: ${evento.titulo || 'Cita'}`;
    await mailer.enviar({ to: destinatarios.join(','), subject: asunto, html });
    console.log('✉️  Confirmación de cita enviada a', destinatarios.join(', '));
  } catch (e) { console.error('✉️  Error enviando confirmación:', e.message); }
}

// --- Base de conocimiento (info que el bot usa para responder) ---
const KNOWLEDGE_FILE = process.env.KNOWLEDGE_FILE || 'data/knowledge.md';
function cargarConocimiento() {
  try { return fs.existsSync(KNOWLEDGE_FILE) ? fs.readFileSync(KNOWLEDGE_FILE, 'utf8') : ''; }
  catch { return ''; }
}
function guardarConocimiento(txt) {
  fs.mkdirSync(path.dirname(KNOWLEDGE_FILE), { recursive: true });
  fs.writeFileSync(KNOWLEDGE_FILE, txt);
  runtime.knowledge = txt;
}
function bloqueConocimiento() {
  return runtime.knowledge && runtime.knowledge.trim()
    ? '\n\n=== INFORMACIÓN DE REFERENCIA (úsala para responder: precios, productos, datos. Si te preguntan algo que está aquí, responde con esta info) ===\n' + runtime.knowledge.trim()
    : '';
}

// Reglas estrictas: el bot solo responde con la info dada y no inventa
const REGLAS_ESTRICTAS =
  '\n\n=== REGLAS ESTRICTAS (OBLIGATORIAS) ===\n' +
  '1. Responde ÚNICAMENTE con la INFORMACIÓN DE REFERENCIA de arriba y el contexto de esta conversación.\n' +
  '2. Si te preguntan algo que NO está en esa información, NO lo inventes ni adivines. Di amablemente que no tienes ese dato y, si aplica, ofrece poner en contacto con un asesor humano.\n' +
  '3. No respondas sobre temas ajenos a este negocio (ni opinión general, ni cosas no relacionadas).\n' +
  '4. Sé coherente, breve y concreto. Si no entiendes la pregunta, pide que la aclaren.';

// Arma el system prompt completo (personalidad + conocimiento + reglas + extra)
function systemBase(extra) {
  let s = runtime.systemPrompt + bloqueConocimiento();
  if (runtime.strict) s += REGLAS_ESTRICTAS;
  if (extra) s += '\n\n' + extra;
  return s;
}

// ¿El chat está en la lista de ignorados? (acepta número, número sin indicativo, o chatId completo)
function estaIgnorado(chatId) {
  if (!chatId) return false;
  const numero = chatId.split('@')[0];
  return runtime.ignored.some((e) => e && (chatId === e || numero === e || numero.endsWith(e) || chatId.includes(e)));
}

// Verificaciones basicas
if (!OPENAI_API_KEY || OPENAI_API_KEY.startsWith('pega_aqui')) {
  console.error('❌ Falta OPENAI_API_KEY en .env'); process.exit(1);
}
if (!OPENWA_API_URL || !OPENWA_API_KEY || !OPENWA_SESSION_ID) {
  console.error('❌ Faltan datos de openwa-api (URL, KEY o SESSION_ID) en .env'); process.exit(1);
}
if (!ADMIN_PASSWORD) {
  console.warn('⚠️  ADMIN_PASSWORD vacio: el panel quedara accesible sin contraseña. ¡Ponle una!');
}

// timeout corto + reintento: si la API de OpenAI se cuelga, no dejamos al cliente esperando para siempre
const openai = new OpenAI({ apiKey: OPENAI_API_KEY, timeout: 90000, maxRetries: 1 });
const port = parseInt(PORT, 10) || 3000;
const store = createStore(process.env);

// Estado en vivo (para el panel)
const state = { startedAt: Date.now(), publicUrl: '', webhookActive: false, messagesHandled: 0 };

// Textos enviados por el BOT (para distinguirlos de tus mensajes manuales)
const botSent = new Map(); // texto -> expira (timestamp)
// Conversaciones en ATENCIÓN HUMANA: chatId -> pausada hasta (timestamp)
const handoff = new Map();
// Nombre del contacto por chatId (para mostrar en el panel quién es cada @lid)
const contactos = new Map();
const telefonos = new Map(); // chatId -> número de teléfono (si el webhook lo trae)
const ticketEvidencia = new Map(); // chatId -> { entityId, titulo, descripcion, nombreCliente, emailCliente, evidencias:[] }
// Entidades (sedes) validadas por NIT vía buscar_entidad en ESTA conversación.
// Candado: consultar_ticket/listar_casos_abiertos SOLO operan sobre entityId aquí presentes.
const entidadesValidadas = new Map(); // chatId -> Set<entityId>
function registrarEntidadesValidadas(chatId, ids) {
  let set = entidadesValidadas.get(chatId);
  if (!set) { set = new Set(); entidadesValidadas.set(chatId, set); }
  for (const id of ids) set.add(Number(id));
}
function entidadValidada(chatId, entityId) {
  const set = entidadesValidadas.get(chatId);
  return !!set && set.has(Number(entityId));
}

// 🔁 Idempotencia: openwa (whatsapp-web.js) a veces entrega el MISMO mensaje
// dos veces en milisegundos, y el bot terminaba respondiendo doble. Guardamos
// una huella del mensaje por ~2 min y descartamos las entregas repetidas.
const mensajesVistos = new Map(); // huella -> timestamp
function mensajeDuplicado(huella, ventanaMs = 120000) {
  if (!huella) return false; // sin datos para deduplicar: no arriesgamos a callar
  const ahora = Date.now();
  // Limpieza perezosa de huellas viejas
  if (mensajesVistos.size > 500) {
    for (const [k, t] of mensajesVistos) if (ahora - t > 120000) mensajesVistos.delete(k);
  }
  const prev = mensajesVistos.get(huella);
  if (prev && ahora - prev < ventanaMs) return true; // ya lo atendimos hace poco
  mensajesVistos.set(huella, ahora);
  return false;
}

// Mejor número disponible para un chat: el del webhook, o el del chatId si es @c.us
function telefonoDe(chatId) {
  if (!chatId) return '';
  if (telefonos.has(chatId)) return telefonos.get(chatId);
  if (chatId.endsWith('@c.us')) return chatId.split('@')[0];
  return '';
}

function marcarEnvioBot(text) {
  if (text) botSent.set(text.trim(), Date.now() + 90000);
}
function esEnvioDelBot(text) {
  const t = (text || '').trim();
  const exp = botSent.get(t);
  if (exp) { botSent.delete(t); if (exp > Date.now()) return true; }
  return false;
}
function handoffActivo(chatId) {
  const until = handoff.get(chatId);
  if (!until) return false;
  if (until > Date.now()) return true;
  handoff.delete(chatId);
  return false;
}
function activarHandoff(chatId) {
  handoff.set(chatId, Date.now() + runtime.handoffMinutes * 60000);
}
function contarHandoff() {
  let n = 0;
  for (const [, until] of handoff) if (until > Date.now()) n++;
  return n;
}

// ============================================================
//  Recordatorio por inactividad ("¿sigue ahí?")
//  Si el cliente deja de escribir tras una respuesta del bot, a los
//  NUDGE_SECONDS le preguntamos si sigue ahí / si aún le interesa el tema.
//  Se dispara UNA sola vez por silencio: solo se re-arma tras una nueva
//  respuesta del bot (es decir, cuando el cliente vuelve a escribir).
// ============================================================
const nudgeTimers = new Map(); // chatId -> timeout
// Estadística por chat para NO insistir: cuántos recordatorios llevamos en la
// conversación actual. Si el cliente vuelve tras un silencio largo, se considera
// una conversación nueva y el contador se reinicia.
const nudgeStats = new Map(); // chatId -> { count, lastClientAt }
const NUDGE_RESET_MS = 3 * 60 * 60 * 1000; // 3 h sin escribir => nueva conversación

function cancelarNudge(chatId) {
  const t = nudgeTimers.get(chatId);
  if (t) { clearTimeout(t); nudgeTimers.delete(chatId); }
}

// Registra que el cliente escribió. Reinicia el contador de recordatorios si pasó
// bastante tiempo desde su último mensaje (nueva conversación).
function registrarMensajeCliente(chatId) {
  if (!chatId) return;
  const now = Date.now();
  const st = nudgeStats.get(chatId);
  if (!st || (now - st.lastClientAt) > NUDGE_RESET_MS) nudgeStats.set(chatId, { count: 0, lastClientAt: now });
  else st.lastClientAt = now;
}

function programarNudge(chatId) {
  cancelarNudge(chatId);
  if (!runtime.enableNudge || !chatId) return;
  // Solo chats personales (no grupos ni estados)
  if (!(chatId.endsWith('@c.us') || chatId.endsWith('@lid'))) return;
  const ms = Math.max(15, runtime.nudgeSeconds) * 1000;
  const t = setTimeout(() => {
    nudgeTimers.delete(chatId);
    dispararNudge(chatId).catch((e) => console.warn('⏰ Recordatorio falló:', e.message));
  }, ms);
  if (t.unref) t.unref(); // no bloquear el cierre del proceso
  nudgeTimers.set(chatId, t);
}

async function dispararNudge(chatId) {
  // Revalidamos condiciones EN EL MOMENTO de disparar (el estado pudo cambiar)
  if (!runtime.enableNudge) return;
  if (runtime.nudgeMax <= 0) return;          // recordatorios desactivados por tope
  if (runtime.paused) return;
  if (estaIgnorado(chatId)) return;
  if (handoffActivo(chatId)) return;          // un humano tomó la conversación
  if (ticketEvidencia.has(chatId)) return;    // está adjuntando evidencia de un caso
  // Tope por conversación: no insistir una y otra vez tras cada silencio.
  const st = nudgeStats.get(chatId);
  if (st && st.count >= runtime.nudgeMax) return;
  const texto = await componerNudge(chatId);
  if (!texto) return;                          // no corresponde recordar (ver componerNudge)
  await sendWhatsApp(chatId, texto);
  const st2 = nudgeStats.get(chatId) || { count: 0, lastClientAt: Date.now() };
  st2.count += 1;
  nudgeStats.set(chatId, st2);
  console.log(`⏰ Recordatorio de inactividad enviado a ${chatId} (${st2.count}/${runtime.nudgeMax})`);
}

// Redacta un recordatorio breve y contextual (menciona el tema pendiente si lo hubo).
async function componerNudge(chatId) {
  const fallback = '¿Sigue por ahí? 😊 Quedo atento por si desea continuar o si tiene cualquier otra pregunta.';
  try {
    const prev = await store.getRecent(chatId, 6);
    if (!prev.length) return null;
    // Si el cliente fue el último en escribir, no corresponde el recordatorio
    const ultimo = prev[prev.length - 1];
    if (ultimo && ultimo.role === 'user') return null;
    const sys = 'Eres parte del equipo de Pronetsys atendiendo por WhatsApp. El cliente lleva un rato sin responder. PRIMERO decide si corresponde o no insistir con un recordatorio. NO corresponde insistir (y entonces NO debes escribir recordatorio) si el cliente, en sus últimos mensajes, YA dijo que va a consultar/pensarlo y volverá, que necesita tiempo, que está esperando respuesta de un asesor o por otro canal, se despidió o agradeció cerrando la conversación, o pidió que no le escribieran. En cualquiera de esos casos responde EXACTAMENTE con la palabra NO_NUDGE (en mayúsculas) y nada más. Si SÍ corresponde recordar, escribe UN mensaje MUY breve (1 o 2 frases), cordial y tratándolo de USTED (PROHIBIDO tutear: nada de "tú", "te", "tienes"). Pregúntele amablemente si sigue ahí y, si en la conversación quedó un tema o producto pendiente, si aún le interesa ese tema (menciónelo en pocas palabras). No repita información extensa, no vuelva a saludar con un "hola" largo, no invente datos ni horarios. Formato WhatsApp (sin markdown de títulos). Responde ÚNICAMENTE con el mensaje para el cliente o con NO_NUDGE.';
    const messages = [
      { role: 'system', content: sys },
      ...prev.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 800) })),
    ];
    const completion = await openai.chat.completions.create({ model: runtime.model, messages, max_tokens: 120, temperature: 0.6 });
    const out = (completion.choices?.[0]?.message?.content || '').trim();
    if (!out) return fallback;
    if (/no_?nudge/i.test(out)) return null;   // el modelo decidió que NO corresponde insistir
    return out;
  } catch (e) {
    console.warn('⏰ No se pudo redactar el recordatorio:', e.message);
    return fallback;
  }
}


// Helpers de openwa-api
function waUrl(p) { return `${OPENWA_API_URL}/api/sessions/${runtime.sessionId}${p}`; }
const waHeaders = { 'X-API-Key': OPENWA_API_KEY, 'Content-Type': 'application/json' };

// Lista los modelos de CHAT disponibles en la cuenta de OpenAI (para el desplegable)
async function getModelos() {
  try {
    const r = await openai.models.list();
    const ids = (r.data || []).map((m) => m.id);
    const excluir = /embedding|whisper|tts|audio|realtime|transcribe|moderation|dall-e|image|search|instruct|babbage|davinci|ada|computer-use|codex/i;
    const conFecha = /-\d{4}-\d{2}-\d{2}$/; // ej. gpt-4o-2024-08-06 (foto con fecha)
    const chat = ids.filter((id) => /^(gpt-|o1|o3|o4|chatgpt)/i.test(id) && !excluir.test(id) && !conFecha.test(id));
    return [...new Set(chat)].sort();
  } catch { return []; }
}

// Lista las sesiones conectadas en openwa-api (para el desplegable del panel)
async function getSessions() {
  try {
    const r = await fetch(`${OPENWA_API_URL}/api/sessions`, { headers: { 'X-API-Key': OPENWA_API_KEY } });
    if (!r.ok) return [];
    const d = await r.json();
    return Array.isArray(d) ? d : (d.data || []);
  } catch { return []; }
}

// ------------------------------------------------------------
//  OpenAI con contexto persistente por conversacion
// ------------------------------------------------------------
// Herramienta de calendario que el modelo puede invocar
const HERRAMIENTA_CAL = {
  type: 'function',
  function: {
    name: 'agendar_evento',
    description: 'Crea una cita o recordatorio en el calendario de Google del negocio cuando el cliente lo solicita.',
    parameters: {
      type: 'object',
      properties: {
        titulo: { type: 'string', description: 'Título breve del evento, ej. "Cita con Juan Pérez"' },
        inicio: { type: 'string', description: 'Fecha y hora de inicio en ISO 8601, ej. "2026-06-10T15:00:00". Calcúlala a partir de la fecha actual indicada en el sistema.' },
        fin: { type: 'string', description: 'Fecha y hora de fin en ISO 8601 (opcional; si falta dura 1 hora).' },
        todoElDia: { type: 'boolean', description: 'true si es un recordatorio de día completo, sin hora.' },
        descripcion: { type: 'string', description: 'Detalles adicionales opcionales (NO repitas nombre/empresa/correo/interfaz: el sistema los agrega solo).' },
        interfaz: { type: 'string', description: 'Qué verá el cliente en la demo: una interfaz de POSFAC (ej. "Restobar", "POS", "Hospedaje") o el producto "Taty" si la demostración es de Taty. Ponlo SIEMPRE.' },
        emailCliente: { type: 'string', description: 'Correo del cliente para enviarle la confirmación (si lo proporciona).' },
        nombreCliente: { type: 'string', description: 'Nombre del cliente/contacto (si lo proporciona).' },
        empresa: { type: 'string', description: 'Nombre de la empresa del cliente (si lo proporciona).' },
        conMeet: { type: 'boolean', description: 'true si la cita es una reunión virtual/videollamada y debe generar un enlace de Google Meet.' },
      },
      required: ['titulo', 'inicio'],
    },
  },
};

// Herramienta para guardar/actualizar la ficha del cliente (mini-CRM)
const HERRAMIENTA_CLIENTE = {
  type: 'function',
  function: {
    name: 'guardar_cliente',
    description: 'Guarda o actualiza la ficha del cliente. Llámala apenas el cliente diga su nombre, correo o empresa, cuando muestre interés en una interfaz, y al cerrar una gestión para actualizar el resumen. Así lo recordaremos en futuros contactos.',
    parameters: {
      type: 'object',
      properties: {
        nombre: { type: 'string', description: 'Nombre completo del cliente (si lo dijo).' },
        email: { type: 'string', description: 'Correo electrónico del cliente (si lo dio).' },
        telefono: { type: 'string', description: 'Teléfono de contacto que dé el cliente (si es distinto al de WhatsApp o si lo confirma).' },
        empresa: { type: 'string', description: 'Empresa del cliente (si la mencionó).' },
        nit: { type: 'string', description: 'NIT de la empresa del cliente (para cotizaciones formales a empresa).' },
        interfaz: { type: 'string', description: 'Interfaz de POSFAC en la que mostró interés (si aplica).' },
        resumen: { type: 'string', description: 'Resumen breve (1-3 frases) de lo conversado y el estado de la gestión.' },
      },
      required: [],
    },
  },
};

// Herramienta para enviar plantillas oficiales de POSFAC por WhatsApp
const HERRAMIENTA_PLANTILLA = {
  type: 'function',
  function: {
    name: 'enviar_plantilla',
    description: 'Envía por WhatsApp una plantilla oficial de POSFAC. Usa "bienvenida" cuando un cliente quiere CONTRATAR/COMPRAR POSFAC (envía pasos de pago + documentación + el QR). Usa "activacion_mensual/trimestral/anual" SOLO cuando se confirme la activación de un plan ya pagado.',
    parameters: {
      type: 'object',
      properties: {
        tipo: { type: 'string', enum: ['bienvenida', 'activacion_mensual', 'activacion_trimestral', 'activacion_anual'], description: 'Cuál plantilla enviar.' },
      },
      required: ['tipo'],
    },
  },
};

// Herramienta para consultar la disponibilidad real del calendario
const HERRAMIENTA_DISPONIBILIDAD = {
  type: 'function',
  function: {
    name: 'consultar_disponibilidad',
    description: 'Consulta en el calendario real qué citas ya están ocupadas en una fecha, para ofrecer al cliente únicamente horarios libres. ÚSALA SIEMPRE antes de proponer o confirmar un horario.',
    parameters: {
      type: 'object',
      properties: {
        fecha: { type: 'string', description: 'Fecha a consultar en formato YYYY-MM-DD (calculada a partir de la fecha actual del sistema).' },
      },
      required: ['fecha'],
    },
  },
};

// Herramienta para cancelar una cita ya agendada
const HERRAMIENTA_CANCELAR = {
  type: 'function',
  function: {
    name: 'cancelar_cita',
    description: 'Cancela (elimina) una cita o demo ya agendada en el calendario. Requiere al menos la fecha (y hora si se sabe) de la cita, o el nombre o correo del cliente.',
    parameters: {
      type: 'object',
      properties: {
        inicio: { type: 'string', description: 'Fecha (y hora si la sabe) de la cita a cancelar, en ISO 8601, ej. "2026-06-10T15:00:00".' },
        nombreCliente: { type: 'string', description: 'Nombre del cliente cuya cita se cancela (opcional).' },
        emailCliente: { type: 'string', description: 'Correo del cliente cuya cita se cancela (opcional).' },
      },
      required: [],
    },
  },
};

// Herramienta de correo que el modelo puede invocar
const HERRAMIENTA_CORREO = {
  type: 'function',
  function: {
    name: 'enviar_correo',
    description: 'Envía un correo electrónico desde la cuenta del negocio cuando el cliente lo solicita (ej. enviarle una cotización, información o un resumen a su email).',
    parameters: {
      type: 'object',
      properties: {
        para: { type: 'string', description: 'Correo del destinatario.' },
        asunto: { type: 'string', description: 'Asunto del correo.' },
        mensaje: { type: 'string', description: 'Cuerpo del correo (texto claro y bien redactado).' },
      },
      required: ['para', 'asunto', 'mensaje'],
    },
  },
};

// Herramientas de soporte (GLPI): identificar entidad, crear y consultar tickets
const HERRAMIENTA_BUSCAR_ENTIDAD = {
  type: 'function',
  function: {
    name: 'buscar_entidad',
    description: 'Busca la empresa/entidad del cliente en GLPI por su NIT (que el cliente DEBE proporcionar). Devuelve el nombre y la lista de sedes/direcciones para elegir. Es OBLIGATORIO llamarla antes de crear o consultar cualquier ticket.',
    parameters: {
      type: 'object',
      properties: { nit: { type: 'string', description: 'NIT que el cliente proporcionó.' } },
      required: ['nit'],
    },
  },
};
const HERRAMIENTA_TICKET_PREPARAR = {
  type: 'function',
  function: {
    name: 'preparar_ticket',
    description: 'Prepara el caso de soporte con los datos recopilados y entra en modo evidencia (a partir de ahí, los archivos que envíe el cliente se adjuntan al caso). Llámala apenas tengas entidad/sede, nombre, correo y descripción. NO crea el caso todavía.',
    parameters: {
      type: 'object',
      properties: {
        entityId: { type: 'number', description: 'id de la sede/entidad elegida (de buscar_entidad).' },
        titulo: { type: 'string', description: 'Resumen corto del problema (una línea).' },
        descripcion: { type: 'string', description: 'Descripción detallada del problema reportado.' },
        nombreCliente: { type: 'string', description: 'Nombre del cliente que reporta.' },
        emailCliente: { type: 'string', description: 'Correo del cliente que reporta.' },
      },
      required: ['entityId', 'titulo', 'descripcion'],
    },
  },
};
const HERRAMIENTA_TICKET_FINALIZAR = {
  type: 'function',
  function: {
    name: 'finalizar_ticket',
    description: 'Crea el caso en GLPI (con la evidencia ya recibida) cuando el cliente indica que terminó de enviar evidencia o que no tiene. Requiere haber llamado preparar_ticket antes.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
};
const HERRAMIENTA_TICKET_ESTADO = {
  type: 'function',
  function: {
    name: 'consultar_ticket',
    description: 'Consulta el estado de un ticket por su número, SOLO dentro de la entidad ya identificada (aislamiento). Requiere haber llamado buscar_entidad antes.',
    parameters: {
      type: 'object',
      properties: {
        numero: { type: 'string', description: 'Número del ticket a consultar.' },
        entityId: { type: 'number', description: 'id de la entidad del cliente (de buscar_entidad). Obligatorio para aislar.' },
      },
      required: ['numero', 'entityId'],
    },
  },
};
const HERRAMIENTA_CASOS_ABIERTOS = {
  type: 'function',
  function: {
    name: 'listar_casos_abiertos',
    description: 'Lista los tickets ABIERTOS de la entidad del cliente (con su último comentario), para cuando el cliente no sabe el número de su caso. Requiere haber identificado la entidad con buscar_entidad.',
    parameters: {
      type: 'object',
      properties: { entityId: { type: 'number', description: 'id de la entidad del cliente (de buscar_entidad).' } },
      required: ['entityId'],
    },
  },
};

// Herramientas de la tienda virtual (store.pronetsys.com.co)
const HERRAMIENTA_TIENDA_BUSCAR = {
  type: 'function',
  function: {
    name: 'buscar_en_tienda',
    description: 'Busca productos en la tienda virtual de Pronetsys (store.pronetsys.com.co) y devuelve nombre, precio y enlace. Úsala SIEMPRE que el cliente pregunte por un producto, su precio o disponibilidad (equipos, portátiles, periféricos, redes/switches, CCTV, impresión, UPS, licencias, etc.), AUNQUE lo describa con muchas características. El sistema ya normaliza el término (quita acentos, guiones y palabras vacías) y amplía la búsqueda para traer la mayor cantidad de coincidencias y opciones relacionadas.',
    parameters: {
      type: 'object',
      properties: { consulta: { type: 'string', description: 'Palabras clave CORTAS, no la frase completa del cliente. Use el tipo de producto y, si acaso, la marca o 1 característica clave (ej.: "switch gigabit", "switch 24 puertos", "impresora etiquetas", "mouse logitech", "portátil dell"). NO incluya frases largas con muchas especificaciones ni palabras como "necesito/cotizar/para": reducen las coincidencias. Si busca por un modelo con guion (ej. "BT-461P"), puede escribirlo con o sin guion. Puede hacer 2-3 búsquedas con términos distintos si la primera trae pocas opciones.' } },
      required: ['consulta'],
    },
  },
};
const HERRAMIENTA_TIENDA_PRODUCTO = {
  type: 'function',
  function: {
    name: 'ver_producto_tienda',
    description: 'Obtiene el detalle de UN producto de la tienda (características/especificaciones, precio, disponibilidad y garantía) a partir de su enlace. Úsala cuando el cliente pida características o detalles de un producto específico que apareció en la búsqueda.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'URL del producto en store.pronetsys.com.co (de buscar_en_tienda).' } },
      required: ['url'],
    },
  },
};
const HERRAMIENTA_TIENDA_PEDIDO = {
  type: 'function',
  function: {
    name: 'consultar_pedido_tienda',
    description: 'Consulta el ESTADO de un pedido de la tienda virtual (store.pronetsys.com.co) y, si está pendiente de pago, las indicaciones para pagar. Úsala cuando el cliente pregunte por su pedido/compra/orden. REQUIERE dos datos: el código del pedido (empieza por "PS-") y el correo con el que compró; si falta alguno, pídeselo ANTES de llamar la herramienta.',
    parameters: {
      type: 'object',
      properties: {
        codigo: { type: 'string', description: 'Código del pedido tal como lo tiene el cliente (empieza por "PS-", ej. "PS-261120-A1B2C").' },
        email: { type: 'string', description: 'Correo electrónico con el que se realizó la compra.' },
      },
      required: ['codigo', 'email'],
    },
  },
};

// Herramienta para enviar el QR de pago (Bre-B) como imagen
const HERRAMIENTA_QR = {
  type: 'function',
  function: {
    name: 'enviar_qr_pago',
    description: 'Envía al cliente la imagen del código QR de pago (Bre-B) cuando pide el QR, quiere pagar por QR o por Bre-B desde su banco.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
};

// Ruta del archivo del QR de pago (busca el que exista: png/jpg) y si está disponible
function pagoQrFile() {
  if (process.env.PAGO_QR_FILE) return path.resolve(process.env.PAGO_QR_FILE);
  for (const ext of ['.png', '.jpg', '.jpeg']) {
    const p = path.resolve('data/qr-pago' + ext);
    if (fs.existsSync(p)) return p;
  }
  return path.resolve('data/qr-pago.png'); // por defecto (puede no existir aún)
}
function qrDisponible() { try { return fs.existsSync(pagoQrFile()); } catch { return false; } }

// Prepara el QR para envío por WhatsApp: máx 640px y ~60 KB (probado que el
// celular lo descarga bien y cabe bajo el límite de body del proxy de openwa).
// Re-codifica al vuelo si el archivo guardado es más grande, con caché en memoria.
let _qrEnvioCache = null; // { mtime, b64, mime }
async function qrParaEnvio() {
  const file = pagoQrFile();
  const st = fs.statSync(file);
  if (_qrEnvioCache && _qrEnvioCache.mtime === st.mtimeMs) return _qrEnvioCache;
  let buf = fs.readFileSync(file);
  let mime = /\.jpe?g$/i.test(file) ? 'image/jpeg' : 'image/png';
  try {
    const { Jimp } = require('jimp');
    const img = await Jimp.read(buf);
    if (buf.length > 70 * 1024 || img.width > 640 || img.height > 640) {
      if (img.width > 640 || img.height > 640) img.scaleToFit({ w: 640, h: 640 });
      buf = await img.getBuffer('image/jpeg', { quality: 80 });
      mime = 'image/jpeg';
      console.log(`💳 QR preparado para envío: ${img.width}x${img.height}, ${Math.round(buf.length / 1024)} KB`);
    }
  } catch (e) { console.warn('💳 No se pudo reducir el QR para envío (se usa tal cual):', e.message); }
  _qrEnvioCache = { mtime: st.mtimeMs, b64: buf.toString('base64'), mime };
  return _qrEnvioCache;
}

// Devuelve las herramientas activas según lo configurado
function herramientasActivas() {
  const t = [HERRAMIENTA_CLIENTE, HERRAMIENTA_PLANTILLA];
  if (runtime.enableCalendar && calendar.disponible()) t.push(HERRAMIENTA_CAL, HERRAMIENTA_CANCELAR, HERRAMIENTA_DISPONIBILIDAD);
  if (runtime.enableSmtp && mailer.disponible()) t.push(HERRAMIENTA_CORREO);
  if (runtime.enablePagos && qrDisponible()) t.push(HERRAMIENTA_QR);
  if (runtime.enableGlpi && glpi.disponible()) t.push(HERRAMIENTA_BUSCAR_ENTIDAD, HERRAMIENTA_TICKET_PREPARAR, HERRAMIENTA_TICKET_FINALIZAR, HERRAMIENTA_TICKET_ESTADO, HERRAMIENTA_CASOS_ABIERTOS);
  if (runtime.enableTienda && tienda.disponible()) t.push(HERRAMIENTA_TIENDA_BUSCAR, HERRAMIENTA_TIENDA_PRODUCTO, HERRAMIENTA_TIENDA_PEDIDO);
  return t;
}

// Crea el caso en GLPI a partir del flujo en preparación (modo evidencia) y arma
// el mensaje para el cliente. Reutilizable: lo usa finalizar_ticket (si el modelo
// lo llama) y el webhook (cuando el cliente escribe "listo"), sin depender del modelo.
async function crearTicketDesdeFlujo(chatId) {
  const flujo = ticketEvidencia.get(chatId);
  if (!flujo) return { ok: false, motivo: 'No hay un caso en preparación. Recopila los datos y llama "preparar_ticket" primero.' };
  if (flujo.entityId == null || flujo.entityId === '' || Number(flujo.entityId) === 0) {
    // Sin una entidad/sede válida el caso quedaría en la raíz y no se asociaría al NIT.
    return { ok: false, motivo: 'Falta identificar la sede/entidad del cliente. Pídele el NIT, llama "buscar_entidad", elige la sede y vuelve a preparar el caso con ese entityId.' };
  }
  const tel = telefonoDe(chatId);
  const contenido = `${flujo.descripcion || ''}\n\n--- Datos de contacto (vía WhatsApp) ---\n`
    + `Nombre: ${flujo.nombreCliente || '(no proporcionado)'}\n`
    + `Correo: ${flujo.emailCliente || '(no proporcionado)'}\n`
    + `WhatsApp: ${tel ? '+' + tel : chatId}`;
  const t = await glpi.crearTicket({ titulo: flujo.titulo, descripcion: contenido, entityId: flujo.entityId });
  let adjuntados = 0;
  for (const ev of flujo.evidencias) {
    try { await glpi.adjuntarDocumento(t.id, ev); adjuntados++; }
    catch (e) { console.warn('📎 No se pudo adjuntar evidencia:', e.message); }
  }
  ticketEvidencia.delete(chatId); // solo se borra el estado si el caso se creó bien
  console.log(`🎫 (chat) ${chatId} creó ticket #${t.id} en entidad ${flujo.entityId} con ${adjuntados}/${flujo.evidencias.length} adjunto(s)`);
  try {
    await store.upsertCliente(chatId, {
      nombre: flujo.nombreCliente, email: flujo.emailCliente, telefono: tel,
      resumen: `Creó ticket de soporte #${t.id}: ${flujo.titulo}`,
    });
  } catch (e) { console.warn('🗂️  No se pudo actualizar la ficha tras crear ticket:', e.message); }
  const mensajeCliente = `✅ Su caso de soporte quedó registrado con el número *#${t.id}*.`
    + (adjuntados ? ` Se adjuntaron ${adjuntados} evidencia(s).` : '')
    + `\n\nSalvo que sea un daño físico que no se pueda resolver de forma remota, la atención es *remota*: por favor descargue la app de asistencia aquí: https://asistencia.pronetsys.com.co/downloads`
    + `\n\nUn técnico lo contactará pronto para validar la novedad. Resumen: caso *#${t.id}* — "${flujo.titulo}". Quedamos atentos.`;
  return { ok: true, id: t.id, adjuntados, mensajeCliente, titulo: flujo.titulo };
}

// Ejecuta una herramienta pedida por el modelo y devuelve el resultado (texto).
// ctx.respuestaDirecta: si se define, ese texto se envía al cliente TAL CUAL (sin que el modelo lo reescriba).
async function ejecutarHerramienta(nombre, args, chatId, ctx = {}) {
  if (nombre === 'agendar_evento') {
    // Candado anti-duplicados: si el modelo llama la herramienta 2 veces en el mismo turno, solo agendamos una
    if (ctx.agendado) {
      console.warn(`🔒 (chat) ${chatId}: intento de agendar DUPLICADO en el mismo turno; ignorado`);
      return 'La cita YA quedó agendada y la confirmación ya fue enviada. NO la agendes de nuevo.';
    }
    ctx.agendado = true;
    // Descripción del evento construida por el sistema (datos garantizados, no depende del modelo)
    const lineas = [];
    if (args.interfaz) lineas.push(`Interfaz solicitada: ${args.interfaz}`);
    if (args.nombreCliente) lineas.push(`Contacto: ${args.nombreCliente}`);
    if (args.empresa) lineas.push(`Empresa: ${args.empresa}`);
    if (args.emailCliente) lineas.push(`Correo: ${args.emailCliente}`);
    const tel = telefonoDe(chatId);
    lineas.push(tel ? `WhatsApp del solicitante: +${tel.replace(/^\+/, '')}` : `Chat de WhatsApp del solicitante: ${chatId}`);
    if (args.descripcion) lineas.push('', args.descripcion);
    args.descripcion = lineas.join('\n');

    const ev = await calendar.crearEvento(args);
    const datosCliente = { emailCliente: args.emailCliente, nombreCliente: args.nombreCliente, empresa: args.empresa, interfaz: args.interfaz, titulo: args.titulo };
    const demoTaty = esDemoTaty(datosCliente);
    console.log(`📅 (chat) ${chatId} agendó: ${ev.titulo}`, ev.meet ? '(con Meet)' : '', demoTaty ? '[Taty]' : '');
    await confirmarCita(ev, datosCliente);
    // Actualizar la ficha del cliente automáticamente con lo que dio al agendar
    try {
      await store.upsertCliente(chatId, {
        nombre: args.nombreCliente, email: args.emailCliente, empresa: args.empresa,
        interfaz: args.interfaz, telefono: telefonoDe(chatId),
        resumen: `Agendó demo de ${args.interfaz || 'POSFAC'} para ${args.inicio}.`,
      });
    } catch (e) { console.warn('🗂️  No se pudo actualizar la ficha del cliente:', e.message); }
    // La confirmación al cliente va con formato fijo (plantilla), no la deja parafrasear el modelo.
    // Si la demo es de Taty, usa la plantilla personalizada de Taty.
    ctx.respuestaDirecta = demoTaty ? mensajeCitaTatyWhatsApp(ev, datosCliente) : mensajeCitaWhatsApp(ev, datosCliente);
    return 'Cita agendada y confirmación enviada al cliente.';
  }
  if (nombre === 'guardar_cliente') {
    await store.upsertCliente(chatId, { ...args, telefono: args.telefono || telefonoDe(chatId) });
    console.log(`🗂️  (chat) ${chatId} ficha de cliente actualizada`, args.nombre ? `(${args.nombre})` : '');
    return 'Ficha del cliente guardada. Continúa la conversación con normalidad.';
  }
  if (nombre === 'enviar_plantilla') {
    const mapa = {
      bienvenida: 'mensaje_bienvenida_posfac.txt',
      activacion_mensual: 'activacion_mensual_posfac.txt',
      activacion_trimestral: 'activacion_trimestral_posfac.txt',
      activacion_anual: 'activacion_anual_posfac.txt',
    };
    const archivo = mapa[args.tipo];
    if (!archivo) return 'Tipo de plantilla no válido.';
    let texto;
    try {
      const r = await fetch('https://posfac.com/pago/' + archivo);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      texto = await r.text();
    } catch (e) { return 'No pude obtener la plantilla en este momento (' + e.message + '). Intenta más tarde o comparte la información manualmente.'; }
    await sendWhatsApp(chatId, texto);
    // La bienvenida menciona el QR "adjunto": enviarlo también
    if (args.tipo === 'bienvenida' && runtime.enablePagos && qrDisponible()) {
      try { const qr = await qrParaEnvio(); await sendWhatsAppImage(chatId, { base64: qr.b64, mimetype: qr.mime, filename: 'qr-pago.jpg', caption: 'Código QR para pago (Bre-B).' }); }
      catch (e) { console.warn('📄 QR de bienvenida:', e.message); }
    }
    console.log(`📄 (chat) ${chatId} recibió plantilla: ${args.tipo}`);
    return `Plantilla "${args.tipo}" enviada al cliente por WhatsApp${args.tipo === 'bienvenida' ? ' (junto con el QR)' : ''}. Confírmalo brevemente y ofrécele ayuda con el pago o los documentos. NO repitas el contenido de la plantilla.`;
  }
  if (nombre === 'consultar_disponibilidad') {
    const fecha = String(args.fecha || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return 'Fecha inválida: usa el formato YYYY-MM-DD.';
    // Ventana del día en UTC: cubre de sobra el horario laboral de Colombia (UTC-5)
    const evs = await calendar.listarEventos(fecha + 'T00:00:00Z', fecha + 'T23:59:59Z', 50);
    const conHora = evs.filter((e) => String(e.inicio || '').includes('T'));
    console.log(`📅 (chat) ${chatId} consultó disponibilidad del ${fecha}: ${conHora.length} cita(s)`);
    if (!conHora.length) {
      return `El ${fecha} no hay citas en el calendario: todo el horario de atención (lunes a viernes, 8:00 a. m. a 6:00 p. m., hora Colombia) está libre.`;
    }
    const tz = calendar.conf.timezone || 'America/Bogota';
    const f = (s) => new Date(s).toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz });
    const ocupados = conHora.map((e) => `${f(e.inicio)} a ${f(e.fin)}`).join(' · ');
    return `Rangos YA OCUPADOS el ${fecha} (hora Colombia): ${ocupados}. Ofrece únicamente horarios que NO choquen con esos rangos, dentro del horario de atención (lunes a viernes, 8:00 a. m. a 6:00 p. m.).`;
  }
  if (nombre === 'cancelar_cita') {
    const borrados = await calendar.cancelarCita(args);
    console.log(`🗑️  (chat) ${chatId} canceló ${borrados.length} cita(s)`);
    if (!borrados.length) return 'No encontré ninguna cita con esos datos. Pídele al cliente la fecha/hora exacta o su correo para ubicarla.';
    return 'Citas canceladas: ' + borrados.map((b) => `"${b.titulo}"`).join(', ') + '. Confirma al cliente la cancelación.';
  }
  if (nombre === 'enviar_qr_pago') {
    const caption = process.env.PAGO_QR_CAPTION || 'Escanea este código QR desde la app de tu banco para pagar con Bre-B. Llave: @pronetsys';
    // Enviar SIEMPRE en base64 reducido a max 640px (~60 KB):
    // - las imágenes grandes suben corruptas a WhatsApp y el celular dice "descarga fallida"
    // - reducido cabe bajo el límite de body (~100 KB) del proxy de openwa
    const qr = await qrParaEnvio();
    await sendWhatsAppImage(chatId, { base64: qr.b64, mimetype: qr.mime, filename: 'pago-pronetsys.jpg', caption });
    console.log(`💳 (chat) ${chatId} recibió el QR de pago (${Math.round(qr.b64.length / 1024)} KB base64)`);
    return 'El QR de pago ya se le envió al cliente como imagen (con la llave Bre-B). Solo confirma brevemente; NO repitas el contenido del QR.';
  }
  if (nombre === 'buscar_entidad') {
    const cli = await glpi.resolverCliente(args.nit);
    if (!cli) {
      console.log(`🎫 (chat) ${chatId} NIT sin contrato: ${args.nit}`);
      return `El NIT ${args.nit} NO está registrado = no tiene contrato activo. NO crees ticket. Explícale con cortesía que el soporte técnico es solo para clientes con contrato activo y dale el WhatsApp del asesor: 3014665399 (https://wa.me/573014665399). Permítele verificar el NIT por si lo escribió mal. NO reveles otras empresas.`;
    }
    console.log(`🎫 (chat) ${chatId} entidad: ${cli.nombre} (${cli.ubicaciones.length} sede/s)`);
    // Candado: a partir de aquí el chat SÍ puede consultar tickets de estas sedes.
    registrarEntidadesValidadas(chatId, cli.ubicaciones.map((u) => u.id));
    const sedes = cli.ubicaciones.map((u, i) => `  ${i + 1}. ${u.nombre}${u.direccion ? ' — ' + u.direccion : ''} [entityId=${u.id}]`).join('\n');
    return `Empresa encontrada: "${cli.nombre}".\nSedes/direcciones disponibles:\n${sedes}\n\n`
      + (cli.ubicaciones.length > 1
        ? 'Pregúntale al cliente EN CUÁL sede presenta el problema (muéstrale la lista con sus direcciones, sin los entityId) y usa el entityId de la que elija.'
        : 'Solo hay una sede; usa ese entityId directamente, sin preguntar.')
      + ' SOLO puedes trabajar con esta empresa; nunca menciones ni uses datos de otras entidades.';
  }
  if (nombre === 'preparar_ticket') {
    const prev = ticketEvidencia.get(chatId);
    ticketEvidencia.set(chatId, {
      entityId: args.entityId, titulo: args.titulo, descripcion: args.descripcion,
      nombreCliente: args.nombreCliente, emailCliente: args.emailCliente,
      // Conserva la evidencia ya recibida si se vuelve a preparar (no la borra)
      evidencias: prev && Array.isArray(prev.evidencias) ? prev.evidencias : [],
    });
    console.log(`🎫 (chat) ${chatId} preparó el caso (esperando evidencia)`);
    return 'Datos del caso guardados. AHORA dile al cliente que, si tiene evidencia del problema (foto/captura, PDF o video), la envíe por este chat; y que cuando termine, o si no tiene, escriba "listo". El SISTEMA crea el caso automáticamente cuando el cliente escriba "listo": NO vuelvas a llamar preparar_ticket, buscar_entidad ni ninguna otra herramienta; solo transmite ese mensaje y espera. NO crees el caso aún.';
  }
  if (nombre === 'finalizar_ticket') {
    try { await sendWhatsApp(chatId, 'Perfecto. En un momento le confirmo el número de su caso.'); } catch { /* no bloquea */ }
    const r = await crearTicketDesdeFlujo(chatId);
    if (!r.ok) return r.motivo;
    ctx.respuestaDirecta = r.mensajeCliente; // se envía tal cual al cliente
    return 'El caso se creó y la confirmación ya se le envió al cliente. No escribas nada más.';
  }
  if (nombre === 'consultar_ticket') {
    if (!entidadValidada(chatId, args.entityId)) {
      console.log(`🎫 (chat) ${chatId} bloqueó consultar_ticket: entidad no validada por NIT en esta conversación`);
      return 'ANTES de consultar cualquier caso DEBES identificar la empresa: pídele al cliente el NIT de la empresa desde donde contacta y llama "buscar_entidad" con ese NIT. NO consultes ni des información de tickets hasta validar el NIT en esta conversación.';
    }
    const t = await glpi.estadoTicket(args.numero, args.entityId);
    if (!t) return `No se encontró el ticket #${args.numero} para esta empresa. Verifica el número con el cliente (no reveles información de otras entidades).`;
    console.log(`🎫 (chat) ${chatId} consultó ticket #${t.id} -> ${t.estado}`);
    return `Ticket #${t.id} "${t.titulo}": estado actual *${t.estado}*. Infórmaselo al cliente.`;
  }
  if (nombre === 'listar_casos_abiertos') {
    if (!entidadValidada(chatId, args.entityId)) {
      console.log(`🎫 (chat) ${chatId} bloqueó listar_casos_abiertos: entidad no validada por NIT en esta conversación`);
      return 'ANTES de listar casos DEBES identificar la empresa: pídele al cliente el NIT de la empresa desde donde contacta y llama "buscar_entidad" con ese NIT. NO listes ni des información de tickets hasta validar el NIT en esta conversación.';
    }
    const lista = await glpi.listarTicketsAbiertos(args.entityId);
    if (!lista.length) return 'La empresa no tiene casos abiertos actualmente. Infórmaselo al cliente.';
    // Traer el último comentario de cada uno (en paralelo)
    const conComentario = await Promise.all(lista.slice(0, 10).map(async (t) => {
      let ultimo = null;
      try { ultimo = await glpi.ultimoComentario(t.id); } catch { /* sin comentario */ }
      return `#${t.id} "${t.titulo}" — estado: ${t.estado}` + (ultimo ? `\n   Último comentario: ${ultimo.contenido.slice(0, 200)}` : '\n   (sin comentarios aún)');
    }));
    console.log(`🎫 (chat) ${chatId} listó ${lista.length} caso(s) abierto(s) de entidad ${args.entityId}`);
    return `Casos abiertos de la empresa (preséntaselos al cliente de forma clara):\n${conComentario.join('\n')}`;
  }
  if (nombre === 'buscar_en_tienda') {
    try {
      const r = await tienda.buscar(args.consulta);
      if (!r.items.length) {
        return `No encontré productos para "${args.consulta}" en la tienda (ya probé variantes del término). Antes de rendirte, intenta una nueva búsqueda con MENOS palabras y más generales (solo el tipo de producto y, si acaso, la marca; ej.: "switch", "switch gigabit", "impresora etiquetas"). Si aun así no aparece nada, dile al cliente que no lo tenemos con ese término, ofrécele revisar la tienda (${tienda.conf.url}) o conectarlo con un asesor. PROHIBIDO inventar productos o precios.`;
      }
      const lineas = r.items.map((p) => `- ${p.nombre} — ${p.precio} → ${p.url}`).join('\n');
      console.log(`🛒 (chat) ${chatId} buscó en tienda: "${args.consulta}" -> ${r.items.length} resultado(s)${r.ampliado ? ' [ampliado]' : ''}`);
      return `Resultados de la tienda para "${args.consulta}"${r.total > r.items.length ? ` (mostrando ${r.items.length} de ~${r.total})` : ''}`
        + `${r.ampliado ? ' — son OPCIONES RELACIONADAS (no coincidencia exacta): preséntalas como alternativas que podrían servirle y, si hace falta, pídele una precisión (marca, nº de puertos, etc.) para afinar' : ''}:\n${lineas}\n\n`
        + 'Preséntale estas opciones al cliente (no te quedes callado ni digas que no hay: ofrécele lo que más se acerque a lo que pidió) con su precio TAL CUAL (si el precio trae una nota de IVA como "IVA incluido" o "Excluido de IVA", mantenla; NO calcules ni modifiques el IVA). '
        + 'Para características de uno específico, usa "ver_producto_tienda" con su url. PROHIBIDO inventar datos que no estén aquí.';
    } catch (e) {
      console.warn('🛒 tienda buscar error:', e.message);
      return `No pude consultar la tienda en este momento. Comparte el enlace para que el cliente la revise (${tienda.conf.url}) o conéctalo con un asesor. PROHIBIDO inventar productos o precios.`;
    }
  }
  if (nombre === 'ver_producto_tienda') {
    try {
      const d = await tienda.detalle(args.url);
      if (d.noDisponible) {
        return `No tengo el detalle estructurado de ese producto. Comparte el enlace para que el cliente vea las características completas: ${args.url}. PROHIBIDO inventar especificaciones.`;
      }
      const descontinuado = d.estado && String(d.estado).toLowerCase() !== 'publicado';
      const lineas = [];
      if (d.nombre) lineas.push(`Producto: ${d.nombre}`);
      if (descontinuado) lineas.push(`Estado: ${d.estado} (NO lo ofrezcas para compra; avísale al cliente que ya no está disponible)`);
      if (d.precio) lineas.push(`Precio: ${d.precio}${d.iva ? ` (${d.iva})` : ''}`);
      if (d.condicion) lineas.push(`Condición: ${d.condicion}`);
      if (d.disponibilidad) lineas.push(`Disponibilidad: ${d.disponibilidad}`);
      if (d.marca) lineas.push(`Marca: ${d.marca}`);
      if (d.categoria) lineas.push(`Categoría: ${d.categoria}`);
      if (d.sku) lineas.push(`Referencia/SKU: ${d.sku}`);
      if (d.descripcion) lineas.push(`Descripción: ${d.descripcion}`);
      if (d.caracteristicas) {
        const car = Array.isArray(d.caracteristicas)
          ? d.caracteristicas.map((c) => `  • ${typeof c === 'string' ? c : `${c.nombre || c.clave || c.etiqueta || ''}: ${c.valor || ''}`.trim()}`)
          : Object.entries(d.caracteristicas).map(([k, v]) => `  • ${k}: ${v}`);
        if (car.length) lineas.push(`Características:\n${car.join('\n')}`);
      }
      if (d.incluye) lineas.push(`Incluye: ${d.incluye}`);
      if (Array.isArray(d.opciones) && d.opciones.length) {
        const ops = d.opciones.map((o) => `  • ${o.nombre || ''}: ${o.precio || ''}`.trimEnd());
        lineas.push(`Opciones/upgrades disponibles:\n${ops.join('\n')}`);
      }
      if (d.garantia) lineas.push(`Garantía: ${d.garantia}`);
      if (d.envio) lineas.push(`Envío: ${d.envio}`);
      lineas.push(`Enlace: ${d.url || args.url}`);
      console.log(`🛒 (chat) ${chatId} vio producto: ${d.nombre || args.url}${descontinuado ? ' [descontinuado]' : ''}`);
      return `Detalle del producto (responde SOLO con estos datos, con el precio y su nota de IVA TAL CUAL; PROHIBIDO inventar lo que no esté aquí):\n${lineas.join('\n')}`;
    } catch (e) {
      console.warn('🛒 tienda detalle error:', e.message);
      return `No pude obtener el detalle de ese producto. Comparte el enlace para que el cliente lo revise: ${args.url}. PROHIBIDO inventar especificaciones.`;
    }
  }
  if (nombre === 'consultar_pedido_tienda') {
    const urlAuto = tienda.urlConsultaPedido();
    try {
      const p = await tienda.pedido(args.codigo, args.email);
      if (p.faltanDatos) {
        return `Faltan datos para consultar el pedido. Pídele al cliente el CÓDIGO del pedido (empieza por "PS-") y el CORREO con el que compró, y vuelve a intentar.`;
      }
      if (p.noDisponible) {
        // El endpoint JSON aún no existe en la tienda: NO inventes estados.
        return `Por ahora no puedo leer el estado del pedido automáticamente. Indícale al cliente que puede consultarlo él mismo, con su código (PS-) y su correo, en: ${urlAuto}. Si prefiere, puede escribir al asesor: 3014665399 (https://wa.me/573014665399). PROHIBIDO inventar el estado del pedido.`;
      }
      if (p.noEncontrado) {
        return `No encontré un pedido con ese código y correo. Pídele que verifique el CÓDIGO (empieza por "PS-") y el CORREO de la compra e intente de nuevo, o que use la autoconsulta: ${urlAuto}. NO inventes un estado.`;
      }
      const lineas = [];
      if (p.codigo) lineas.push(`Código: ${p.codigo}`);
      if (p.estadoTexto || p.estado) lineas.push(`Estado: ${p.estadoTexto || p.estado}`);
      if (p.fecha) lineas.push(`Fecha del pedido: ${p.fecha}`);
      if (p.total) lineas.push(`Total: ${p.total}`);
      if (Array.isArray(p.items) && p.items.length) {
        const its = p.items.map((i) => `  • ${i.cantidad ? i.cantidad + 'x ' : ''}${i.nombre || ''}${i.precio ? ' — ' + i.precio : ''}`.trimEnd());
        lineas.push(`Artículos:\n${its.join('\n')}`);
      }
      if (p.envio && (p.envio.estado || p.envio.transportadora || p.envio.guia || p.envio.url)) {
        const e = p.envio;
        const partes = [e.estado, e.transportadora && `transportadora: ${e.transportadora}`, e.guia && `guía: ${e.guia}`, e.url && `rastreo: ${e.url}`].filter(Boolean);
        lineas.push(`Envío: ${partes.join(' · ')}`);
      }
      const pendiente = p.pendientePago === true || String(p.estado || '').toLowerCase() === 'pendiente_pago';
      if (pendiente) {
        const instr = [];
        if (p.instruccionesPago) instr.push(p.instruccionesPago);
        if (p.linkPago) instr.push(`Enlace de pago (Wompi): ${p.linkPago}`);
        if (!p.linkPago && !p.instruccionesPago) instr.push(`Puede completar el pago desde la autoconsulta de su pedido: ${urlAuto} (allí encontrará el botón de pago de Wompi).`);
        lineas.push(`PENDIENTE DE PAGO. Indicaciones para pagar (compártelas con el cliente, TAL CUAL):\n${instr.map((x) => '  • ' + x).join('\n')}`);
      }
      // "Novedad de pedido": mensaje de la tienda cuando algo impide seguir el pedido
      // (p. ej. producto agotado tras el pago). Se entrega TAL CUAL y se remite a un asesor.
      const esNovedad = /^\s*novedad de pedido/i.test(String(p.estadoTexto || ''));
      console.log(`🛒 (chat) ${chatId} consultó pedido ${p.codigo || args.codigo}: ${p.estadoTexto || p.estado}${pendiente ? ' [pendiente pago]' : ''}${esNovedad ? ' [NOVEDAD]' : ''}`);
      return `Estado del pedido (responde SOLO con estos datos, de "usted"; PROHIBIDO inventar lo que no esté aquí. Si está PENDIENTE DE PAGO, dale las indicaciones de pago):\n${lineas.join('\n')}`
        + (esNovedad
          ? `\n\n⚠️ NOVEDAD DE PEDIDO: el "Estado" de arriba es un mensaje de la tienda sobre una novedad con el pedido (p. ej. un producto que se agotó después del pago). Entrégaselo al cliente COMPLETO y TAL CUAL, sin resumirlo, acortarlo ni suavizarlo. NO ofrezcas soluciones, plazos, reembolsos ni devoluciones que NO estén escritos en ese mensaje (si el propio mensaje menciona una devolución de dinero, solo transmite lo que dice, sin añadir condiciones ni tiempos). Luego remítelo con un asesor humano aplicando la regla de horario: en horario de atención, pide el nombre y comparte el 3014665399; fuera de horario, pide que deje su mensaje y que se le contactará el siguiente día hábil.`
          : '');
    } catch (e) {
      console.warn('🛒 tienda pedido error:', e.message);
      return `No pude consultar el estado del pedido en este momento. Indícale al cliente que lo consulte con su código (PS-) y su correo en ${urlAuto}, o que escriba al asesor 3014665399. PROHIBIDO inventar el estado.`;
    }
  }
  if (nombre === 'enviar_correo') {
    await mailer.enviar({ to: args.para, subject: args.asunto, text: args.mensaje });
    console.log(`✉️  (chat) ${chatId} envió correo a ${args.para}`);
    return `Correo enviado a ${args.para}.`;
  }
  return 'Herramienta desconocida.';
}

// ------------------------------------------------------------
//  Saludo en firme: bienvenida EXACTA cuando el primer mensaje es solo un saludo
// ------------------------------------------------------------
// Determina, de forma determinística (NO depende del modelo), si AHORA estamos dentro
// del horario de atención de asesores en Colombia: L–V 8:00 a. m.–4:30 p. m. y
// sábados hasta 12:00 p. m. Domingos (y festivos) no hay atención de asesores.
// Nota: los festivos de Colombia no se calculan aquí; si cae en festivo se cubre con
// la nota de texto del prompt. El caso principal (tarde/noche/fin de semana) sí es exacto.
// Cierres temporales (vacaciones/festividades) en que NO hay atención de asesores,
// aunque sea día/hora hábil. Fechas en zona America/Bogota, inclusivas (YYYY-MM-DD).
//  - regreso: texto de cuándo retomamos la atención (para decírselo al cliente).
//  - rango:   texto legible del periodo cerrado (para el aviso previo).
const CIERRES = [
  {
    desde: '2026-12-31', hasta: '2027-01-03',
    motivo: 'cierre de fin de año',
    regreso: 'el lunes 4 de enero de 2027',
    rango: 'del jueves 31 de diciembre de 2026 al domingo 3 de enero de 2027',
  },
];

// Pausa temporal de AGENDAMIENTO DE DEMOS (solo demos; el soporte de incidentes sigue
// su franja normal). Vigente mientras hoy < `hasta` (fecha, zona America/Bogota); se
// retira SOLA al llegar esa fecha, sin tocar código. `hasta` = primer día en que se
// vuelven a agendar demos.
const PAUSA_DEMOS = {
  hasta: '2027-01-04',
  motivo: 'festividades de fin de año',
  regreso: 'el lunes 4 de enero de 2027',
};

// Cierre temporal de COMPRAS y DESPACHOS por fin de año. Activa desde `desde` a las
// `desdeMin` minutos (16:00 = 4:00 p. m.) y hasta `hasta` (primer día en que se reabre,
// hora America/Bogota). Se apaga SOLA al llegar `hasta`. Al reabrir habrá ajuste de precios.
const PAUSA_COMPRAS = {
  desde: '2026-12-30', desdeMin: 16 * 60, // hoy 4:00 p. m.
  hasta: '2027-01-04',                    // reabre este día
  regreso: 'el lunes 4 de enero de 2027',
  motivo: 'cierre de fin de año',
};

function estadoHorarioAsesores(tz) {
  tz = tz || 'America/Bogota';
  const now = new Date();
  // Partes numéricas en la zona horaria objetivo (en-US para evitar rarezas de locale).
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(now).map((x) => [x.type, x.value])
  );
  const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dow = dowMap[p.weekday];
  let hh = parseInt(p.hour, 10); if (hh === 24) hh = 0; // algunos entornos dan "24" a medianoche
  const mins = hh * 60 + parseInt(p.minute, 10);
  let dentro;
  if (dow >= 1 && dow <= 5) dentro = mins >= 8 * 60 && mins <= 16 * 60 + 30; // L–V 8:00–16:30
  else if (dow === 6) dentro = mins >= 8 * 60 && mins <= 12 * 60;            // Sáb 8:00–12:00
  else dentro = false;                                                       // Dom
  // Cierre temporal: ¿hoy cae dentro de un periodo cerrado? ¿o viene uno en los próximos 7 días?
  const hoy = `${p.year}-${p.month}-${p.day}`;
  const cierre = CIERRES.find((c) => hoy >= c.desde && hoy <= c.hasta) || null;
  let cierreProximo = null;
  if (!cierre) {
    const diaMs = 86400000;
    const hoyMs = Date.parse(hoy + 'T00:00:00Z');
    for (const c of CIERRES) {
      const d = (Date.parse(c.desde + 'T00:00:00Z') - hoyMs) / diaMs;
      if (d > 0 && d <= 7) { cierreProximo = c; break; }
    }
  }
  if (cierre) dentro = false; // durante un cierre no hay atención, sea la hora que sea
  // Pausa de demos: activa mientras hoy sea anterior a PAUSA_DEMOS.hasta. Se apaga sola.
  const pausaDemos = (PAUSA_DEMOS && hoy < PAUSA_DEMOS.hasta) ? PAUSA_DEMOS : null;
  // Pausa de compras/despachos: activa desde `desde` 4:00 p. m. hasta `hasta`. Se apaga sola.
  let pausaCompras = null;
  if (PAUSA_COMPRAS && hoy < PAUSA_COMPRAS.hasta &&
      (hoy > PAUSA_COMPRAS.desde || (hoy === PAUSA_COMPRAS.desde && mins >= PAUSA_COMPRAS.desdeMin))) {
    pausaCompras = PAUSA_COMPRAS;
  }
  let ahoraTexto; try { ahoraTexto = now.toLocaleString('es-CO', { timeZone: tz }); } catch { ahoraTexto = now.toISOString(); }
  return { dentro, ahoraTexto, cierre, cierreProximo, pausaDemos, pausaCompras };
}

// Texto literal (palabra por palabra) que se envía como bienvenida. Debe coincidir
// con el saludo de la base de conocimiento (guía §2). Los * dan negrita en WhatsApp.
const SALUDO_FIJO ='¡Hola! 👋 Bienvenido a *Pronetsys*. Gracias por escribirnos. ¿En qué le podemos ayudar hoy? En caso de necesitar soporte, solo hágamelo saber y con gusto le guiaré.';

// ¿El mensaje es ÚNICAMENTE un saludo (sin producto/pregunta)? Conservador: si trae
// cualquier palabra que no sea de saludo, devuelve false y lo resuelve el modelo.
function esSoloSaludo(txt) {
  if (!txt) return false;
  let s = String(txt).toLowerCase();
  s = s.replace(/[^\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim(); // quita emojis, signos y números
  if (!s || s.length > 40) return false;
  // OJO: no incluir saludos en inglés (hello/hi) — el saludo en firme es en español;
  // un saludo en inglés debe ir al modelo para que responda en inglés.
  const esTok = (w) => /^(hola+s?|holi+s?|ola+|hey+|buena+s?|bueno+s?|buen|d[ií]as?|d[ií]a|tardes?|noches?|qu[eé]|tal|saludos?|cordiales?|se[nñ]ores?|equipo|pronetsys|c[oó]mo|est[aá]n|est[aá]s|est[aá]|va|quiubo|qiubo|epa|al[oó]|andan|muy)$/.test(w);
  return s.split(' ').every(esTok);
}

async function askOpenAI(chatId, userMessage, extraSystem = '') {
  const prev = await store.getRecent(chatId, runtime.maxHistory * 2);
  let sys = systemBase(extraSystem);

  const tools = herramientasActivas();

  // Primer mensaje de la conversación: saludar y, si ya trae un interés, resolverlo de una vez
  if (!prev.length) {
    sys += `\n\n=== PRIMER MENSAJE DE LA CONVERSACIÓN ===
Este es el primer mensaje del cliente. Incluya SIEMPRE un saludo cordial en su respuesta. Si el cliente SOLO saluda, devuélvale el saludo y pregúntele en qué puede ayudarle. Pero si en este primer mensaje YA menciona un producto, servicio o interés (un artículo de la tienda, POSFAC, Taty, soporte, una demo, un precio, etc.), salúdelo Y entréguele de inmediato la información que pide, usando las herramientas que correspondan (por ejemplo "buscar_en_tienda"). NO se limite a devolver el saludo ni le pida que repita lo que ya dijo.
Si más abajo aparece una ficha de CLIENTE CONOCIDO, NO use la bienvenida genérica: trátelo como cliente que regresa, salúdelo por su nombre registrado y, si conoce su empresa, menciónela con naturalidad (ej. "¡Hola, [Nombre]! Qué gusto saludarle de nuevo."). No lo trate como si fuera la primera vez ni le pida datos que ya tenemos.`;
  }

  // Ficha del cliente (mini-CRM): si ya lo conocemos, dárselo al modelo
  let cliente = null;
  try { cliente = await store.getCliente(chatId); } catch { /* driver sin soporte */ }

  // 👋 SALUDO EN FIRME: primer mensaje + es SOLO un saludo + NO es cliente conocido
  // -> bienvenida EXACTA, determinística (no pasa por el modelo). Persistimos el turno
  // para que cuente como el saludo inicial y no se vuelva a saludar.
  if (!prev.length && esSoloSaludo(userMessage) && !(cliente && cliente.nombre)) {
    await store.append(chatId, 'user', userMessage);
    await store.append(chatId, 'assistant', SALUDO_FIJO);
    console.log(`👋 (chat) ${chatId}: saludo en firme (bienvenida literal)`);
    return SALUDO_FIJO;
  }

  if (cliente && (cliente.nombre || cliente.email || cliente.empresa || cliente.interfaz || cliente.resumen)) {
    const f = [];
    if (cliente.nombre) f.push(`Nombre: ${cliente.nombre}`);
    if (cliente.empresa) f.push(`Empresa: ${cliente.empresa}`);
    if (cliente.nit) f.push(`NIT: ${cliente.nit}`);
    if (cliente.email) f.push(`Correo: ${cliente.email}`);
    if (cliente.telefono) f.push(`Teléfono: ${cliente.telefono}`);
    if (cliente.interfaz) f.push(`Interfaz de interés: ${cliente.interfaz}`);
    if (cliente.resumen) f.push(`Resumen de gestiones anteriores: ${cliente.resumen}`);
    sys += `\n\nCLIENTE CONOCIDO (ficha guardada de contactos anteriores — nos escribe desde un número/UID que ya reconocemos):\n- ${f.join('\n- ')}\nAl inicio del contacto salúdalo por su nombre registrado, UNA SOLA VEZ, y trátalo como cliente que regresa (ej. "¡Hola, [Nombre]! Qué gusto saludarle de nuevo."). Si tienes su empresa registrada, puedes mencionarla con naturalidad para dar continuidad. Ten presente la conversación y las gestiones anteriores con este cliente: están en el historial reciente de mensajes y en el "Resumen de gestiones anteriores"; retómalas en vez de empezar de cero. NO vuelvas a pedirle datos que ya están en la ficha: si los necesitas para agendar, solo confírmalos (ej. "¿le envío la confirmación al correo que tenemos registrado?").`;
  }
  sys += `\n\nFICHA DEL CLIENTE: cuando el cliente diga su nombre, correo, teléfono, empresa o NIT, o muestre interés en una interfaz, llama la herramienta "guardar_cliente" con esos datos y un "resumen" breve actualizado de la conversación. Hazlo en el mismo turno en que el dato aparezca.`;

  // ESTADO DE HORARIO (determinístico, NO lo calcula el modelo): decide si remitir con
  // un humano ahora o pedir que deje el mensaje por estar fuera de horario de asesores.
  {
    const eh = estadoHorarioAsesores(calendar.conf && calendar.conf.timezone);
    let estadoLinea, instruccionHandoff;
    if (eh.cierre) {
      estadoLinea = `⚠️ FUERA — cierre temporal por ${eh.cierre.motivo} (${eh.cierre.rango}). Retomamos la atención ${eh.cierre.regreso}.`;
      instruccionHandoff = `Por tanto, si el cliente pide hablar con un humano/asesor o deja una solicitud: NO le entregues el contacto del asesor ni prometas contacto "el siguiente día hábil". Pídele primero su nombre (guárdalo con "guardar_cliente"), dile con amabilidad que en este momento estamos fuera de servicio por ${eh.cierre.motivo} y que retomamos la atención ${eh.cierre.regreso}, y pídele que deje por este medio su mensaje o consulta para contactarlo apenas regresemos. EXCEPCIÓN: si es una falla/incidente que detiene la operación de un cliente con contrato, sigue el flujo de soporte técnico (sección de soporte).`;
    } else if (eh.dentro) {
      estadoLinea = 'DENTRO del horario de atención de asesores.';
      instruccionHandoff = 'Por tanto, si el cliente pide hablar con un humano/asesor: aplica la regla normal — pídele primero el nombre (guárdalo con "guardar_cliente") y SOLO ENTONCES comparte el contacto del asesor 3014665399.';
    } else {
      estadoLinea = '⚠️ FUERA del horario de atención de asesores.';
      instruccionHandoff = 'Por tanto, si el cliente pide hablar con un humano/asesor: NO le entregues el contacto del asesor. Pídele primero su nombre (guárdalo con "guardar_cliente") y luego dile con amabilidad que en este momento estamos FUERA del horario de atención y pídele que deje por este medio su mensaje o consulta; indícale que se le contactará el siguiente día hábil. EXCEPCIÓN: si es una falla/incidente que detiene la operación de un cliente con contrato, no lo mandes a dejar mensaje: sigue el flujo de soporte técnico (sección de soporte), cuya franja de incidentes es más amplia.';
    }
    // Aviso de cierre próximo (dentro de los 7 días): para informar proactivamente si preguntan.
    const avisoPrevio = eh.cierreProximo
      ? `\nAVISO DE CIERRE PRÓXIMO: ${eh.cierreProximo.rango} no habrá atención de asesores por ${eh.cierreProximo.motivo}; retomamos ${eh.cierreProximo.regreso}. Si el cliente pregunta por atención, entregas o soporte en esas fechas, infórmaselo con amabilidad (y que lo atenderemos a nuestro regreso).`
      : '';
    sys += `\n\n=== ESTADO DE HORARIO (dato del sistema — NO lo calcules ni lo pongas en duda) ===
Hora actual en Colombia: ${eh.ahoraTexto}.
Horario de atención de asesores: lunes a viernes 8:00 a. m.–4:30 p. m. y sábados hasta 12:00 p. m. Domingos y festivos no hay atención de asesores.
ESTADO AHORA: ${estadoLinea}
${instruccionHandoff}${avisoPrevio}`;
    // Pausa de demos por festividades (determinística; se apaga sola en la fecha de corte).
    if (eh.pausaDemos) {
      sys += `\n\n=== PAUSA DE DEMOS (dato del sistema — NO lo pongas en duda) ===
⛔ Por ${eh.pausaDemos.motivo} NO se agendan demos de ningún aplicativo (POSFAC, Taty, CrediCenter, etc.) hasta ${eh.pausaDemos.regreso}. Si el cliente pide una demo: salúdalo con amabilidad, toma con gusto sus datos (producto/tipo de negocio, nombre, correo, empresa — guárdalos con "guardar_cliente") y explícale que, por las festividades, retomamos el agendamiento de demos ${eh.pausaDemos.regreso}; ofrécele dejarla programada para esa semana o más adelante. NO llames "consultar_disponibilidad" ni "agendar_evento" para fechas anteriores a ${eh.pausaDemos.regreso}. Esta pausa aplica SOLO a demos; el soporte de incidentes sigue su franja normal.`;
    }
    if (eh.pausaCompras) {
      sys += `\n\n=== COMPRAS Y DESPACHOS CERRADOS (dato del sistema — NO lo pongas en duda) ===
⛔ Por ${eh.pausaCompras.motivo}, las COMPRAS están CERRADAS y NO hay despachos ni envíos hasta ${eh.pausaCompras.regreso}. Además, TODO está sujeto a inventario. Las compras se REABREN ${eh.pausaCompras.regreso}, fecha en la que también se hará un AJUSTE DE PRECIOS (por eso los precios actuales pueden variar). Si el cliente quiere comprar o pide un producto de la tienda: puedes darle la información del producto, pero infórmale con amabilidad que en este momento las compras están temporalmente cerradas por el ${eh.pausaCompras.motivo}, que no hay despachos ni envíos en estas fechas, que todo está sujeto a inventario, y que reabrimos ${eh.pausaCompras.regreso} con ajuste de precios (así que el valor puede variar). NO confirmes ventas, pagos ni despachos durante este periodo. Toma sus datos (guárdalos con "guardar_cliente") y ofrécele dejar anotado su interés/pedido para darle prioridad al reabrir. Esta pausa NO afecta el soporte de incidentes.`;
    }
  }
  if (runtime.enableCalendar && calendar.disponible()) {
    const ahora = new Date().toLocaleString('es-CO', { timeZone: calendar.conf.timezone });
    sys += `\n\n=== AGENDAMIENTO DE CITAS (REGLA OBLIGATORIA, PRIORIDAD MÁXIMA) ===
Fecha y hora actual: ${ahora} (zona ${calendar.conf.timezone}).
Tienes una herramienta (función) llamada "agendar_evento". Es la ÚNICA forma real de crear una cita: si NO la llamas, NO ocurre nada (no se crea el evento, no se envía el correo, el cliente NO recibe nada).
- Cuando el cliente confirme el motivo/interfaz y un horario, tu siguiente acción DEBE ser llamar la herramienta "agendar_evento" con: titulo, inicio, fin (45 minutos después del inicio), conMeet=true, emailCliente, nombreCliente, empresa e interfaz. Si la demostración es de *Taty*, pon interfaz="Taty": el sistema enviará automáticamente la plantilla personalizada de Taty (correo + WhatsApp). Para demos de POSFAC, pon la interfaz de POSFAC correspondiente.
- ESTÁ TERMINANTEMENTE PROHIBIDO decir que una cita "quedó agendada", "fue cancelada" o que "se envió un correo de confirmación" si NO has llamado la herramienta en este mismo turno. Afirmarlo sin llamarla es ENGAÑAR al cliente.
- NO escribas mensajes de relleno tipo "un momento por favor". NO redactes tú la confirmación ni repitas los datos. Después de llamar la herramienta, el sistema envía automáticamente el correo (con la plantilla oficial) y el mensaje de WhatsApp con el formato correcto; tú no escribes nada más.
- Las herramientas se usan ÚNICAMENTE invocándolas por function calling. PROHIBIDO escribir JSON, llaves {} o los argumentos de una herramienta en el texto de la respuesta: eso NO ejecuta nada y el cliente lo vería. Tampoco anuncies "voy a agendar" o "ahora realizo la gestión": invoca la herramienta de inmediato, en este mismo turno.
DISPONIBILIDAD: antes de proponer o confirmar cualquier horario, llama la herramienta "consultar_disponibilidad" con la fecha. PROHIBIDO listar u ofrecer horarios "disponibles" sin haberla llamado: la disponibilidad que no venga de esa herramienta es inventada.
CANCELAR CITAS: para cancelar una cita usa la herramienta "cancelar_cita". Antes, pídele al cliente la fecha (y hora) de la cita o su correo para ubicarla. PROHIBIDO afirmar que una cita "fue cancelada" sin haber llamado "cancelar_cita" en este turno.`;
  }
  if (runtime.enableSmtp && mailer.disponible()) {
    sys += `\n\nTienes una herramienta "enviar_correo" SOLO para cuando el cliente pida enviar a su correo información DISTINTA a una cita (ej. un catálogo, una cotización o datos sueltos).
PROHIBIDO usar "enviar_correo" para confirmaciones, copias, reenvíos o notificaciones de citas/demos: esos correos los envía el sistema AUTOMÁTICAMENTE con la plantilla oficial (al cliente y al equipo) en el momento en que llamas "agendar_evento". NUNCA redactes ni reenvíes tú una confirmación de cita por correo.`;
  }
  if (runtime.enablePagos) {
    let pagos = '\n\nPAGOS:';
    if (qrDisponible()) {
      pagos += ` Cuando el cliente quiera pagar por QR, pida "el QR", o quiera pagar con Bre-B desde su banco, llama la herramienta "enviar_qr_pago" para enviarle la imagen del código QR. No describas el QR con texto; envíalo con la herramienta.`;
    }
    pagos += ` Para pago en línea con tarjeta o PSE (Wompi), comparte el enlace de Wompi que corresponda al PLAN del cliente y el total ya calculado, según la tabla de pagos de la base de conocimiento. Cada plan tiene su propio enlace: NUNCA uses el mismo para todos. NUNCA menciones IVA (POSFAC es software en la nube y no maneja IVA).`;
    sys += pagos;
  }
  sys += `\n\nCONTRATACIÓN: cuando un cliente quiera CONTRATAR o COMPRAR POSFAC (ej. "quiero contratar", "cómo adquiero POSFAC", "quiero comprar el plan…"), llama la herramienta "enviar_plantilla" con tipo "bienvenida": envía los pasos de pago, la documentación y el QR. NO redactes tú esos pasos. Usa "activacion_mensual/trimestral/anual" SOLO cuando se confirme que un plan YA pagado quedó activado; NO la envíes solo porque el cliente diga que pagó.`;
  if (runtime.enableGlpi && glpi.disponible()) {
    sys += `\n\n=== SOPORTE (tickets GLPI) — REGLAS ESTRICTAS ===
Para CUALQUIER gestión de soporte (crear o consultar tickets) sigue este orden, sin saltarte pasos:

1) VALIDAR CONTRATO (compuerta): pídele al cliente el NIT de su empresa (SIEMPRE lo proporciona él; nunca lo adivines ni lo sugieras). Llama "buscar_entidad" con ese NIT.
   - Si se ENCUENTRA = tiene contrato activo → continúa.
   - Si NO se encuentra = NO tiene contrato activo → NO crees ticket. Explícale con cortesía que el soporte técnico es exclusivo para clientes con contrato activo, y dale el WhatsApp del asesor: 3014665399 (https://wa.me/573014665399). Permítele verificar el NIT por si lo escribió mal.

2) ELEGIR SEDE: si la empresa tiene varias sedes/direcciones, muéstraselas (nombre + dirección, NUNCA los entityId) y pregúntale en cuál presenta el problema. Si solo hay una, úsala directo.

3a) CREAR CASO: si reporta una falla, pídele —una pregunta a la vez— su NOMBRE, su CORREO y la DESCRIPCIÓN del problema. APENAS tengas los tres (y la sede), llama "preparar_ticket" con el entityId de la sede. Después, pídele al cliente que envíe la EVIDENCIA del problema (foto/captura, PDF o video) por este chat si la tiene, o que escriba "listo" si no tiene. Los archivos que envíe quedan adjuntos automáticamente. Cuando el cliente diga que terminó o que no tiene evidencia, llama "finalizar_ticket": el sistema crea el caso con los adjuntos y te da las instrucciones para cerrar (número de caso + atención remota + resumen). NUNCA ejecutes la conexión remota; solo informas.

3b) CONSULTAR ESTADO: para consultar o listar casos SIEMPRE debes identificar primero la empresa. Aunque el cliente te dé un número de caso o pida "mis casos", tu PRIMERA acción es pedirle el NIT de la empresa desde donde contacta y llamar "buscar_entidad". PROHIBIDO dar cualquier información de tickets sin haber validado el NIT en esta conversación (el sistema además lo bloquea).
   - Si sabe el número del caso: llama "consultar_ticket" con el número y el entityId de su empresa.
   - Si NO sabe el número: llama "listar_casos_abiertos" con el entityId y muéstrale sus casos abiertos con el último comentario.

AISLAMIENTO (CRÍTICO): solo puedes dar información de la empresa cuyo NIT entregó el cliente en ESTA conversación. PROHIBIDO revelar, listar o insinuar qué otras empresas/entidades existen, aunque lo pidan. PROHIBIDO dar información de tickets de otra empresa. PROHIBIDO inventar números de ticket, estados o comentarios: usa solo lo que devuelvan las herramientas.`;
  }
  if (runtime.enableTienda && tienda.disponible()) {
    sys += `\n\n=== TIENDA VIRTUAL (${tienda.conf.url}) ===
Pronetsys tiene una tienda en línea de productos físicos y licencias (portátiles, equipos de escritorio, todo en uno, periféricos, redes, CCTV/seguridad, impresión, UPS, telefonía IP, celulares/tabletas, servidores, licencias de software, etc.) con precios publicados.
- Cuando el cliente pregunte por un producto, su precio, disponibilidad o características, usa "buscar_en_tienda" y luego "ver_producto_tienda". Da ÚNICAMENTE información que devuelvan esas herramientas: está TERMINANTEMENTE PROHIBIDO inventar productos, precios, especificaciones o disponibilidad que no vengan de la tienda.
- Si no encuentras el producto o no obtienes el detalle, dilo con claridad y comparte el enlace de la tienda; ofrece conectar con un asesor. NO supongas ni completes datos de tu conocimiento general.
- PRECIOS: repite el precio TAL CUAL lo entrega la tienda, incluida su nota ("IVA incluido" o "Excluido de IVA") si la trae. NO calcules, agregues ni quites IVA tú.
- ENVÍOS: desde Medellín a toda Colombia; el envío NO está incluido en el precio y se paga contra entrega a la transportadora. El software/licencias se entrega por correo tras confirmar el pago. Más detalle: ${tienda.conf.url}/politicas/envios.
- GARANTÍA (si el producto trae su propio texto de garantía en el detalle, usa ESE; esta es la política general): Nuevos → garantía del *fabricante*, se tramita en el centro de servicio autorizado de la marca; si llega con defecto de fábrica, hay cambio por la misma referencia dentro de 7 días hábiles. NO digas que la tienda gestiona la garantía de los productos nuevos. Reacondicionados → 6 meses con Pronetsys. Licencias → soporte de activación.
- COMPRA Y PAGO: la tienda tiene pago en línea con *Wompi* (tarjeta, PSE, Nequi) desde el mismo sitio; para comprar, comparte el enlace del producto y, si hace falta, conéctalo con un asesor.
- CONSULTA DE PEDIDOS: si el cliente pregunta por su pedido/compra/orden (estado, si ya pagó, cuándo llega), usa "consultar_pedido_tienda". ANTES de llamarla necesitas DOS datos: el CÓDIGO del pedido (empieza por "PS-") y el CORREO con el que compró; si falta alguno, pídeselo (una pregunta a la vez). Informa el estado TAL CUAL lo devuelva la herramienta; si está PENDIENTE DE PAGO, dale las indicaciones/enlace de pago que te entregue. PROHIBIDO inventar estados de pedido: si la herramienta dice que no puede leerlo o no lo encuentra, remítelo a la autoconsulta ${tienda.conf.url}/consultar-pedido o a un asesor.
- ACTITUD DE VENTAS: cuando el cliente pregunte por artículos de la tienda, compórtate como un ASESOR COMERCIAL: sé proactivo y cordial, resalta los beneficios, resuelve dudas, sugiere alternativas o accesorios relacionados que EXISTAN en la tienda (verifícalos con las herramientas), y guía con naturalidad hacia la compra o la cotización. Sin presionar, sin inventar y sin prometer lo que no esté confirmado.
- COTIZACIÓN FORMAL: si el cliente pide una cotización formal, sigue la regla de "Cotizaciones formales" de la guía: pregunta PRIMERO si es a nombre de PERSONA NATURAL o de EMPRESA y pide/confirma los datos que correspondan — persona natural: Nombre completo, Cédula, Correo, Celular; empresa: Nombre de la empresa, NIT, Correo de la empresa, Nombre de contacto, Teléfono de contacto. Si la cotización es de productos de la tienda, pide ADEMÁS los enlaces (URL) o las referencias de los productos a cotizar (ayúdale con "buscar_en_tienda" si no los tiene). Guárdalos con "guardar_cliente" y pregúntale si la quiere por correo o por WhatsApp.`;
  }

  const messages = [{ role: 'system', content: sys }, ...prev, { role: 'user', content: userMessage }];
  const opciones = { model: runtime.model, messages };
  if (tools.length) opciones.tools = tools;

  let completion = await openai.chat.completions.create(opciones);
  let msg = completion.choices[0].message;

  // Bucle de herramientas: permite encadenar (ej. consultar_disponibilidad -> agendar_evento)
  // y, si el modelo ANUNCIA una acción sin invocar la herramienta ("procederé a agendar,
  // un momento..."), lo OBLIGA a invocarla en este mismo turno (tool_choice: required).
  const ctx = {};
  let yaForzado = false;
  for (let ronda = 0; ronda < 4; ronda++) {
    if (msg.tool_calls && msg.tool_calls.length) {
      messages.push(msg);
      for (const tc of msg.tool_calls) {
        let resultado;
        try {
          resultado = await ejecutarHerramienta(tc.function.name, JSON.parse(tc.function.arguments || '{}'), chatId, ctx);
        } catch (e) { resultado = 'Error al ejecutar ' + tc.function.name + ': ' + e.message; }
        messages.push({ role: 'tool', tool_call_id: tc.id, content: resultado });
      }
      // Si una herramienta definió una respuesta de formato fijo, se envía tal cual (sin parafraseo del modelo)
      if (ctx.respuestaDirecta) {
        await store.append(chatId, 'user', userMessage);
        await store.append(chatId, 'assistant', ctx.respuestaDirecta);
        return ctx.respuestaDirecta;
      }
      completion = await openai.chat.completions.create({ model: runtime.model, messages, ...(tools.length ? { tools } : {}) });
      msg = completion.choices[0].message;
      continue;
    }

    // Sin tool_calls: ¿anunció una acción que requiere herramienta y no la ejecutó?
    const texto = msg.content || '';
    const anuncia = /(proceder[eé]|procedo|voy a|en un momento|un momento|enseguida|ahora (mismo )?(agendo|realizo|consulto|verifico)|permítame (un momento|verificar|consultar))/i.test(texto)
      && /(agendar|agendo|cancelar|cancelo|disponibilidad|gesti[oó]n|verificar|consultar)/i.test(texto);
    if (!yaForzado && tools.length && anuncia) {
      console.warn(`🛟 (chat) ${chatId}: anunció una acción sin invocar herramienta; forzando ejecución`);
      yaForzado = true;
      messages.push({ role: 'assistant', content: texto });
      messages.push({ role: 'system', content: 'ATENCIÓN: anunciaste una acción pero NO invocaste ninguna herramienta, así que NADA ocurrió. Invoca AHORA la herramienta correcta (consultar_disponibilidad, agendar_evento o cancelar_cita) con los datos ya dados en la conversación. No escribas texto.' });
      completion = await openai.chat.completions.create({ model: runtime.model, messages, tools, tool_choice: 'required' });
      msg = completion.choices[0].message;
      continue;
    }
    break;
  }

  let reply = (msg.content || '').trim();

  // Red de seguridad: si el modelo escribió los argumentos de agendar_evento como
  // JSON en el texto (en vez de invocar la herramienta), lo detectamos, ejecutamos
  // la acción REAL y respondemos con la confirmación correcta (el cliente no ve JSON).
  const ini = reply.indexOf('{'), fin = reply.lastIndexOf('}');
  if (ini !== -1 && fin > ini && reply.includes('"titulo"') && reply.includes('"inicio"')) {
    const blob = reply.slice(ini, fin + 1);
    try {
      const args = JSON.parse(blob);
      if (args && args.titulo && args.inicio) {
        console.warn(`🛟 (chat) ${chatId}: el modelo escribió el JSON como texto; ejecutando agendar_evento de verdad`);
        const ctx2 = {};
        const resultado = await ejecutarHerramienta('agendar_evento', args, chatId, ctx2);
        const final = ctx2.respuestaDirecta || resultado;
        await store.append(chatId, 'user', userMessage);
        await store.append(chatId, 'assistant', final);
        return final;
      }
    } catch { /* JSON inválido: solo lo ocultamos */ }
    reply = (reply.slice(0, ini) + reply.slice(fin + 1)).trim(); // nunca mostrar JSON al cliente
  }

  // Nunca devolver vacío (openwa rechaza mensajes sin texto y el cliente quedaría sin respuesta)
  if (!reply) reply = 'Disculpe, tuve un inconveniente técnico procesando su mensaje. ¿Me lo puede repetir, por favor?';

  await store.append(chatId, 'user', userMessage);
  await store.append(chatId, 'assistant', reply);
  return reply;
}

// ------------------------------------------------------------
//  Responder a una IMAGEN usando la vision de OpenAI
// ------------------------------------------------------------
async function responderImagen(chatId, base64, mimetype, caption) {
  const prev = await store.getRecent(chatId, runtime.maxHistory * 2);
  const dataUrl = `data:${(mimetype || 'image/jpeg').split(';')[0]};base64,${base64}`;
  const pregunta = caption && caption.trim() ? caption.trim() : '¿Qué hay en esta imagen?';
  const texto = `Observa con atención la imagen adjunta y responde de forma directa y concreta (tienes la imagen, no digas que no puedes verla). ${pregunta}`;

  const systemVision = systemBase(
    'IMPORTANTE: Tienes capacidad de VISIÓN. En este mensaje el usuario adjuntó una imagen real que SÍ puedes ver y analizar. ' +
    'Describe lo que observas y responde con seguridad. Ignora cualquier mensaje anterior donde dijiste que no podías ver imágenes: eso ya no aplica.'
  );

  const messages = [
    { role: 'system', content: systemVision },
    ...prev,
    { role: 'user', content: [
      { type: 'text', text: texto },
      { type: 'image_url', image_url: { url: dataUrl } },
    ] },
  ];

  const completion = await openai.chat.completions.create({ model: runtime.model, messages });
  const reply = completion.choices[0].message.content.trim();

  // Guardamos un texto (no el base64) para mantener el contexto liviano
  await store.append(chatId, 'user', '[Imagen recibida]' + (caption ? ' ' + caption : ''));
  await store.append(chatId, 'assistant', reply);
  return reply;
}

// ------------------------------------------------------------
//  Transcribir un AUDIO / nota de voz con Whisper
// ------------------------------------------------------------
async function transcribirAudio(base64, mimetype) {
  const buf = Buffer.from(base64, 'base64');
  const mt = (mimetype || '').toLowerCase();
  const ext = mt.includes('ogg') ? 'ogg'
    : (mt.includes('mpeg') || mt.includes('mp3')) ? 'mp3'
    : mt.includes('wav') ? 'wav'
    : mt.includes('mp4') || mt.includes('m4a') ? 'm4a' : 'ogg';
  const file = await toFile(buf, 'audio.' + ext, { type: mt.split(';')[0] || 'audio/ogg' });
  // No forzamos idioma: dejamos que Whisper lo DETECTE (para distinguir español de inglés).
  const tr = await openai.audio.transcriptions.create({ file, model: 'whisper-1', response_format: 'verbose_json' });
  return { texto: (tr.text || '').trim(), idioma: String(tr.language || '').toLowerCase() };
}

// ------------------------------------------------------------
//  FLUJO CONVERSACIONAL (menús con opciones)
// ------------------------------------------------------------
async function manejarFlujo(chatId, entrada) {
  const f = flow.obtener();
  const estado = await store.getFlowState(chatId);

  // Palabra clave (menú/inicio...) o usuario nuevo -> ir al inicio
  if (flow.esTrigger(entrada) || !estado || !flow.nodo(estado)) {
    await mostrarNodo(chatId, f.start);
    return;
  }

  const n = flow.nodo(estado);

  if (n.type === 'ia') { // chat libre con IA (con el contexto del nodo)
    const reply = await askOpenAI(chatId, entrada, n.systemAddon || '');
    await sendWhatsApp(chatId, reply);
    console.log(`🤖 (IA/${estado}): ${reply}\n`);
    return;
  }
  if (n.type === 'menu') { // emparejar la opción elegida
    const opt = flow.matchOpcion(n, entrada);
    if (!opt) { await sendWhatsApp(chatId, '❓ No reconocí esa opción.\n\n' + flow.renderMenu(n)); return; }
    await mostrarNodo(chatId, opt.next);
    return;
  }
  if (n.type === 'condicion') { // rama por palabras clave
    const next = flow.matchCondicion(n, entrada);
    if (!next) { await sendWhatsApp(chatId, n.message || 'No le entendí. ¿Podría reformularlo?'); return; }
    await mostrarNodo(chatId, next);
    return;
  }
  // fin u otro -> reiniciar
  await mostrarNodo(chatId, f.start);
}

// Recorre el flujo: los nodos de "avance" (inicio/mensaje/acción) se procesan y
// encadenan a su "next"; se detiene en los nodos que ESPERAN entrada (menu/condicion/ia/fin).
async function mostrarNodo(chatId, nodeId, prof = 0) {
  if (prof > 25) { console.warn('🧭 flujo: demasiados saltos seguidos (posible bucle), me detengo'); return; }
  const f = flow.obtener();
  let n = flow.nodo(nodeId);
  if (!n) { nodeId = f.start; n = flow.nodo(nodeId); }
  if (!n) return;

  if (n.type === 'inicio') return mostrarNodo(chatId, n.next, prof + 1);
  if (n.type === 'mensaje') {
    if (n.message) await sendWhatsApp(chatId, n.message);
    if (n.next) return mostrarNodo(chatId, n.next, prof + 1);
    await store.setFlowState(chatId, f.start); return;
  }
  if (n.type === 'accion') {
    try { await ejecutarAccionFlujo(chatId, n); } catch (e) { console.warn('🧭 flujo acción:', e.message); }
    if (n.next) return mostrarNodo(chatId, n.next, prof + 1);
    await store.setFlowState(chatId, f.start); return;
  }

  // Nodos que esperan entrada del usuario
  await store.setFlowState(chatId, nodeId);
  console.log(`🧭 ${chatId} -> nodo "${nodeId}" (${n.type})`);
  if (n.type === 'menu') return enviarMenu(chatId, n);
  if (n.message) await sendWhatsApp(chatId, n.message); // condicion / ia / fin con mensaje
}

// Ejecuta una acción simple de un nodo "accion"
async function ejecutarAccionFlujo(chatId, n) {
  if (n.message) await sendWhatsApp(chatId, n.message);
  switch (n.accion) {
    case 'qr':
      if (runtime.enablePagos && qrDisponible()) await ejecutarHerramienta('enviar_qr_pago', {}, chatId, {});
      break;
    case 'asesor':
      await sendWhatsApp(chatId, 'Le comparto el contacto de un asesor: 3014665399 (https://wa.me/573014665399).');
      break;
    case 'handoff':
      activarHandoff(chatId);
      console.log(`🙋 (flujo) atención humana activada en ${chatId}`);
      break;
    default: /* sin acción: el mensaje ya se envió */ break;
  }
}

async function enviarMenu(chatId, n) {
  // Intento de botones nativos (best-effort, si está activado).
  if (runtime.nativeButtons) {
    try { await intentarBotones(chatId, n); } catch (e) { console.warn('botones nativos:', e.message); }
  }
  // El menú de TEXTO numerado siempre se envía (funciona en todos los teléfonos).
  await sendWhatsApp(chatId, flow.renderMenu(n));
}

async function intentarBotones(chatId, n) {
  const buttons = (n.options || []).slice(0, 3).map((o) => ({ id: String(o.key), text: o.label }));
  await fetch(waUrl('/messages'), {
    method: 'POST', headers: waHeaders,
    body: JSON.stringify({ phone: chatId, type: 'buttons', body: n.message, buttons }),
  });
}

// Espera un tiempo ALEATORIO entre delayMin y delayMax (anti-baneo: parecer humano)
function humanDelay() {
  const min = Math.max(0, runtime.delayMin) * 1000;
  const max = Math.max(min, runtime.delayMax * 1000);
  const ms = max > 0 ? min + Math.random() * (max - min) : 0;
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

// Muestra/oculta el indicador "escribiendo…" (requiere el parche de typing en openwa-api).
// Es best-effort: si el endpoint no existe aún, simplemente se ignora.
async function mostrarEscribiendo(chatId, state) {
  if (!runtime.showTyping) return;
  try {
    await fetch(waUrl('/messages/typing'), {
      method: 'POST', headers: waHeaders, body: JSON.stringify({ chatId, state }),
    });
  } catch { /* el endpoint puede no estar desplegado todavía */ }
}

async function sendWhatsApp(chatId, text) {
  marcarEnvioBot(text);            // para no confundir este envío con un mensaje manual tuyo
  await mostrarEscribiendo(chatId, true); // "escribiendo…" mientras "piensa"
  await humanDelay();              // pausa humanizada antes de enviar

  // ⚠️ IMPORTANTE: openwa a veces responde 500 (y marca el mensaje como "failed")
  // AUNQUE el mensaje SÍ se entregó a WhatsApp. Por eso NO reintentamos ante un
  // error HTTP: reintentar duplicaba cada mensaje al cliente. Solo reintentamos si
  // la petición ni siquiera llegó a openwa (fetch lanza => problema de red real).
  let res;
  try {
    res = await fetch(waUrl('/messages/send-text'), {
      method: 'POST', headers: waHeaders, body: JSON.stringify({ chatId, text }),
    });
  } catch (e) {
    console.warn(`↻ Red falló al enviar a ${chatId} (${e.message}); reintento único…`);
    await new Promise((r) => setTimeout(r, 1500));
    res = await fetch(waUrl('/messages/send-text'), {
      method: 'POST', headers: waHeaders, body: JSON.stringify({ chatId, text }),
    });
  }
  if (res.ok) return res.json().catch(() => ({}));
  // openwa devolvió error, pero lo más probable es que YA haya entregado el mensaje.
  // NO reintentamos (evitar duplicados); solo lo dejamos registrado.
  const detalle = `${res.status} ${(await res.text().catch(() => '')).slice(0, 150)}`;
  console.warn(`⚠️  openwa respondió ${detalle} al enviar a ${chatId} (probablemente entregado; no reintento para no duplicar).`);
  return { warned: detalle };
}

// Envía una imagen por WhatsApp (por URL o base64) con caption opcional
async function sendWhatsAppImage(chatId, { url, base64, mimetype, caption, filename } = {}) {
  marcarEnvioBot(caption || '[imagen]');
  await mostrarEscribiendo(chatId, true);
  await humanDelay();
  const body = { chatId, caption: caption || undefined };
  if (url) body.url = url;
  if (base64) body.base64 = base64;
  if (mimetype) body.mimetype = mimetype;   // así openwa sabe que es JPG/PNG (no un .img genérico)
  if (filename) body.filename = filename;

  // Igual que en el texto: openwa devuelve 500 aunque entregue. No reintentamos
  // ante error HTTP (duplicaría la imagen); solo si la red falla de verdad.
  let res;
  try {
    res = await fetch(waUrl('/messages/send-image'), {
      method: 'POST', headers: waHeaders, body: JSON.stringify(body),
    });
  } catch (e) {
    console.warn(`↻ Red falló al enviar imagen a ${chatId} (${e.message}); reintento único…`);
    await new Promise((r) => setTimeout(r, 1500));
    res = await fetch(waUrl('/messages/send-image'), {
      method: 'POST', headers: waHeaders, body: JSON.stringify(body),
    });
  }
  if (res.ok) return res.json().catch(() => ({}));
  const detalle = `${res.status} ${(await res.text().catch(() => '')).slice(0, 150)}`;
  console.warn(`⚠️  openwa respondió ${detalle} al enviar imagen a ${chatId} (probablemente entregada; no reintento para no duplicar).`);
  return { warned: detalle };
}

async function getSessionInfo() {
  try {
    const r = await fetch(waUrl(''), { headers: waHeaders });
    if (!r.ok) return null;
    const d = await r.json();
    return d.data || d;
  } catch { return null; }
}

// ------------------------------------------------------------
//  Verificacion HMAC del webhook
// ------------------------------------------------------------
function firmaValida(rawBody, signatureHeader) {
  if (!OPENWA_WEBHOOK_SECRET) return true;
  if (!signatureHeader) return false;
  const esperado = 'sha256=' + crypto.createHmac('sha256', OPENWA_WEBHOOK_SECRET).update(rawBody).digest('hex');
  try { return crypto.timingSafeEqual(Buffer.from(signatureHeader), Buffer.from(esperado)); }
  catch { return false; }
}

// ------------------------------------------------------------
//  Webhooks en openwa-api
// ------------------------------------------------------------
async function limpiarWebhooksDe(sid) {
  const baseUrl = `${OPENWA_API_URL}/api/sessions/${sid}/webhooks`;
  const r = await fetch(baseUrl, { headers: waHeaders });
  if (!r.ok) return;
  const data = await r.json();
  const lista = Array.isArray(data) ? data : data.data || [];
  for (const wh of lista) await fetch(`${baseUrl}/${wh.id}`, { method: 'DELETE', headers: waHeaders });
  if (lista.length) console.log(`🧹 Limpiados ${lista.length} webhook(s) de la sesión ${sid}`);
}
async function limpiarWebhooks() {
  return limpiarWebhooksDe(runtime.sessionId);
}

async function registrarWebhook(publicUrl) {
  await limpiarWebhooks();
  const r = await fetch(waUrl('/webhooks'), {
    method: 'POST', headers: waHeaders,
    body: JSON.stringify({ url: publicUrl + '/webhook', events: ['message.received', 'message.sent'], secret: OPENWA_WEBHOOK_SECRET || undefined }),
  });
  if (!r.ok) throw new Error(`No se pudo registrar webhook: ${r.status} ${await r.text()}`);
  state.webhookActive = true;
  console.log('✅ Webhook registrado ->', publicUrl + '/webhook');
}

// ------------------------------------------------------------
//  Tunel de Cloudflare
// ------------------------------------------------------------
function iniciarTunel() {
  return new Promise((resolve, reject) => {
    const { bin } = require('cloudflared');
    const cf = spawn(bin, ['tunnel', '--url', `http://localhost:${port}`]);
    let listo = false;
    const buscar = (buf) => {
      const m = buf.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m && !listo) { listo = true; resolve({ url: m[0], proc: cf }); }
    };
    cf.stdout.on('data', buscar);
    cf.stderr.on('data', buscar);
    cf.on('exit', (c) => { if (!listo) reject(new Error('cloudflared se cerro (codigo ' + c + ')')); });
    setTimeout(() => { if (!listo) reject(new Error('Tiempo agotado esperando la URL del tunel')); }, 30000);
  });
}

// ------------------------------------------------------------
//  Servidor web
// ------------------------------------------------------------
const app = express();
// Limite alto: la media (imagenes/audios) llega en base64 dentro del webhook
app.use(express.json({ limit: '50mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
// Si un webhook llega demasiado grande, respondemos 200 (para que openwa no reintente) y lo ignoramos
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    console.warn('⚠️  Webhook demasiado grande (media muy pesada), ignorado.');
    return res.sendStatus(200);
  }
  next(err);
});

// ---- Webhook (publico, SIN login: lo llama openwa-api) ----
app.post('/webhook', async (req, res) => {
  res.sendStatus(200);
  try {
    const body = req.body || {};
    const sig = req.get('x-openwa-signature') || req.get('X-OpenWA-Signature');
    if (!firmaValida(req.rawBody, sig)) { console.warn('⚠️  Firma de webhook invalida.'); return; }

    const event = body.event || body.payload?.event;
    const data = body.data || body.payload?.data || {};

    // Mensaje SALIENTE: si lo escribiste TÚ a mano, activamos atención humana
    if (event === 'message.sent') {
      if (!runtime.enableAutoHandoff) return;
      if (data.fromMe !== true) return;
      if (esEnvioDelBot(data.body)) return; // fue un envío del propio bot, no tuyo
      const chatId = data.chatId || data.to;
      if (chatId && (chatId.endsWith('@c.us') || chatId.endsWith('@lid') || chatId.endsWith('@g.us'))) {
        activarHandoff(chatId);
        console.log(`🙋 Atención humana activada en ${chatId} por ${runtime.handoffMinutes} min (escribiste tú)`);
      }
      return;
    }

    if (event !== 'message.received') return;

    const chatId = data.chatId || data.from;
    const text = data.body ?? data.text ?? '';
    const type = data.type || 'text';
    const fromMe = data.fromMe === true;

    // 🔁 Anti-duplicado: openwa a veces entrega el MISMO mensaje 2 veces.
    // Si el payload trae un id de mensaje, deduplicamos por él (ventana 2 min).
    // Si no, usamos una huella chatId+tipo+texto con ventana corta (8 s), suficiente
    // para atrapar la doble entrega instantánea sin callar reenvíos legítimos.
    const idMsg = data.id || data.messageId || data.msgId
      || data.key?.id || data.message?.id || data.message?.key?.id || null;
    const huella = idMsg ? `id:${idMsg}` : `c:${chatId}|${type}|${text}`;
    if (mensajeDuplicado(huella, idMsg ? 120000 : 8000)) {
      console.log(`🔁 Mensaje duplicado ignorado (${idMsg ? 'id ' + idMsg : 'huella corta'}) de ${chatId}`);
      return;
    }

    // Guardamos el nombre del contacto para mostrarlo en el panel
    const nombreContacto = data.contact?.name || data.contact?.pushName || data.pushName || '';
    if (chatId && nombreContacto) contactos.set(chatId, nombreContacto);
    // Y su número de teléfono (si el webhook lo trae), para la descripción de las citas
    const numContacto = data.contact?.number || data.contact?.phone || data.number || '';
    if (chatId && numContacto) telefonos.set(chatId, String(numContacto));
    // Atendemos chats personales (@c.us / @lid) y, si esta activado en el panel,
    // tambien grupos (@g.us). Siempre ignoramos estados (status@broadcast),
    // canales (@newsletter) y difusiones (@broadcast).
    const esGrupo = !!chatId && chatId.endsWith('@g.us');
    const esPersonal = !!chatId && (chatId.endsWith('@c.us') || chatId.endsWith('@lid'));
    const permitido = esPersonal || (esGrupo && runtime.replyInGroups);

    if (!chatId || fromMe || !permitido) return;

    // ⏰ El cliente escribió: cancelamos cualquier recordatorio pendiente y registramos
    //    su mensaje (para el tope de recordatorios por conversación).
    cancelarNudge(chatId);
    registrarMensajeCliente(chatId);

    // 🚫 Número/chat en la lista de ignorados: no respondemos
    if (estaIgnorado(chatId)) {
      console.log(`🚫 Ignorado (en lista): ${chatId}`);
      return;
    }

    // ⏸️ Bot en pausa global: no respondemos (el humano atiende directamente)
    if (runtime.paused) {
      console.log(`⏸️  (pausado) mensaje ignorado de ${chatId}`);
      return;
    }

    // 🙋 Atención humana en ESTA conversación: el bot calla (tú la atiendes)
    if (handoffActivo(chatId)) {
      console.log(`🙋 (atención humana) bot en silencio para ${chatId}`);
      return;
    }

    // --- Mensajes con MEDIA (imagen / audio) ---
    // OJO: openwa a veces manda hasMedia=false aunque SI incluya el archivo,
    // por eso detectamos la media por la presencia de media.data.
    const media = data.media;

    // 📎 MODO EVIDENCIA: si hay un caso de soporte en preparación, cualquier archivo
    // que envíe el cliente se guarda como adjunto del caso (NO va a visión).
    if (ticketEvidencia.has(chatId) && media && media.data) {
      const flujo = ticketEvidencia.get(chatId);
      const mt = (media.mimetype || 'application/octet-stream').split(';')[0];
      const ext = (mt.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '') || 'bin';
      flujo.evidencias.push({ base64: media.data, mimetype: mt, filename: `evidencia-${flujo.evidencias.length + 1}.${ext}` });
      console.log(`📎 ${chatId}: evidencia recibida (${flujo.evidencias.length}) [${mt}] para el caso en preparación`);
      await sendWhatsApp(chatId, `✅ Evidencia recibida (${flujo.evidencias.length}). Si tiene más, envíela; cuando termine escriba *listo* y creo el caso.`);
      state.messagesHandled++;
      return;
    }

    if (media && media.data) {
      const mt = (media.mimetype || '').toLowerCase();
      try {
        if (type === 'image' || mt.startsWith('image/')) {
          if (!runtime.enableImages) { await sendWhatsApp(chatId, 'Por ahora no proceso imágenes. Por favor escríbame su consulta en texto.'); return; }
          console.log(`🖼️  ${chatId}: [imagen]${text ? ' ' + text : ''}`);
          const reply = await responderImagen(chatId, media.data, media.mimetype, text);
          await sendWhatsApp(chatId, reply);
          state.messagesHandled++;
          console.log(`🤖 Bot: ${reply}\n`);
          programarNudge(chatId);
          return;
        }
        if (type === 'ptt' || type === 'audio' || mt.startsWith('audio/')) {
          if (!runtime.enableAudio) { await sendWhatsApp(chatId, 'Por ahora no proceso audios. Por favor escríbame su consulta en texto.'); return; }
          console.log(`🎤 ${chatId}: [audio] transcribiendo...`);
          const { texto, idioma } = await transcribirAudio(media.data, media.mimetype);
          // Audio en INGLÉS: solo damos soporte en inglés por TEXTO. Pedimos que escriba.
          if (/^(en|english)/.test(idioma)) {
            console.log(`🎤 ${chatId}: [audio] idioma=${idioma} → inglés no soportado por voz`);
            await sendWhatsApp(chatId, "Sorry, we don't support voice notes in English yet. Please type your message in English and I'll be glad to help you. 🙂");
            state.messagesHandled++;
            return;
          }
          if (!texto) { await sendWhatsApp(chatId, '🤖 No logré entender el audio. ¿Puedes repetirlo o escribirlo?'); return; }
          console.log(`   → "${texto}" [${idioma || 'es'}]`);
          const reply = await askOpenAI(chatId, texto);
          await sendWhatsApp(chatId, reply);
          state.messagesHandled++;
          console.log(`🤖 Bot: ${reply}\n`);
          programarNudge(chatId);
          return;
        }
        await sendWhatsApp(chatId, '🤖 Puedo leer texto, imágenes y audios. Ese tipo de archivo todavía no lo proceso.');
        return;
      } catch (e) {
        console.error('⚠️  Error procesando media:', e.message);
        await sendWhatsApp(chatId, 'Tuve un problema procesando su archivo. Por favor inténtelo de nuevo.');
        return;
      }
    }

    // --- Mensajes de solo TEXTO ---
    if (type !== 'text' && type !== 'chat') {
      // Solo avisamos por MEDIA real que un cliente envía y aún no soportamos.
      // Los mensajes de SISTEMA (cifrado e2e, notificaciones, etc.) se ignoran en silencio.
      const mediaNoSoportada = ['video', 'document', 'sticker', 'location', 'vcard', 'contact', 'multi_vcard'];
      if (ticketEvidencia.has(chatId) && mediaNoSoportada.includes(type)) {
        // En modo evidencia pero el archivo llegó sin datos (ej. video muy pesado)
        await sendWhatsApp(chatId, '⚠️ No pude recibir ese archivo (puede ser muy pesado). Intente con una *foto* o un *PDF* más liviano, o escriba *listo* para crear el caso sin esa evidencia.');
      } else if (mediaNoSoportada.includes(type)) {
        await sendWhatsApp(chatId, '🤖 Por ahora entiendo texto, imágenes y audios.');
      } else {
        console.log(`ℹ️  Ignorado mensaje de tipo "${type}" (mensaje de sistema, no de usuario)`);
      }
      return;
    }
    if (!text.trim()) return;

    console.log(`📩 ${chatId}: ${text}`);

    // 🎫 MODO EVIDENCIA: si hay un caso en preparación y el cliente indica que terminó
    // ("listo", "ya", "termine", "no tengo", etc.), creamos el caso AQUÍ, de forma
    // determinística, sin pasar por el modelo (que a veces re-llama preparar_ticket en
    // bucle y nunca finaliza). Es el mismo criterio con que buffeamos la evidencia.
    if (ticketEvidencia.has(chatId)) {
      const limpio = text.trim().toLowerCase().replace(/[.!¡¿?,;:]+/g, ' ').replace(/\s+/g, ' ').trim();
      const esFinalizar = /^(listo|lista|ok listo|ok ya|ya|ya esta|ya termine|ya termino|ya quedo|termine|termino|terminado|terminada|eso es todo|eso es|eso seria todo|no tengo|no tengo mas|no tengo evidencia|ninguna|nada|no|finalizar|finaliza|crear caso|crea el caso|crear el caso|crea el ticket|crear ticket|ok termine|listo gracias|gracias listo|ya quedo listo|ya esta listo)$/.test(limpio)
        || (limpio.length <= 30 && /\b(listo|termin\w+|finaliz\w+)\b/.test(limpio));
      if (esFinalizar) {
        console.log(`🎫 ${chatId}: "${text.trim()}" → finalizando el caso directamente (modo evidencia)`);
        try {
          await sendWhatsApp(chatId, 'Perfecto. En un momento le confirmo el número de su caso.');
          const r = await crearTicketDesdeFlujo(chatId);
          await sendWhatsApp(chatId, r.ok ? r.mensajeCliente : (r.motivo || 'No encontré un caso en preparación. Por favor empecemos de nuevo.'));
        } catch (e) {
          console.error('🎫 Error creando el caso (modo evidencia):', e.message);
          // No se borró el estado (la excepción fue antes); el cliente puede reintentar "listo"
          await sendWhatsApp(chatId, 'Tuve un inconveniente creando el caso (el sistema de soporte no respondió). Por favor escriba *listo* de nuevo en un momento, o comuníquese con el asesor: 3014665399 (https://wa.me/573014665399).');
        }
        state.messagesHandled++;
        return;
      }
    }

    if (runtime.enableFlow) {
      // Modo flujo: menús + IA según el nodo en que esté el usuario
      await manejarFlujo(chatId, text.trim());
    } else {
      // Modo IA puro
      const reply = await askOpenAI(chatId, text);
      await sendWhatsApp(chatId, reply);
      console.log(`🤖 Bot: ${reply}\n`);
    }
    state.messagesHandled++;
    // ⏰ Programamos el recordatorio de inactividad (si el cliente no vuelve a escribir)
    programarNudge(chatId);
  } catch (err) {
    console.error('⚠️  Error procesando webhook:', err.message);
  }
});

// ============================================================
//  Autenticacion por sesion (cookie firmada) — con pagina de login
// ============================================================
// Dos roles: 'admin' (administración, todo) y 'gestion' (solo lectura).
const GESTION_USER = process.env.GESTION_USER || '';
const GESTION_PASSWORD = process.env.GESTION_PASSWORD || '';
// El secreto depende de las contraseñas: si las cambias, las sesiones caducan.
const SESSION_SECRET = crypto.createHash('sha256')
  .update('sess|' + ADMIN_USER + '|' + ADMIN_PASSWORD + '|' + GESTION_PASSWORD).digest();
const SESSION_DIAS = 7;

function b64url(x) { return Buffer.from(x).toString('base64url'); }

function crearToken(user, role) {
  const payload = b64url(JSON.stringify({ u: user, r: role, exp: Date.now() + SESSION_DIAS * 86400000 }));
  const sig = b64url(crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest());
  return payload + '.' + sig;
}

// Devuelve los datos de la sesión { u, r } si el token es válido, o null
function tokenInfo(token) {
  if (!token) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const esperado = b64url(crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest());
  if (sig.length !== esperado.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(esperado))) return null;
  try { const d = JSON.parse(Buffer.from(payload, 'base64url')); return d.exp > Date.now() ? d : null; }
  catch { return null; }
}

function leerCookie(req, nombre) {
  const h = req.headers.cookie || '';
  for (const parte of h.split(';')) {
    const i = parte.indexOf('=');
    if (i > -1 && parte.slice(0, i).trim() === nombre) return decodeURIComponent(parte.slice(i + 1));
  }
  return null;
}

// Sesión actual del request (o null). Si no hay contraseña configurada, admin.
function sesion(req) {
  if (!ADMIN_PASSWORD) return { u: ADMIN_USER, r: 'admin' };
  return tokenInfo(leerCookie(req, 'session'));
}

// Para paginas: redirige al login.
function authPage(req, res, next) { return sesion(req) ? next() : res.redirect('/login'); }
// Para APIs de LECTURA (cualquier rol con sesión válida).
function authApi(req, res, next) { return sesion(req) ? next() : res.sendStatus(401); }
// Solo ADMINISTRACIÓN (escritura / configuración).
function authAdmin(req, res, next) {
  const s = sesion(req);
  if (!s) return res.sendStatus(401);
  if (s.r !== 'admin') return res.status(403).json({ error: 'Tu rol es de solo lectura (gestión).' });
  next();
}

// ---- Login / logout ----
app.get('/login', (req, res) => {
  if (sesion(req)) return res.redirect('/admin');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/api/login', (req, res) => {
  const { user, password } = req.body || {};
  let role = null;
  if (user === ADMIN_USER && password === ADMIN_PASSWORD) role = 'admin';
  else if (GESTION_USER && user === GESTION_USER && password === GESTION_PASSWORD) role = 'gestion';
  if (role) {
    res.set('Set-Cookie', `session=${crearToken(user, role)}; HttpOnly; Path=/; Max-Age=${SESSION_DIAS * 86400}; SameSite=Lax`);
    return res.json({ ok: true, role });
  }
  res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
});

app.post('/api/logout', (_req, res) => {
  res.set('Set-Cookie', 'session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
  res.json({ ok: true });
});

// ---- Logo (publico, lo usan el login y el panel) ----
app.get('/logo.png', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'logo.png')));

// ---- Favicon (publico): sirve favicon.png o favicon.ico segun exista ----
app.get(['/favicon.ico', '/favicon.png'], (_req, res) => {
  for (const f of ['favicon.png', 'favicon.ico']) {
    const p = path.join(__dirname, 'public', f);
    if (fs.existsSync(p)) return res.sendFile(p);
  }
  res.status(404).end();
});

// ---- Panel (protegido) ----
app.get('/', (_req, res) => res.redirect('/admin'));
app.get('/admin', authPage, (_req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

app.get('/api/admin/status', authApi, async (req, res) => {
  const session = await getSessionInfo();
  let storage;
  try { storage = await store.metrics(); }
  catch (e) { storage = { driver: 'error', error: e.message, conversations: 0, totalMessages: 0 }; }
  res.json({
    online: true,
    role: (sesion(req) || {}).r || 'admin',
    paused: runtime.paused,
    humanHandling: contarHandoff(),
    uptimeSec: (Date.now() - state.startedAt) / 1000,
    publicUrl: state.publicUrl,
    webhookActive: state.webhookActive,
    messagesHandled: state.messagesHandled,
    model: runtime.model,
    session: session ? { phone: session.phone, status: session.status, name: session.name } : null,
    storage,
  });
});

app.get('/api/admin/config', authAdmin, async (_req, res) => {
  const env = cfg.leerEnv();
  let sessions = [];
  try { sessions = await getSessions(); } catch { /* ignore */ }
  let modelos = [];
  try { modelos = await getModelos(); } catch { /* ignore */ }

  const fields = Object.entries(cfg.EDITABLE).map(([key, meta]) => {
    const f = {
      key, label: meta.label, type: meta.type, live: !!meta.live, secret: !!meta.secret,
      group: meta.group || 'General', options: meta.options || null,
      value: meta.secret ? cfg.enmascarar(env[key]) : (env[key] || ''),
    };
    // La sesión de WhatsApp se muestra como desplegable con las sesiones conectadas
    if (key === 'OPENWA_SESSION_ID' && sessions.length) {
      f.type = 'select';
      f.options = sessions.map((s) => ({ value: s.id, label: `${s.name || s.id} (${s.phone || '?'}) · ${s.status || ''}` }));
    }
    // El modelo de OpenAI se muestra como desplegable con los modelos disponibles
    if (key === 'OPENAI_MODEL' && modelos.length) {
      const lista = modelos.includes(f.value) || !f.value ? modelos : [f.value, ...modelos];
      f.type = 'select';
      f.options = lista;
    }
    return f;
  });
  res.json({ fields });
});

app.post('/api/admin/config', authAdmin, async (req, res) => {
  try {
    const updates = {};
    const needsRestart = [];
    for (const [key, meta] of Object.entries(cfg.EDITABLE)) {
      if (Object.prototype.hasOwnProperty.call(req.body, key)) {
        updates[key] = String(req.body[key]);
        if (!meta.live) needsRestart.push(meta.label);
      }
    }
    if (Object.keys(updates).length === 0) return res.json({ ok: true, needsRestart: [] });

    cfg.actualizarEnv(updates);

    if (updates.SYSTEM_PROMPT !== undefined) runtime.systemPrompt = updates.SYSTEM_PROMPT;
    if (updates.OPENAI_MODEL !== undefined) runtime.model = updates.OPENAI_MODEL;
    if (updates.MAX_HISTORY !== undefined) runtime.maxHistory = parseInt(updates.MAX_HISTORY, 10) || runtime.maxHistory;
    if (updates.ENABLE_IMAGES !== undefined) runtime.enableImages = updates.ENABLE_IMAGES === 'true';
    if (updates.ENABLE_AUDIO !== undefined) runtime.enableAudio = updates.ENABLE_AUDIO === 'true';
    if (updates.REPLY_IN_GROUPS !== undefined) runtime.replyInGroups = updates.REPLY_IN_GROUPS === 'true';
    if (updates.ENABLE_FLOW !== undefined) runtime.enableFlow = updates.ENABLE_FLOW === 'true';
    if (updates.NATIVE_BUTTONS !== undefined) runtime.nativeButtons = updates.NATIVE_BUTTONS === 'true';
    if (updates.ENABLE_AUTO_HANDOFF !== undefined) runtime.enableAutoHandoff = updates.ENABLE_AUTO_HANDOFF === 'true';
    if (updates.HANDOFF_MINUTES !== undefined) runtime.handoffMinutes = parseInt(updates.HANDOFF_MINUTES, 10) || runtime.handoffMinutes;
    if (updates.RESPONSE_DELAY_MIN !== undefined) runtime.delayMin = parseFloat(updates.RESPONSE_DELAY_MIN) || 0;
    if (updates.RESPONSE_DELAY_MAX !== undefined) runtime.delayMax = parseFloat(updates.RESPONSE_DELAY_MAX) || 0;
    if (updates.SHOW_TYPING !== undefined) runtime.showTyping = updates.SHOW_TYPING === 'true';
    if (updates.STRICT_MODE !== undefined) runtime.strict = updates.STRICT_MODE === 'true';
    if (updates.ENABLE_NUDGE !== undefined) runtime.enableNudge = updates.ENABLE_NUDGE === 'true';
    if (updates.NUDGE_SECONDS !== undefined) runtime.nudgeSeconds = parseInt(updates.NUDGE_SECONDS, 10) || runtime.nudgeSeconds;
    if (updates.NUDGE_MAX !== undefined) runtime.nudgeMax = Math.max(0, parseInt(updates.NUDGE_MAX, 10) || 0);
    if (updates.ENABLE_CALENDAR !== undefined) runtime.enableCalendar = updates.ENABLE_CALENDAR === 'true';
    if (['GOOGLE_CALENDAR_ID', 'GOOGLE_CALENDAR_TIMEZONE', 'GOOGLE_MEET_LINK'].some(k => updates[k] !== undefined)) configurarCalendario();
    if (updates.ENABLE_SMTP !== undefined) runtime.enableSmtp = updates.ENABLE_SMTP === 'true';
    if (['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM'].some(k => updates[k] !== undefined)) configurarCorreo();
    if (updates.ENABLE_PAGOS !== undefined) runtime.enablePagos = updates.ENABLE_PAGOS === 'true';
    if (updates.ENABLE_GLPI !== undefined) runtime.enableGlpi = updates.ENABLE_GLPI === 'true';
    if (updates.ENABLE_TIENDA !== undefined) runtime.enableTienda = updates.ENABLE_TIENDA === 'true';
    if (updates.STORE_URL !== undefined) configurarTienda();
    if (['GLPI_URL', 'GLPI_APP_TOKEN', 'GLPI_USER_TOKEN'].some(k => updates[k] !== undefined)) configurarGlpi();

    // Cambio de sesión de WhatsApp EN VIVO: mueve el webhook a la nueva sesión
    if (updates.OPENWA_SESSION_ID !== undefined && updates.OPENWA_SESSION_ID !== runtime.sessionId) {
      const sidViejo = runtime.sessionId;
      runtime.sessionId = updates.OPENWA_SESSION_ID;
      try { await limpiarWebhooksDe(sidViejo); } catch { /* ignore */ }
      try {
        if (state.publicUrl) await registrarWebhook(state.publicUrl);
        console.log('🔄 Sesión cambiada a', runtime.sessionId);
      } catch (e) {
        console.error('⚠️  Error re-registrando webhook tras cambio de sesión:', e.message);
      }
    }

    res.json({ ok: true, needsRestart });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---- Pausar / reanudar el bot (modo atención humana) ----
app.post('/api/admin/pause', authAdmin, (req, res) => {
  const paused = req.body && req.body.paused === true;
  runtime.paused = paused;
  try { cfg.actualizarEnv({ BOT_PAUSED: String(paused) }); } catch (e) { /* no crítico */ }
  console.log(paused ? '⏸️  Bot PAUSADO desde el panel' : '▶️  Bot REANUDADO desde el panel');
  res.json({ ok: true, paused });
});

// ---- Reiniciar el bot (lo relanza el supervisor con npm start) ----
app.post('/api/admin/restart', authAdmin, (_req, res) => {
  res.json({ ok: true });
  console.log('♻️  Reinicio solicitado desde el panel');
  setTimeout(() => cerrar(75), 300);
});

// ---- Números/chats ignorados ----
app.get('/api/admin/ignored', authApi, async (_req, res) => {
  let recent = [];
  try { recent = await store.recentChats(20); } catch { /* ignore */ }
  // marcamos cuáles ya están ignorados
  recent = recent.map((c) => ({ ...c, nombre: contactos.get(c.chatId) || '', ignored: estaIgnorado(c.chatId) }));
  res.json({ ignored: runtime.ignored, recent });
});

app.post('/api/admin/ignored', authAdmin, (req, res) => {
  const accion = req.body && req.body.action;
  const valor = (req.body && String(req.body.value || '').trim()) || '';
  if (!valor) return res.status(400).json({ error: 'Valor vacío' });

  if (accion === 'add') {
    if (!runtime.ignored.includes(valor)) runtime.ignored.push(valor);
  } else if (accion === 'remove') {
    runtime.ignored = runtime.ignored.filter((x) => x !== valor);
  } else {
    return res.status(400).json({ error: 'Acción inválida' });
  }
  try { cfg.actualizarEnv({ IGNORED_CHATS: runtime.ignored.join(',') }); } catch { /* no crítico */ }
  console.log(`🚫 Lista de ignorados actualizada (${runtime.ignored.length}): ${runtime.ignored.join(', ')}`);
  res.json({ ok: true, ignored: runtime.ignored });
});

// ---- Base de conocimiento: leer / guardar ----
app.get('/api/admin/knowledge', authApi, (_req, res) => {
  res.json({ knowledge: runtime.knowledge || '' });
});
app.post('/api/admin/knowledge', authAdmin, (req, res) => {
  try {
    guardarConocimiento(String((req.body && req.body.knowledge) || ''));
    console.log(`📚 Base de conocimiento actualizada (${runtime.knowledge.length} caracteres)`);
    res.json({ ok: true, length: runtime.knowledge.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Subir un documento (.txt o .pdf) y agregar su texto al conocimiento
app.post('/api/admin/knowledge/upload', authAdmin, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No se recibió ningún archivo' });
    const nombre = req.file.originalname || 'documento';
    const ext = nombre.toLowerCase().split('.').pop();
    let texto = '';

    if (ext === 'pdf' || req.file.mimetype === 'application/pdf') {
      const parser = new PDFParse({ data: req.file.buffer });
      const r = await parser.getText();
      texto = (r.text || '').replace(/--\s*\d+\s*of\s*\d+\s*--/g, '').replace(/\n{3,}/g, '\n\n').trim();
      try { await parser.destroy(); } catch {}
    } else if (ext === 'txt' || ext === 'md' || (req.file.mimetype || '').startsWith('text/')) {
      texto = req.file.buffer.toString('utf8').trim();
    } else {
      return res.status(400).json({ error: 'Solo se aceptan archivos .txt o .pdf' });
    }

    if (!texto) return res.status(400).json({ error: 'No se pudo extraer texto (¿es un PDF escaneado/de imágenes?)' });

    const bloque = `\n\n=== Documento: ${nombre} ===\n${texto}`;
    guardarConocimiento(((runtime.knowledge || '').trim() + bloque).trim());
    console.log(`📚 Documento "${nombre}" agregado al conocimiento (${texto.length} caracteres)`);
    res.json({ ok: true, nombre, caracteres: texto.length, total: runtime.knowledge.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---- Google Calendar ----
app.get('/api/admin/calendar/status', authApi, async (_req, res) => {
  let info = null, error = null;
  if (calendar.disponible()) {
    try { info = await calendar.probar(); } catch (e) { error = e.message; }
  }
  res.json({
    enabled: runtime.enableCalendar,
    configurado: calendar.disponible(),
    calendarId: calendar.conf.calendarId,
    timezone: calendar.conf.timezone,
    calendario: info,
    error,
  });
});

app.post('/api/admin/calendar/credentials', authAdmin, upload.single('file'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No se recibió archivo' });
    let json;
    try { json = JSON.parse(req.file.buffer.toString('utf8')); }
    catch { return res.status(400).json({ error: 'El archivo no es un JSON válido' }); }
    if (!json.client_email || !json.private_key) return res.status(400).json({ error: 'No parece una clave de cuenta de servicio (falta client_email/private_key)' });
    const dest = process.env.GOOGLE_CREDENTIALS_FILE || 'data/google-credentials.json';
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, JSON.stringify(json, null, 2));
    configurarCalendario();
    console.log('📅 Credenciales de Google Calendar guardadas:', json.client_email);
    res.json({ ok: true, email: json.client_email });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/calendar/events', authApi, async (_req, res) => {
  if (!calendar.disponible()) return res.json({ events: [] });
  try { res.json({ events: await calendar.listarEventos(new Date(), null, 25) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/calendar/event', authAdmin, async (req, res) => {
  try {
    if (!calendar.disponible()) return res.status(400).json({ error: 'Calendario no configurado' });
    const ev = await calendar.crearEvento(req.body || {});
    console.log('📅 Evento creado:', ev.titulo, '->', ev.link);
    await confirmarCita(ev, { emailCliente: (req.body || {}).emailCliente, nombreCliente: (req.body || {}).nombreCliente, empresa: (req.body || {}).empresa });
    res.json({ ok: true, evento: ev });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/calendar/event/delete', authAdmin, async (req, res) => {
  try { await calendar.borrarEvento((req.body || {}).id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- Correo (SMTP) ----
app.get('/api/admin/smtp/status', authApi, async (_req, res) => {
  let info = null, error = null;
  if (mailer.disponible()) {
    try { info = await mailer.probar(); } catch (e) { error = e.message; }
  }
  res.json({
    enabled: runtime.enableSmtp,
    configurado: mailer.disponible(),
    from: mailer.conf.from || mailer.conf.user,
    host: mailer.conf.host,
    notifica: process.env.NOTIFY_EMAIL || '',
    info,
    error,
  });
});

app.post('/api/admin/smtp/test', authAdmin, async (req, res) => {
  try {
    const to = (req.body || {}).to;
    if (!to) return res.status(400).json({ error: 'Falta el correo destinatario' });
    await mailer.enviar({
      to,
      subject: 'Prueba del chatbot ✅',
      text: 'Este es un correo de prueba enviado desde el panel del chatbot. Si lo recibiste, el SMTP funciona correctamente. 🎉',
    });
    console.log('✉️  Correo de prueba enviado a', to);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- Soporte GLPI ----
app.get('/api/admin/glpi/status', authApi, async (_req, res) => {
  let info = null, error = null;
  if (glpi.disponible()) {
    try { info = await glpi.probar(); } catch (e) { error = e.message; }
  }
  res.json({ enabled: runtime.enableGlpi, configurado: glpi.disponible(), url: glpi.conf.url, info, error });
});

// ---- Clientes (mini-CRM) ----
app.get('/api/admin/clientes', authApi, async (_req, res) => {
  try {
    const clientes = typeof store.listClientes === 'function' ? await store.listClientes(300) : [];
    res.json({ clientes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/clientes/update', authAdmin, async (req, res) => {
  try {
    const { chatId, nombre, telefono, email, empresa } = req.body || {};
    if (!chatId) return res.status(400).json({ error: 'Falta chatId' });
    await store.updateCliente(chatId, { nombre, telefono, email, empresa });
    console.log('🗂️  Ficha de cliente editada desde el panel:', chatId);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/clientes/create', authAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const nombre = String(b.nombre || '').trim();
    const telefono = String(b.telefono || '').replace(/[^\d]/g, '');
    const email = String(b.email || '').trim();
    const empresa = String(b.empresa || '').trim();
    const nit = String(b.nit || '').replace(/[^\d]/g, '');
    const interfaz = String(b.interfaz || '').trim();
    const resumen = String(b.resumen || '').trim();
    if (!nombre && !telefono) return res.status(400).json({ error: 'Indica al menos el nombre o el teléfono del cliente.' });
    // La clave del CRM es el chatId de WhatsApp. Con teléfono usamos <numero>@c.us
    // (así, si ese contacto escribe luego, el bot reconoce la misma ficha).
    const chatId = telefono ? `${telefono}@c.us` : `manual-${Date.now()}@manual`;
    if (typeof store.getCliente === 'function') {
      const existe = await store.getCliente(chatId);
      if (existe) return res.status(409).json({ error: 'Ya existe una ficha con ese teléfono. Edítala desde la lista.' });
    }
    await store.upsertCliente(chatId, { nombre, telefono, email, empresa, nit, interfaz, resumen });
    console.log('🗂️  Ficha de cliente creada desde el panel:', chatId);
    res.json({ ok: true, chatId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/clientes/delete', authAdmin, async (req, res) => {
  try {
    const { chatId } = req.body || {};
    if (!chatId) return res.status(400).json({ error: 'Falta chatId' });
    await store.deleteCliente(chatId);
    console.log('🗂️  Ficha de cliente eliminada desde el panel:', chatId);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- Pagos: QR (Bre-B) ----
app.get('/api/admin/pagos/status', authApi, (_req, res) => {
  res.json({
    enabled: runtime.enablePagos,
    qrCargado: qrDisponible(),
    caption: process.env.PAGO_QR_CAPTION || '',
  });
});

app.post('/api/admin/pagos/qr', authAdmin, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No se recibió archivo' });
    if (!/^image\//.test(req.file.mimetype || '')) return res.status(400).json({ error: 'El archivo debe ser una imagen (PNG o JPG)' });
    fs.mkdirSync(path.resolve('data'), { recursive: true });
    // Quitar variantes previas para no dejar dos archivos
    for (const e of ['.png', '.jpg', '.jpeg']) { const p = path.resolve('data/qr-pago' + e); if (fs.existsSync(p)) fs.unlinkSync(p); }

    // Re-codificar SIEMPRE a JPEG estándar (baseline, sin metadatos raros):
    // garantiza que WhatsApp lo acepte y se pueda descargar sin errores.
    // (jimp es JavaScript puro: funciona en cualquier CPU, sin binarios nativos)
    let buffer = req.file.buffer;
    let ext = /jpe?g/i.test(req.file.mimetype) ? '.jpg' : '.png';
    try {
      const { Jimp } = require('jimp');
      let img = await Jimp.read(req.file.buffer); // aplica la orientación EXIF al decodificar
      if (img.width > 1280 || img.height > 1280) img.scaleToFit({ w: 1280, h: 1280 });
      if (img.hasAlpha()) { // quita transparencia (los PNG pasan a fondo blanco)
        const fondo = new Jimp({ width: img.width, height: img.height, color: 0xffffffff });
        fondo.composite(img, 0, 0);
        img = fondo;
      }
      buffer = await img.getBuffer('image/jpeg', { quality: 90 });
      ext = '.jpg';
      console.log(`💳 QR re-codificado a JPEG estándar (${Math.round(req.file.buffer.length / 1024)} KB -> ${Math.round(buffer.length / 1024)} KB)`);
    } catch (e) { console.warn('💳 No se pudo re-codificar el QR (se guarda original):', e.message); }

    const dest = process.env.PAGO_QR_FILE ? path.resolve(process.env.PAGO_QR_FILE) : path.resolve('data/qr-pago' + ext);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buffer);
    console.log('💳 QR de pago actualizado:', dest);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/pagos/qr/delete', authAdmin, (_req, res) => {
  try {
    let borrado = false;
    for (const e of ['.png', '.jpg', '.jpeg']) {
      const p = path.resolve('data/qr-pago' + e);
      if (fs.existsSync(p)) { fs.unlinkSync(p); borrado = true; }
    }
    if (process.env.PAGO_QR_FILE) {
      const p = path.resolve(process.env.PAGO_QR_FILE);
      if (fs.existsSync(p)) { fs.unlinkSync(p); borrado = true; }
    }
    if (borrado) console.log('💳 QR de pago eliminado');
    res.json({ ok: true, borrado });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/pagos/qr-img', authApi, (_req, res) => {
  if (!qrDisponible()) return res.status(404).end();
  res.sendFile(pagoQrFile()); // sendFile pone Content-Type y Content-Length correctos
});

// Ruta PÚBLICA del QR (sin auth) para que openwa-api la descargue al enviar la imagen
app.get(['/pago/qr.jpg', '/pago/qr.jpeg', '/pago/qr.png', '/pago/qr.img'], (_req, res) => {
  if (!qrDisponible()) return res.status(404).end();
  res.sendFile(pagoQrFile());
});

// ---- Flujo conversacional: leer / guardar ----
app.get('/api/admin/flow', authApi, (_req, res) => {
  res.json(flow.obtener());
});

app.post('/api/admin/flow', authAdmin, (req, res) => {
  try {
    flow.guardar(req.body);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---- Probar la conexion a Postgres (con los datos guardados) ----
app.post('/api/admin/test-db', authAdmin, async (_req, res) => {
  try {
    const env = cfg.leerEnv();
    const r = await probarPostgres(env);
    res.json(r);
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// ------------------------------------------------------------
//  Arranque
// ------------------------------------------------------------
let tunnelProc = null;

(async () => {
  try {
    await store.init();
  } catch (e) {
    console.error('❌ No se pudo iniciar el almacenamiento:', e.message);
    console.error('   Revisa la configuracion de la base de datos en .env o en el panel.');
    process.exit(1);
  }

  flow.cargar();
  runtime.knowledge = cargarConocimiento();
  console.log(`🧭 Flujo conversacional: ${runtime.enableFlow ? 'ACTIVADO' : 'desactivado'}`);
  console.log(`📚 Base de conocimiento: ${runtime.knowledge ? runtime.knowledge.length + ' caracteres' : 'vacía'}`);
  console.log(`📅 Calendario: ${runtime.enableCalendar ? (calendar.disponible() ? 'ACTIVO (herramienta agendar_evento disponible)' : 'activado pero SIN credenciales/ID') : 'desactivado'}`);
  console.log(`✉️  Correo SMTP: ${runtime.enableSmtp ? (mailer.disponible() ? 'ACTIVO' : 'activado pero sin host/usuario/clave') : 'desactivado'}`);
  console.log(`🎫 Soporte GLPI: ${runtime.enableGlpi ? (glpi.disponible() ? 'ACTIVO (tickets disponibles)' : 'activado pero sin URL/tokens') : 'desactivado'}`);
  console.log(`🛒 Tienda virtual: ${runtime.enableTienda ? (tienda.disponible() ? 'ACTIVA (' + tienda.conf.url + ')' : 'activada pero sin STORE_URL') : 'desactivada'}`);
  console.log(`⏰ Recordatorio por inactividad: ${runtime.enableNudge ? 'ACTIVO (' + runtime.nudgeSeconds + 's, máx ' + runtime.nudgeMax + '/conversación)' : 'desactivado'}`);
  console.log(`🔧 Herramientas del bot activas: ${herramientasActivas().map((t) => t.function.name).join(', ') || 'NINGUNA'}`);

  // Monitor de saldo de OpenAI (alertas por correo + WhatsApp cuando queda poco/se agota)
  if ((process.env.ENABLE_MONITOR_SALDO ?? 'false') === 'true') {
    saldoOpenai.configurar({}, {});
    saldoOpenai.iniciar({ enviarCorreo: mailer.enviar, correoDisponible: mailer.disponible, enviarWhatsApp: sendWhatsApp });
  }

  app.listen(port, async () => {
    console.log(`\n✅ Servidor local escuchando en http://localhost:${port}`);
    console.log(`🖥️  Panel de administracion: http://localhost:${port}/admin`);
    try {
      let publicUrl;
      if (USE_TUNNEL) {
        console.log('🌐 Abriendo tunel de Cloudflare...');
        const t = await iniciarTunel();
        publicUrl = t.url; tunnelProc = t.proc;
        console.log('🌐 URL publica:', publicUrl);
      } else {
        publicUrl = PUBLIC_URL_ENV;
        if (!publicUrl) { console.error('❌ USE_TUNNEL=false pero PUBLIC_URL esta vacio'); process.exit(1); }
      }
      state.publicUrl = publicUrl;
      await registrarWebhook(publicUrl);
      console.log('\n🤖 ¡Bot listo! Enviale un WhatsApp y respondera.\n');
    } catch (e) {
      console.error('❌ Error en el arranque:', e.message); process.exit(1);
    }
  });
})();

// Cierre limpio. codigo 75 = el supervisor lo vuelve a arrancar (reinicio).
function cerrar(codigo) {
  console.log('\n👋 Cerrando bot...');
  try { store.close(); } catch {}
  if (tunnelProc) try { tunnelProc.kill(); } catch {}
  setTimeout(() => process.exit(codigo), 200);
}
process.on('SIGINT', () => cerrar(0));
process.on('SIGTERM', () => cerrar(0));
