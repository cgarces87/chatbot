# Integración `store.pronetsys.com.co` ↔ Chatbot de WhatsApp

**Para:** equipo de desarrollo del portal `store.pronetsys.com.co`
**De:** equipo del chatbot de WhatsApp de Pronetsys
**Objetivo:** que el chatbot pueda, **leyendo JSON directamente de la tienda** (sin scrapear HTML y sin inventar datos), (1) buscar productos, (2) dar las características/precio de un producto y (3) **decirle al cliente el estado de su pedido** y, si está pendiente de pago, las indicaciones para pagar con Wompi.

> **Regla de oro de todo el bot:** el chatbot **solo** entrega información que la tienda le devuelva en estos endpoints. **Nunca** inventa productos, precios, especificaciones, disponibilidad ni estados de pedido, y **nunca** calcula IVA (repite el texto tal cual). Por eso cada campo que ustedes expongan es lo único que el bot podrá decir.

---

## Resumen de endpoints

| Endpoint | Estado | Qué habilita en el bot |
|---|---|---|
| `GET /api/buscar?q=` | ✅ **En producción** | Búsqueda de productos con precio |
| `GET /api/producto/{slug}` | ✅ **En producción** | Ficha/características de un producto |
| `GET /api/pedido?codigo=&email=` | ✅ **En producción** (26-nov-2026) | Estado del pedido + indicaciones de pago (Wompi) |

Reglas comunes a los tres:

- **Método:** `GET`, **solo lectura**.
- **Autenticación:** ninguna adicional (el bot llama **servidor a servidor** con Node `fetch` desde su backend). En `/api/pedido` la llave de acceso es el par `codigo`+`email` (ver abajo).
- **CORS:** no hace falta (no se llama desde un navegador).
- **Content-Type:** `application/json; charset=utf-8`.
- **No encontrado:** `404` (idealmente `{ "error": "no encontrado" }`).
- **Nunca exponer** el nombre del proveedor ni datos internos.

---

## 1. `GET /api/buscar?q=<término>` — ✅ en producción

Ya existe y el bot lo usa. Se documenta solo como referencia del contrato vigente:

```
GET /api/buscar?q=mouse
→ 200
{
  "total": 123,
  "items": [
    { "nombre": "Mouse Logitech M170", "url": "https://store.pronetsys.com.co/producto/mouse-logitech-inalambrico-m170-blanco", "precio": "$44.030", "img": "https://..." }
  ]
}
```

- `precio` es un **string ya formateado** (el bot lo repite tal cual).
- `url` trae el slug que usa el endpoint de detalle.

---

## 2. `GET /api/producto/{slug}` — ✅ en producción

Detalle de UN producto en JSON (el mismo dato de la ficha `/producto/{slug}`). El **slug** es el que ya viene en el campo `url` del buscador.

```
GET /api/producto/mouse-logitech-inalambrico-m170-blanco
→ 200  (objeto de abajo)
GET /api/producto/no-existe-123
→ 404  { "error": "no encontrado" }
```

### Esquema JSON

**Obligatorios:** `nombre`, `url`, `precio`. El resto opcional (si no hay dato, omitir el campo).

```jsonc
{
  "nombre": "Mouse Logitech Inalámbrico M170 Blanco",   // obligatorio
  "url": "https://store.pronetsys.com.co/producto/mouse-logitech-inalambrico-m170-blanco", // obligatorio
  "estado": "publicado",              // "publicado" | "descontinuado" (si no es publicado, el bot NO lo ofrece)
  "condicion": "nuevo",               // "nuevo" | "reacondicionado" | "digital"
  "disponibilidad": "Disponible",     // TEXTO, no cantidad: "Disponible" / "Agotado" / "Bajo pedido" / "Ya no disponible"

  "precio": "$44.030",                // obligatorio. STRING ya formateado = el precio que MUESTRA la ficha
  "iva": "IVA incluido",              // texto literal de la ficha; o "Excluido de IVA (Art. 424 E.T.)"
  "precioSinIva": "$37.000",          // opcional, string
  "ivaPorcentaje": 19,                // opcional, número

  "marca": "Logitech",                // opcional
  "categoria": "Periféricos y accesorios", // opcional
  "sku": "097855...",                 // opcional = referencia / EAN (no la clave interna)
  "descripcion": "Mouse inalámbrico de 2.4 GHz...", // opcional, texto plano sin HTML

  "caracteristicas": [                // opcional. Lista "Etiqueta: valor" …
    "Conexión: Inalámbrico 2.4 GHz",
    "Alcance: 10 m",
    "Compatibilidad: Windows, macOS, Chrome OS"
  ],
  // … o como objeto { "Conexión": "Inalámbrico 2.4 GHz" }. El bot acepta ambas formas.

  "incluye": "Mouse, receptor USB nano, 1 pila AA",   // opcional
  "garantia": "Garantía del fabricante; se tramita en el centro de servicio autorizado de la marca…", // opcional, texto según política (ver abajo)
  "envio": "Desde Medellín a toda Colombia; no incluido en el precio.", // opcional
  "opciones": [ { "nombre": "Monitor de 22\" en lugar de 19\"", "precio": "+$178.500" } ], // opcional (upgrades)
  "imagenes": [ "https://store.pronetsys.com.co/media/p/...-1200.webp" ] // opcional (no se usa en WhatsApp por ahora)
}
```

### Reglas de datos

- **`precio` SIEMPRE string ya formateado** (igual que en `/api/buscar`). El bot lo repite tal cual y **no** calcula IVA.
- **`iva`**: el **texto literal** de la ficha (`"IVA incluido"` o `"Excluido de IVA (Art. 424 E.T.)"`). Clave para que el bot no asuma el régimen tributario.
- **`caracteristicas`** puede ser arreglo de strings `"Etiqueta: valor"` **o** objeto `{clave: valor}`.
- **`estado` = `"descontinuado"`** → `disponibilidad` = `"Ya no disponible"` y el bot no lo ofrece.
- **`garantia`** (texto según política vigente; el bot repite lo que llegue):
  - **Nuevos:** garantía del fabricante vía centro de servicio autorizado de la marca; defecto de fábrica → cambio por la misma referencia dentro de 7 días hábiles. (La tienda **no** gestiona la de los nuevos.)
  - **Reacondicionados:** 6 meses con Pronetsys.
  - **Licencias:** soporte de activación.
- Slug viejo renombrado → redirige y devuelve la `url` nueva. Slug inexistente → `404`.

---

## 3. `GET /api/pedido?codigo={codigo}&email={email}` — ✅ en producción

**Estado (26-nov-2026):** **en producción.** Validado el 404 desde el servidor del bot (server-to-server): `HTTP 404` · `Content-Type: application/json; charset=utf-8` · `Cache-Control: no-store` · `{"error":"no encontrado"}`. Falta validar la ruta feliz (200) con un código+correo real. (Antes solo existía la autoconsulta HTML en `/consultar-pedido` con CSRF + honeypot + cookie, pensada para el navegador; el bot **no** la scrapea.)

### Contrato

```
GET /api/pedido?codigo=PS-261120-A1B2C&email=cliente@correo.com
```

- **Parámetros (ambos obligatorios):**
  - `codigo` — código del pedido como lo ve el cliente (empieza por `PS-`, ej. `PS-261120-A1B2C`).
  - `email` — correo con el que se hizo la compra.
- **Control de acceso = los dos datos juntos.** Solo devuelve el pedido si `codigo` **y** `email` coinciden. Si no coinciden (o no existe) → **`404`**, para **no permitir enumeración** de pedidos ni revelar si un código existe. (El bot, ante 404, le pide al cliente verificar código y correo o lo remite a un asesor; no inventa.)
- **Caché:** `Cache-Control: no-store` (el estado cambia; el bot debe ver el dato fresco).
- **Nunca exponer** datos de otros pedidos ni internos del proveedor.

### Esquema JSON

**Obligatorios:** `codigo`, `estado`, `estadoTexto`. El resto opcional. El bot **repite tal cual** textos y montos; no recalcula precios ni IVA.

```jsonc
{
  "codigo": "PS-261120-A1B2C",            // obligatorio
  "estado": "pendiente_pago",             // obligatorio — valor NORMALIZADO (tabla abajo)
  "estadoTexto": "Pendiente de pago",     // obligatorio — etiqueta legible para el cliente
  "fecha": "20/11/2026",                  // opcional — string ya formateado
  "total": "$1.448.230",                  // opcional — STRING ya formateado

  "pendientePago": true,                  // SIEMPRE presente (true/false)
  "instruccionesPago": "Realice la transferencia a la cuenta … / pague en línea …", // SIEMPRE que pendientePago=true (transferencia con datos de la cuenta, asesor, o pago en línea). El bot la repite TAL CUAL.
  "linkPago": "https://store.pronetsys.com.co/pedido/PS-261120-A1B2C?t=TOKEN", // SOLO pago en línea, con Wompi en producción y sin pago en proceso. Es la PÁGINA DEL PEDIDO con token (allí está el botón de Wompi), NO checkout.wompi.co. Si no aplica, se omite.

  "envio": {                              // opcional — info de despacho si aplica
    "estado": "En camino. Al recibirlo, pague al mensajero $8.000 del domicilio.", // texto libre (YA incluye el costo del domicilio contra entrega si aplica)
    "transportadora": "Envíos Express Urbanos (Medellín y áreas cercanas)", // opcional
    "guia": "1234567890",                 // opcional — nº de guía (NO llega en transportadoras sin rastreo)
    "url": "https://...",                 // opcional — enlace de rastreo (NO llega en transportadoras sin rastreo)
    "costo": "$8.000"                     // opcional/extra — costo del domicilio ya formateado. IGNORABLE: su texto ya está en envio.estado
  },

  "items": [                              // opcional — resumen de lo comprado
    { "nombre": "Dell OptiPlex 3060", "cantidad": 1, "precio": "$1.448.230" } // precio = TOTAL del renglón (cantidad × unitario), igual que la página del pedido
  ],

  "url": "https://store.pronetsys.com.co/consultar-pedido", // opcional — enlace de autoconsulta

  // Campos extra que el bot IGNORA (pueden venir o no):
  "totalEnLinea": "$1.470.000"           // total + costo de la pasarela (solo pago en línea)
  // "items[].aviso": "bajo pedido"       // aviso por renglón
}
```

### Precisiones confirmadas por la tienda (26-nov-2026)

- **Entrada flexible:** `codigo` acepta minúsculas, espacios y sin el prefijo «PS-»; `email` no distingue mayúsculas. (El bot pasa lo que escriba el cliente tal cual.)
- **`pendiente_pago` por transferencia/asesor:** los pedidos recién hechos por transferencia o asesor salen como `estado: "pendiente_pago"` con `estadoTexto: "Recibido, pendiente de pago"`, y **siempre** con `instruccionesPago` (datos de la cuenta, asesor o pago en línea). → El texto genérico del bot de «autoconsulta con botón de Wompi» **no** saldrá.
- **`linkPago`:** solo en pedidos de pago en línea, cuando Wompi está en **producción** y no hay un pago en proceso. Es la **página del pedido con token** (`…/pedido/PS-…?t=…`), no `checkout.wompi.co`: así la vista previa de WhatsApp no gasta intentos de pago y el cliente ve el monto con el costo de la pasarela y la opción de transferencia. **Hoy Wompi está en pruebas → no sale `linkPago`** hasta que el dueño lo pase a producción.
- **`envio.estado`** también llega en pedidos **pagados que aún no salen** (tiempos de despacho) y en **digitales** (enviado al correo). Transportadoras sin rastreo (Envíos Express Urbanos, entrega directa) → sin `guia` ni `url`.
- **Domicilio contra entrega (mensajería urbana):** cuando va con «Envíos Express Urbanos» y el panel anotó el costo, el **texto de `envio.estado` ya lo dice** (p. ej. *"En camino. Al recibirlo, pague al mensajero $8.000 del domicilio."*; en un pedido pagado que aún no sale: *"Irá con Envíos Express Urbanos (…): al recibirlo, se le pagan al mensajero $8.000 del domicilio."*). Hay además un campo extra **`envio.costo`** (`"$8.000"`, string ya formateado) que el bot **ignora** porque el texto ya está en `envio.estado`.
- **Sin datos personales:** nunca sale nombre, documento, teléfono ni dirección.

### Valores de `estado` (normalizados)

Usar uno de estos en `estado` (y la etiqueta amable en `estadoTexto`). Si manejan otros, mapéenlos al más cercano:

| `estado`         | Significado                               | Qué hará el bot |
|------------------|-------------------------------------------|-----------------|
| `pendiente_pago` | Creado pero aún sin pagar                 | Da el estado **y** las indicaciones de pago (`linkPago`/`instruccionesPago`) |
| `pagado`         | Pago confirmado, aún no preparado/enviado | Informa que el pago fue confirmado y está en cola |
| `en_preparacion` | En alistamiento                           | Informa que está en preparación |
| `enviado`        | Despachado / en tránsito                  | Informa el envío y comparte guía/transportadora si vienen |
| `entregado`      | Entregado al cliente                      | Informa que ya fue entregado |
| `cancelado`      | Pedido cancelado                          | Informa la cancelación y ofrece asesor |

### Ejemplos

```
GET /api/pedido?codigo=PS-261120-A1B2C&email=cliente@correo.com
→ 200  { "codigo": "PS-261120-A1B2C", "estado": "enviado", "estadoTexto": "Enviado", "envio": { "transportadora": "Interrapidísimo", "guia": "1234567890" } }

GET /api/pedido?codigo=PS-000000-XXXX&email=otro@correo.com
→ 404  { "error": "no encontrado" }   // código y correo no coinciden, o formato inválido (no se dice cuál falló)
```

### Errores y límite de intentos

- **`404` `{"error":"no encontrado"}`** (`application/json`): código+correo no coinciden o formato inválido. El bot pide verificar y/o remite a la autoconsulta; no inventa.
- **`429` `{"error":"demasiados intentos"}`** con `Retry-After: 900`: tras 30 fallos en 15 min desde una IP, o 8 con un mismo código (anti-fuerza bruta). El bot trata el 429 (como cualquier status ≠200/404) como error y **degrada** a la autoconsulta + asesor, sin inventar. **Correcto, no hay que cambiar nada.**

---

## Qué pasa en el bot mientras no exista `/api/pedido`

- El bot **ya está cableado** (herramienta `consultar_pedido_tienda`, en producción): pide **código `PS-` + correo** antes de consultar.
- Como el endpoint aún no responde, **degrada con elegancia**: remite al cliente a la autoconsulta `https://store.pronetsys.com.co/consultar-pedido` y/o al asesor **3014665399**, **sin inventar estados**.
- **El día que desplieguen `GET /api/pedido`, no hay que tocar el bot**: empieza a dar el estado y las indicaciones de pago automáticamente. (Igual que pasó con `/api/producto`.)

## Validación conjunta (al desplegar)

Avísennos cuando `/api/pedido` esté arriba y lo **validamos de punta a punta** con un `codigo`+`email` real (como se hizo con `/api/producto`): verificamos cada estado, el `linkPago` de Wompi en `pendiente_pago`, y la guía de envío en `enviado`.

---

*Última actualización: 2026-11-26.*
