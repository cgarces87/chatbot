# Especificación — API de consulta de estado de pedido

**Para:** equipo de desarrollo de `store.pronetsys.com.co`
**Objetivo:** que el chatbot de WhatsApp pueda decirle al cliente el **estado de su pedido** y, si está **pendiente de pago**, entregarle las indicaciones/enlace para pagar (Wompi) — sin scrapear el formulario HTML y sin inventar datos.

Hoy existe la autoconsulta por HTML en `/consultar-pedido` (formulario con CSRF + honeypot + cookie, pensado para el navegador del cliente). El bot **no** debe scrapearlo. Falta **un solo endpoint JSON** equivalente.

---

## Endpoint a desarrollar

```
GET /api/pedido?codigo={codigo}&email={email}
```

- **Método:** `GET`. **Parámetros (ambos obligatorios):**
  - `codigo` — el código del pedido, como lo ve el cliente (empieza por `PS-`, ej. `PS-261120-A1B2C`).
  - `email` — el correo con el que se hizo la compra.
- **Control de acceso = los dos datos juntos.** Solo devuelve el pedido si `codigo` **y** `email` coinciden. Si no coinciden (o no existe), responder `404` para **no permitir enumeración** de pedidos ni exponer si un código existe.
- **Respuesta OK:** `200` con `Content-Type: application/json; charset=utf-8`.
- **No encontrado / no coincide:** `404` (idealmente con cuerpo `{ "error": "no encontrado" }`). El bot, ante un 404, le dice al cliente que verifique el código y el correo o lo remite a un asesor; **no inventa**.
- **Autenticación:** ninguna adicional (igual que `/api/buscar`); el par `codigo`+`email` es la llave. Es solo lectura.
- **CORS:** no hace falta. El bot llama **servidor a servidor** (Node `fetch` desde el backend del bot), no desde un navegador.
- **Caché:** `Cache-Control: no-store` (el estado cambia; que el bot siempre vea el dato fresco).
- **Nunca exponer** datos internos del proveedor ni de otros pedidos.

### Esquema JSON de la respuesta

**Obligatorios:** `codigo`, `estado`, `estadoTexto`. El resto es opcional (si no hay dato, omitir el campo o enviarlo vacío). El bot **repite tal cual** los textos y montos que lleguen aquí; no recalcula precios ni IVA.

```jsonc
{
  "codigo": "PS-261120-A1B2C",            // obligatorio
  "estado": "pendiente_pago",             // obligatorio — valor NORMALIZADO (lista abajo)
  "estadoTexto": "Pendiente de pago",     // obligatorio — etiqueta legible para mostrar al cliente
  "fecha": "20/11/2026",                  // opcional — fecha del pedido (string ya formateado)
  "total": "$1.448.230",                  // opcional — STRING ya formateado (= lo que muestra la tienda)

  "pendientePago": true,                  // opcional pero recomendado — true si falta pagar
  "linkPago": "https://checkout.wompi.co/l/XXXXXX",  // SOLO si pendientePago: enlace de pago (Wompi). Si no hay, omitir.
  "instruccionesPago": "Puede pagar en línea con tarjeta, PSE o Nequi desde el botón de Wompi; una vez confirmado el pago, su pedido pasa a preparación.", // opcional

  "envio": {                              // opcional — info de despacho si aplica
    "estado": "En tránsito",              // texto libre
    "transportadora": "Interrapidísimo",  // opcional
    "guia": "1234567890",                 // opcional — número de guía
    "url": "https://..."                  // opcional — enlace de rastreo de la transportadora
  },

  "items": [                              // opcional — resumen de lo comprado
    { "nombre": "Dell OptiPlex 3060", "cantidad": 1, "precio": "$1.448.230" }
  ],

  "url": "https://store.pronetsys.com.co/consultar-pedido"  // opcional — enlace de autoconsulta
}
```

### Valores de `estado` (normalizados)

Use uno de estos en `estado` (y la etiqueta amable en `estadoTexto`). Si manejan otros, mapéenlos al más cercano:

| `estado`            | Significado                                   | Qué hará el bot |
|---------------------|-----------------------------------------------|-----------------|
| `pendiente_pago`    | El pedido se creó pero aún no se paga         | Da el estado **y** las indicaciones de pago (`linkPago`/`instruccionesPago`, o remite a pagar) |
| `pagado`            | Pago confirmado, aún no preparado/enviado     | Informa que el pago fue confirmado y está en cola |
| `en_preparacion`    | En alistamiento                               | Informa que está en preparación |
| `enviado`           | Despachado / en tránsito                      | Informa el envío y comparte guía/transportadora si vienen |
| `entregado`         | Entregado al cliente                          | Informa que ya fue entregado |
| `cancelado`         | Pedido cancelado                              | Informa la cancelación y ofrece asesor |

---

## Resumen

Un endpoint de **solo lectura**, sin CORS ni auth extra, que recibe `codigo`+`email` y devuelve el estado del pedido en JSON (y, si está pendiente de pago, el `linkPago` de Wompi). Es el mismo dato que ya resuelve `/consultar-pedido`, pero servido como JSON para el bot. Mientras no exista, el bot degrada con elegancia: remite al cliente a la autoconsulta `https://store.pronetsys.com.co/consultar-pedido` y a un asesor, sin inventar estados.
