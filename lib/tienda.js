// ============================================================
//  Integración con la tienda virtual (store.pronetsys.com.co)
//  - Búsqueda:  GET /api/buscar?q=<término>
//      -> { total, todos, items:[{ nombre, url, precio, img }] }   (YA EXISTE)
//  - Detalle:   GET /api/producto/<slug>
//      -> JSON con el detalle del producto (ver docs/api-tienda-spec.md).
//        Lo desarrolla el equipo de la tienda; mientras no exista, devuelve 404
//        y el bot degrada con elegancia (comparte el enlace, no inventa).
//  Regla de oro: el bot SOLO da información que devuelva la tienda; nunca inventa
//  productos, precios, especificaciones ni disponibilidad.
// ============================================================

let conf = { url: '' };

function configurar(opciones) { conf = { ...conf, ...opciones }; }
function disponible() { return !!conf.url; }
function base() { return (conf.url || '').replace(/\/+$/, ''); }

// Extrae el slug de una URL de producto (…/producto/<slug>) o lo deja tal cual
function slugDeUrl(u) {
  if (!u) return '';
  const m = String(u).match(/\/producto\/([^/?#]+)/i);
  return m ? m[1] : String(u).replace(/^\/+|\/+$/g, '');
}

// fetch con timeout (la tienda es externa; no bloquear la conversación)
async function pedir(path, ms = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(base() + path, { headers: { Accept: 'application/json' }, signal: ctrl.signal });
  } finally { clearTimeout(t); }
}

// Quita acentos y pasa a minúsculas (el buscador de la tienda es sensible a acentos).
function _norm(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}
// Palabras vacías que NO deben contar: el buscador hace AND entre términos, así que
// cada palabra de más (incl. "de/para/con") reduce las coincidencias.
const _STOP = new Set([
  'de','del','la','el','los','las','un','una','unos','unas','y','o','u','e','en','con','por','para',
  'al','que','su','sus','mi','me','lo','se','a','sin','sobre','como','mas','más','tipo','marca',
  'necesito','necesita','quiero','quiere','busco','buscar','tienen','tiene','hay','disponible',
  'disponibles','venden','vende','comprar','compra','producto','productos','modelo','referencia','favor',
  // intención / contexto que no describe el producto y que reduce coincidencias (búsqueda AND)
  'estoy','esta','está','interesado','interesada','cotizar','cotizacion','cotización','cotizarme',
  'cotizarlo','precio','precios','valor','algun','alguna','alguno','alguién','alguien','recomienden',
  'recomiende','recomendar','equivalente','equivalentes','calidad','siguientes','siguiente','caracteristicas',
  'características','caracteristica','preferiblemente','preferible','preferencia','nuestro','nuestra','ayudar',
  'ayuda','puedes','puede','podrian','podrían','podria','podría','gustaria','gustaría','quisiera','informacion',
  'información','opciones','opcion','opción','buenos','buenas','dias','días','tardes','noches','hola','gracias',
]);
// Descriptores "débiles": atributos genéricos de conector/medida/color que, por sí solos,
// traen productos de OTRA categoría (p. ej. "hembra" -> un convertidor DVI). NO se usan para
// ampliar la búsqueda y pesan poco al rankear; el tipo de producto es lo que manda.
const _DEBIL = new Set([
  'hembra','hembras','macho','machos','canal','canales','conexion','conexiones','puerto','puertos',
  'salida','salidas','entrada','entradas','pin','pines','via','vias','polo','polos',
  'metro','metros','mt','mts','cm','mm','pulgada','pulgadas','unidad','unidades',
  'color','colores','negro','negra','blanco','blanca','gris','azul','rojo','roja','verde','amarillo',
]);
// Tokens significativos de una consulta (sin acentos, sin signos, sin palabras vacías),
// EN SU ORDEN ORIGINAL (el cliente suele nombrar el tipo de producto primero), sin duplicados.
function _tokens(q) {
  const limpio = _norm(q).replace(/[-_/.,;:+()[\]"'¿?¡!]/g, ' ');
  const toks = limpio.split(/\s+/).filter((w) => w && !_STOP.has(w) && (w.length >= 2 || /\d/.test(w)));
  const vistos = new Set();
  return toks.filter((w) => (vistos.has(w) ? false : (vistos.add(w), true)));
}

// Una sola consulta cruda al endpoint. -> { total, items:[...] }
async function _buscarUno(q) {
  const r = await pedir('/api/buscar?q=' + encodeURIComponent(q));
  if (!r.ok) throw new Error('tienda buscar: HTTP ' + r.status);
  const d = await r.json().catch(() => null);
  const items = (d && Array.isArray(d.items)) ? d.items : [];
  return { total: (d && d.total != null) ? d.total : items.length, items };
}

// Busca productos maximizando coincidencias de lo que pide el cliente.
// Estrategia (el buscador de la tienda hace AND entre palabras y es sensible a
// acentos/guiones): 1) prueba la frase original y una versión normalizada sin
// signos/acentos/palabras vacías; 2) si quedan pocos resultados, AMPLÍA buscando
// por cada token significativo y FUSIONA (dedup por url), priorizando lo más
// específico primero. -> { total, items:[{nombre,url,precio,img}], ampliado }
async function buscar(q, limite = 10) {
  const orig = String(q || '').trim();
  const toks = _tokens(orig);
  const frase = toks.join(' ');                 // frase normalizada (sin stopwords)
  // Consultas "de frase" (las más precisas), sin duplicar.
  const frases = [];
  for (const c of [orig, frase]) {
    const cc = c.trim();
    if (cc && !frases.some((x) => x.toLowerCase() === cc.toLowerCase())) frases.push(cc);
  }

  // Junta candidatos (sin cortar aún) para luego rankear por relevancia. Dedup por url.
  const vistos = new Set();
  const pool = [];
  let totalFrase = 0;
  const addPool = (arr) => {
    for (const it of (arr || [])) {
      const key = _norm(it.url || it.nombre || '');
      if (!key || vistos.has(key)) continue;
      vistos.add(key); pool.push(it);
      if (pool.length >= 60) break;
    }
  };

  const resFrases = await Promise.all(frases.map((c) => _buscarUno(c).catch(() => null)));
  for (const r of resFrases) { if (!r) continue; if (r.total > totalFrase) totalFrase = r.total; addPool(r.items); }

  // Ampliar con tokens individuales si aún hay pocos candidatos. Solo se amplía por los
  // tokens DISCRIMINANTES: códigos de modelo (letras+números, p. ej. "461p") y el tipo de
  // producto / palabras fuertes (NO los descriptores débiles como "hembra" o "canales", que
  // por sí solos traen productos de otra categoría). Se saltan los puramente numéricos.
  const esModelo = (t) => /\d/.test(t) && /[a-z]/.test(t);   // letras+números, p. ej. "461p"
  const modelos = toks.filter(esModelo);
  const fuertes = toks.filter((t) => !/^\d+$/.test(t) && !_DEBIL.has(t) && !esModelo(t));
  // Ancla = tipo de producto (primera palabra fuerte; suele ser el sustantivo de categoría).
  const anchor = fuertes[0] || '';
  const toksBusqueda = [...new Set([...modelos, ...fuertes])].slice(0, 8);
  const yaBuscado = new Set(frases.map((f) => f.toLowerCase()));
  const pend = toksBusqueda.filter((t) => !yaBuscado.has(t.toLowerCase()));
  let ampliado = false;
  if (pool.length < limite && pend.length) {
    const resToks = await Promise.all(pend.map((t) => _buscarUno(t).catch(() => null)));
    for (const r of resToks) {
      if (!r || !r.items.length) continue;
      const antes = pool.length;
      addPool(r.items);
      if (pool.length > antes) ampliado = true;
    }
  }

  // Si hay candidatos que contienen el tipo de producto pedido (ancla) o un código de modelo,
  // descarta los que no lo tienen: evita ofrecer algo de otra categoría que coló por una sola
  // palabra genérica (p. ej. un convertidor "hembra" ante un pedido de "PDU"). Si el ancla no
  // aparece en ningún nombre (marca que la tienda no titula, etc.), no filtra y degrada al ranking.
  const tieneAncla = (it) => {
    const n = _norm(it.nombre || '');
    return (anchor && n.includes(anchor)) || modelos.some((m) => n.includes(m));
  };
  let base = pool;
  if ((anchor || modelos.length) && pool.some(tieneAncla)) base = pool.filter(tieneAncla);

  // Rankear por relevancia: suma de pesos de los tokens del pedido que aparecen en el nombre.
  // Código de modelo pesa más; descriptor débil pesa poco; lo demás pesa normal. Orden estable.
  const peso = (t) => (esModelo(t) ? 2 : (_DEBIL.has(t) ? 0.3 : 1));
  const puntuar = (it) => {
    const n = _norm(it.nombre || '');
    let s = 0;
    for (const t of toks) if (t && n.includes(t)) s += peso(t);
    return s;
  };
  const conPuntaje = base.map((it, i) => ({ it, s: puntuar(it), i }));
  conPuntaje.sort((a, b) => (b.s - a.s) || (a.i - b.i));
  const items = conPuntaje.slice(0, limite).map((x) => x.it);

  return { total: Math.max(totalFrase, items.length), items, ampliado };
}

// Detalle de UN producto por url/slug. Si el endpoint aún no existe -> { noDisponible:true }.
async function detalle(slugOrUrl) {
  const slug = slugDeUrl(slugOrUrl);
  if (!slug) return { noDisponible: true };
  const r = await pedir('/api/producto/' + encodeURIComponent(slug));
  if (r.status === 404) return { noDisponible: true, slug };
  if (!r.ok) throw new Error('tienda detalle: HTTP ' + r.status);
  const d = await r.json().catch(() => null);
  if (!d || typeof d !== 'object') return { noDisponible: true, slug };
  return d;
}

// Página pública de autoconsulta de pedidos (fallback cuando no hay API).
function urlConsultaPedido() { return base() + '/consultar-pedido'; }

// Estado de un pedido por código + correo (ver docs/api-pedido-spec.md).
//  - { noEncontrado:true }  -> código/correo no coinciden (404 esperado)
//  - { noDisponible:true }  -> el endpoint JSON aún no existe en la tienda
//  - objeto del pedido      -> { codigo, estado, estadoTexto, pendientePago, linkPago, ... }
async function pedido(codigo, email) {
  const cod = String(codigo || '').trim();
  const mail = String(email || '').trim();
  if (!cod || !mail) return { faltanDatos: true };
  const r = await pedir('/api/pedido?codigo=' + encodeURIComponent(cod) + '&email=' + encodeURIComponent(mail));
  if (r.status === 404) {
    // Puede ser "no coincide" (API existe) o "endpoint inexistente" (API aún no creada).
    const txt = await r.text().catch(() => '');
    const esApiJson = /application\/json/i.test(r.headers.get('content-type') || '') || /no encontrado|error/i.test(txt);
    return esApiJson ? { noEncontrado: true } : { noDisponible: true };
  }
  if (!r.ok) throw new Error('tienda pedido: HTTP ' + r.status);
  const d = await r.json().catch(() => null);
  if (!d || typeof d !== 'object') return { noDisponible: true };
  return d;
}

module.exports = {
  configurar, disponible, buscar, detalle, pedido, slugDeUrl, urlConsultaPedido,
  get conf() { return conf; },
};
