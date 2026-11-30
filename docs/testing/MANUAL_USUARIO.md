# Manual de Usuario — EventHub

**Versión:** 1.0 (entrega de testing — 07/11/2026)
**Aplicación:** EventHub — plataforma de publicación de eventos y venta de entradas
**URL local:** http://localhost:5173

Este manual permite ejecutar las tareas principales del sistema sin conocimientos previos. Cada tarea indica los pasos exactos y el resultado que debe observarse. Si el resultado no coincide, se registra un defecto de documentación indicando la tarea y el paso.

---

## 1. Requisitos previos

1. Tener Docker Desktop iniciado.
2. Abrir una terminal en la raíz del repositorio y ejecutar:

   ```bash
   docker compose up -d --build --wait
   ```

3. Esperar a que los cuatro contenedores queden `healthy`:

   ```bash
   docker ps
   ```

   Deben aparecer `eventhub_db`, `eventhub_broker`, `eventhub_soap_mock`, `eventhub_geocode_mock`, `eventhub_api` y `eventhub_web` con estado `(healthy)`.

4. Abrir el navegador en **http://localhost:5173**.

> Las compras, las órdenes, las entradas y el check-in se guardan en el backend (API + PostgreSQL), no en el navegador. Para empezar con datos limpios, ejecutar `docker compose down -v` y volver a levantar el sistema. El botón **Restablecer demo** de la pantalla de inicio de sesión solo reinicia el estado local del navegador; no borra compras ni entradas.

---

## 2. Credenciales y datos de prueba

### 2.1 Acceso rápido (demostración)

En la pantalla **Iniciar sesión** → pestaña **Demostración**, elegir un perfil y presionar **Entrar como …**:

| Perfil | Uso |
|---|---|
| Asistente | Comprar entradas, ver favoritos, entradas y compras |
| Organizador | Crear y publicar eventos, ver ventas y asistentes |
| Staff | Validar entradas en la puerta |
| Administrador | Ver usuarios, organizadores, eventos y auditoría |

### 2.2 Acceso con credenciales reales (API)

En la pantalla **Iniciar sesión** → pestaña **Con credenciales**, usar:

| Rol | Email | Contraseña |
|---|---|---|
| Asistente | `maria@eventhub.com.ar` | `password` |
| Organizador | `eventos@eventhub.com.ar` | `password` |
| Staff | `staff@eventhub.com.ar` | `password` |
| Administrador | `admin@eventhub.com.ar` | `password` |

El login con credenciales se valida contra la API real y devuelve un JWT. El login por demostración también obtiene un JWT real, pero asocia el perfil a los datos demo precargados.

### 2.3 Datos precargados útiles

- **Evento para comprar y para el check-in:** «E-commerce para Emprendimientos» (online). Las fechas del catálogo se calculan al crear la base, así que todos los eventos quedan en el futuro.
- **Entradas para el check-in:** las que se compran en la tarea A4. Su código (`EVT-…`) se ve en **Mis entradas** (tarea A5) y es el mismo que codifica el QR.
- **Tarjeta aprobada:** `4242 4242 4242 4242`, nombre `MARIA GONZALEZ`, vencimiento `12/30`, CVV `123`.
- **Tarjetas que el sistema de pagos legado (mock SOAP) responde distinto** (mismo nombre, vencimiento y CVV):

| Tarjeta | Respuesta del sistema de pagos | Qué muestra la web | Estado de la orden |
|---|---|---|---|
| `4242 4242 4201 4001` | Fondos insuficientes | «El pago fue rechazado por el proveedor: Fondos insuficientes en la cuenta del titular.» | Cancelada |
| `4242 4242 4200 4002` | Tarjeta vencida | «El pago fue rechazado por el proveedor: La tarjeta provista se encuentra vencida.» | Cancelada |
| `4242 4242 4208 5001` | Falla técnica | «La pasarela de pagos no está disponible temporalmente…» | Pendiente (se puede reintentar) |
| `4242 4242 4204 9999` | No responde en 5 s | «Timeout del proveedor. La orden quedó pendiente.» | Pendiente (se puede reintentar) |

---

## 3. Tareas del asistente

### Tarea A0 — Crear una cuenta

1. En http://localhost:5173, presionar **Iniciar sesión** (arriba a la derecha).
2. Debajo del formulario, en «¿No tenés cuenta?», presionar **Crear cuenta**.
3. Completar **Nombre**, **Apellido**, un **Email** que no esté registrado, una **Contraseña** de al menos 8 caracteres y repetirla en **Repetir contraseña**.
4. Presionar **Crear cuenta**.

**Resultado esperado:** aparece el aviso «Cuenta creada. ¡Te damos la bienvenida, …!», vuelve al catálogo con la sesión iniciada y se ve el nombre en la barra superior. La cuenta nueva tiene rol **Asistente** y puede comprar entradas, guardar favoritos y ver sus compras.

**Errores esperados:** con campos vacíos se muestra «Este campo es obligatorio.»; si las contraseñas no coinciden, «Las contraseñas no coinciden.»; con un email ya registrado (por ejemplo `maria@eventhub.com.ar`), «Ya existe una cuenta con ese email.» y no se inicia sesión.

### Tarea A1 — Iniciar sesión

1. En http://localhost:5173, presionar **Iniciar sesión** (arriba a la derecha).
2. Elegir la pestaña **Con credenciales**.
3. Completar email `maria@eventhub.com.ar` y contraseña `password`.
4. Presionar **Iniciar sesión**.

**Resultado esperado:** vuelve al catálogo, aparece el nombre **María** en la barra superior y se ven los enlaces **Mis favoritos**, **Mis entradas** y **Mis compras**. En la barra se muestra el nombre del usuario autenticado.

**Error esperado:** con una contraseña incorrecta se muestra un mensaje de error y no se inicia sesión.

### Tarea A2 — Explorar, filtrar y buscar eventos

1. Presionar **Explorar** en la barra superior.
2. En el selector **Categoría**, elegir **Webinar**.

**Resultado esperado:** se muestran 2 eventos y el contador dice «2 eventos».

3. En el campo **Buscar**, escribir `E-commerce`.

**Resultado esperado:** queda 1 evento y el contador dice «1 evento».

4. Presionar la tarjeta del evento **E-commerce para Emprendimientos**.

**Resultado esperado:** se abre el detalle con el título, la fecha, la ubicación, la sección **Entradas** y el botón **Elegir entradas**.

### Tarea A3 — Guardar un favorito

1. Estando en el detalle de un evento, presionar el botón de favorito (corazón).
2. Ir a **Mis favoritos** en la barra superior.

**Resultado esperado:** el evento aparece en la lista de favoritos.

3. Recargar la página (F5) y volver a **Mis favoritos**.

**Resultado esperado:** el favorito sigue presente (persistencia en el almacenamiento local y, con sesión real, en la API).

### Tarea A4 — Comprar una entrada (flujo completo)

1. Explorar y abrir el evento **E-commerce para Emprendimientos**.
2. Presionar **Elegir entradas**.
3. En **Checkout**, seleccionar el tipo de entrada (por ejemplo, la primera opción).
4. Presionar **+** (Añadir una entrada) hasta que la cantidad sea **2**.
5. Presionar **Reservar y continuar**.

**Resultado esperado:** se muestra el paso **Medio de pago** y un temporizador de reserva (5 minutos).

6. Con **Tarjeta** seleccionada, completar:
   - Número: `4242 4242 4242 4242`
   - Nombre: `MARIA GONZALEZ`
   - Vencimiento: `12/30`
   - CVV: `123`
7. Presionar **Confirmar compra · $ …**.

**Resultado esperado:** se abre la pantalla **Compra confirmada**, con el número de orden y 2 entradas emitidas.

8. Presionar **Ver mis entradas**.

**Resultado esperado:** se abre **Mis entradas** y aparece la entrada del evento comprado.

### Tarea A5 — Ver el detalle de una entrada y descargarla

1. Ir a **Mis entradas**.
2. Presionar una entrada para expandirla.

**Resultado esperado:** se muestran el código de la entrada (`EVT-…`), el estado y el código QR. El QR es real: codifica ese mismo código, que es el que valida el staff en la puerta (tarea S1). Se puede comprobar con cualquier lector de QR del celular.

3. Presionar el botón de descarga.

**Resultado esperado:** se descarga un archivo PNG con la entrada y su QR (el mismo que se ve en pantalla). Si el navegador bloquea la descarga, aparece una notificación de error sin romper la pantalla.

### Tarea A6 — Provocar un pago rechazado (camino alternativo)

1. Repetir los pasos 1 a 5 de la tarea A4.
2. Completar la tarjeta `4242 4242 4201 4001`, nombre `MARIA GONZALEZ`, vencimiento `12/30` y CVV `123`.
3. Presionar **Confirmar compra**.

**Resultado esperado:** se muestra «El pago fue rechazado por el proveedor: Fondos insuficientes en la cuenta del titular. Volvé a reservar para intentar de nuevo.», no se emite ninguna entrada y la orden queda cancelada. El checkout vuelve a la selección de entradas.

4. Presionar **Reservar y continuar**, completar la tarjeta `4242 4242 4242 4242` y presionar **Confirmar compra**.

**Resultado esperado:** se abre **Compra confirmada**.

---

## 4. Tareas del organizador

### Tarea O1 — Crear y publicar un evento

1. Iniciar sesión con el perfil **Organizador** (o `eventos@eventhub.com.ar` / `password`).
2. En el portal, presionar **+ Nuevo evento** (o **Crear evento**).
3. Completar el asistente de 5 pasos:
   - **Paso 1 — Información:** título, descripción, fecha y hora de inicio y de fin. Presionar **Siguiente →**.
   - **Paso 2 — Ubicación:** nombre del lugar, dirección, ciudad y capacidad. Presionar **Siguiente →**.
   - **Paso 3 — Entradas:** nombre del tipo de entrada, precio, cantidad y descripción. Presionar **Siguiente →**.
   - **Paso 4 — Configuración:** dejar los valores por defecto. Presionar **Siguiente →**.
   - **Paso 5 — Publicación:** revisar la vista previa y presionar **Publicar evento →**.
4. Ir a **Eventos** en el menú lateral.

**Resultado esperado:** el evento aparece en **Mis eventos** con el estado **Publicado** y el título exacto ingresado.

### Tarea O2 — Ver ventas y asistentes

1. En el portal del organizador, presionar **Ventas**.

**Resultado esperado:** se listan las órdenes con fecha, comprador, evento, cantidad y total; el total general coincide con la suma de las órdenes mostradas.

2. Presionar **Asistentes**.

**Resultado esperado:** se listan los asistentes de los eventos del organizador.

### Tarea O3 — Cerrar sesión

1. Presionar **Cerrar sesión** al pie del menú lateral.

**Resultado esperado:** vuelve a la pantalla de inicio de sesión y desaparecen las opciones privadas.

---

## 5. Tareas del staff

### Tarea S1 — Validar una entrada

1. Iniciar sesión con el perfil **Staff** (o `staff@eventhub.com.ar` / `password`).
2. En **Seleccionar evento**, presionar **E-commerce para Emprendimientos**.
3. En el campo **Escanear código QR o introducir ID**, escribir el código de una entrada comprada en la tarea A4 (el `EVT-…` que muestra **Mis entradas**).
4. Presionar **Validar**.

**Resultado esperado:** se muestra **Entrada válida**, el nombre del asistente y el evento. El contador de ingresados aumenta y, en la lista de asistentes, la entrada pasa a **Ingresó**.

**Variante con QR:** en lugar de escribir el código, presionar **Escanear con la cámara** y apuntar al QR de la entrada (en la pantalla del celular o impreso). Si no hay cámara, en el mismo panel presionar **Subir imagen del QR** y elegir el PNG descargado en la tarea A5 o una captura de pantalla. El resultado es el mismo. La cámara solo se habilita en páginas seguras (HTTPS o `localhost`); desde otro dispositivo por la IP de la red local, usar la subida de imagen.

### Tarea S2 — Detectar el doble uso

1. Sin salir de la pantalla anterior, volver a escribir el mismo código.
2. Presionar **Validar**.

**Resultado esperado:** se muestra **Entrada ya utilizada** y no se incrementa el contador de ingresados.

### Tarea S3 — Probar una entrada inválida

1. Escribir `TKT-NO-EXISTE`.
2. Presionar **Validar**.

**Resultado esperado:** se muestra **Entrada inválida**.

> El check-in se valida en el backend: una entrada sirve una sola vez, también desde otro navegador o dispositivo. Para repetir S1 y S2, comprar otra entrada (tarea A4).

---

## 6. Tareas del administrador

### Tarea AD1 — Consultar usuarios y auditoría

1. Iniciar sesión con el perfil **Administrador** (o `admin@eventhub.com.ar` / `password`).
2. Presionar **Usuarios** en el menú lateral.

**Resultado esperado:** se listan los usuarios con su rol y estado.

3. Presionar **Auditoría**.

**Resultado esperado:** se muestra el **Registro de auditoría** con las acciones del sistema.

4. Presionar **Eventos** y luego **Organizadores**.

**Resultado esperado:** se listan todos los eventos y todos los organizadores.

---

## 7. Tareas transversales

### Tarea T1 — Cambiar el idioma

1. En la barra superior, usar el selector de idioma y elegir **English**.
2. Verificar que los textos de navegación cambian (por ejemplo, **Home**, **Explore**).
3. Volver a **Español**.

**Resultado esperado:** la interfaz cambia de idioma sin recargar ni perder la sesión.

### Tarea T2 — Verificar el diseño responsive

1. Abrir las herramientas del navegador (F12) y activar el modo dispositivo.
2. Probar los anchos **360 px**, **768 px** y **1280 px** en: inicio, explorar, detalle de evento y portal del organizador.

**Resultado esperado:** el contenido se reacomoda, no aparece una barra de desplazamiento horizontal y todos los controles siguen siendo accesibles. En 360 px la navegación se ofrece mediante el selector **Navegación principal**.

### Tarea T3 — Recargar en medio de una operación

1. Iniciar una compra y llegar al paso **Medio de pago**.
2. Recargar la página (F5).

**Resultado esperado:** la aplicación vuelve al inicio sin cobrar ni emitir entradas (defecto conocido EVH-108, severidad Menor). La orden queda pendiente y su reserva se libera sola al vencer (5 minutos). No se crea ninguna orden duplicada. Para continuar, volver a elegir entradas.

### Tarea T4 — Volver atrás durante el checkout

1. Iniciar una compra y llegar al paso **Medio de pago**.
2. Presionar el botón **Cancelar y volver** (o el enlace del breadcrumb).

**Resultado esperado:** se libera la reserva temporal, se vuelve al detalle del evento y las entradas vuelven a estar disponibles.

---

## 8. Mensajes y problemas frecuentes

| Situación | Mensaje / comportamiento esperado | Qué hacer |
|---|---|---|
| Contraseña incorrecta | Error de credenciales, la sesión no se inicia | Verificar email y contraseña; usar `password` |
| La reserva temporal vence | «La reserva temporal venció…» y se vuelve al paso 1 | Volver a seleccionar entradas |
| Pago rechazado | «El pago fue rechazado por el proveedor: …» y el checkout vuelve a la selección | Usar la tarjeta `4242 4242 4242 4242`; las de la tabla de la sección 2.3 se rechazan a propósito |
| Entrada ya utilizada | «Entrada ya utilizada» | Cada entrada se valida una sola vez; comprar otra (tarea A4) |
| Evento sin stock | El tipo de entrada figura como no disponible | Elegir otro tipo de entrada u otro evento |
| Catálogo vacío | No aparecen eventos | Verificar con `docker ps` que `eventhub_api` esté `(healthy)`; para reiniciar los datos, `docker compose down -v` y volver a levantar |
| El puerto 5173 no responde | El navegador no carga la aplicación | Ejecutar `docker compose up -d --build --wait` y verificar `docker ps` |

---

## 9. Registro de la prueba del manual

| Fecha | Tarea elegida | Ejecutada por | Resultado | Defecto de documentación |
|---|---|---|---|---|
| Pendiente | — | Docente | Pendiente de ejecución en clase | — |

> La prueba del manual consiste en que el docente elige una tarea al azar y la ejecuta siguiendo exclusivamente este documento. Cualquier paso ambiguo o resultado distinto se registra como defecto de documentación en la tabla anterior y en Jira.
