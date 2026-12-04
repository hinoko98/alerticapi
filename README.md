<<<<<<< HEAD
# ALERTIC · API

Backend del sistema de alertas tempranas del Instituto Integrado de Comercio,
Barbosa (Santander). Le habla a la app Flutter que está en `../alertic`.

## Por qué este stack

TypeScript sobre Fastify y **PostgreSQL**. Tres razones, todas del problema y no
de moda:

- **Aguanta crecer.** Varias sedes, varios procesos y copias de seguridad con
  herramientas estándar (`pg_dump`, las del proveedor). Corre igual en Supabase,
  en un VPS o en Docker.
- **Se desarrolla sin instalar nada.** Sin `DATABASE_URL` la API usa PGlite, un
  PostgreSQL embebido que guarda en `DATABASE_DIR`; las pruebas lo usan en
  memoria. Es el mismo SQL que en producción, no un sustituto distinto.
- **Es el mismo lenguaje del panel web**, así que se comparten tipos y nombres.

La app Flutter conserva SQLite, pero solo como caché local de lo último que vio
(para que la alerta y las listas se lean sin red); la fuente de verdad es esta base.

## Arrancar

```bash
npm install
cp .env.example .env
docker compose up -d db      # PostgreSQL local; sin esto usa PGlite en ./data/pglite

# Genera un secreto de verdad y ponlo en .env
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"

npm run admin:create -- correo@colegio.edu.co "Nombre Apellido"   # el primer administrador
npm start       # http://localhost:3000
```

Requiere **Node 22.9 o superior**: usa el despojado de tipos nativo (sin paso de
compilación) y `--env-file-if-exists`, que es lo que lee el `.env`
en desarrollo sin fallar en producción, donde las variables vienen del entorno
del servicio.

### El primer día: base vacía

El servidor arranca **sin ninguna persona**. `npm run admin:create` crea (o
restablece) un administrador con una contraseña aleatoria que imprime **una sola
vez**: no hay contraseñas de fábrica. Desde el panel, coordinación da de alta a
todos los demás. Al abrir la base se instala solo lo que falta de la configuración
mínima (`src/db/defaults.ts`): un punto de encuentro genérico y un protocolo por
amenaza, sin nombres de lugares inventados; no pisa lo que coordinación editó.

**Datos de prueba.** Viven en `test/seed.ts`, fuera del servidor, y las pruebas
automáticas los siembran en una base en memoria. Para las pruebas de integración de
la app: `DATABASE_DIR=./data/demo npm run seed:demo` (se niega a sembrar la base
real: la de `DATABASE_URL` o `./data/pglite`). Sus códigos y contraseñas son públicos: nunca deben existir en una
base real.

## Rutas

| Método | Ruta | Quién | Para qué |
|---|---|---|---|
| `POST` | `/auth/login` | público | Entrar con correo y contraseña (docente y administrador) |
| `POST` | `/auth/code/validate` | público | Ver a quién apunta un código, sin quemarlo |
| `POST` | `/auth/code/redeem` | público | Quemar el código y abrir sesión |
| `POST` | `/auth/guardian/lookup` | público | Ver al estudiante (apellidos tapados) a partir de su documento |
| `POST` | `/auth/guardian/request` | público | Acudiente: dejar la solicitud de vinculación (nunca abre sesión) |
| `POST` | `/auth/guardian/claim` | público | El celular que hizo la solicitud la reclama; con aprobación recibe la sesión, una sola vez |
| `GET` | `/community/guardian-requests` | admin | Solicitudes de acudientes pendientes |
| `POST` | `/community/guardian-requests/:id/approve` · `/reject` | admin | Aprobar (crea el acudiente si no existía) o rechazar |
| `GET` | `/auth/me` | con sesión | Perfil de la sesión actual |
| `POST` | `/auth/password` | docente · admin | Cambiar **la propia** contraseña |
| `GET` | `/alerts/active` | con sesión | Alerta activa, o `null` |
| `GET` | `/alerts/stream` | con sesión | Flujo de cambios en vivo (SSE) |
| `GET` | `/alerts/history` | con sesión | Alertas anteriores |
| `POST` | `/alerts` | docente · admin | Emitir una alerta |
| `POST` | `/alerts/:id/end` | docente · admin | Finalizarla |
| `POST` | `/alerts/:id/ack` | con sesión | Acuse de lectura (amarilla y naranja) |
| `POST` | `/alerts/:id/reports` | con sesión | «Estoy bien» / «Necesito ayuda» |
| `POST` | `/alerts/:id/feedback` | con sesión | «¿Cómo te fue en la evacuación?»: bien, regular o mal |
| `GET` · `PUT` · `DELETE` | `/me/support` | estudiante | Apoyo para evacuar: qué necesita, cómo le llega la alerta y sus compañeros |
| `POST` | `/me/children/lookup` · `/me/children/requests` | acudiente | Agregar otro hijo: se ve con datos parciales y queda una solicitud pendiente |
| `GET` | `/groups/:grade/overview` | docente · admin | Un grupo: app activa, acudientes vinculados, quién necesita apoyo y qué falta |
| `POST` | `/alerts/:id/roster/submit` | docente · admin | Entregar a coordinación la lista del grupo (los números los cuenta el servidor) |
| `GET` | `/alerts/:id/roster-submissions` | admin | Las listas entregadas en una alerta |
| `PUT` · `DELETE` | `/community/:id/emergency-task` | admin | La tarea de un docente en una emergencia |
| `POST` · `DELETE` | `/community/:id/support-buddies` | admin | Asignar o quitar compañeros de apoyo |
| `GET` | `/alerts/:id/board` | docente · admin | Conteos del tablero |
| `GET` | `/alerts/:id/roster?grade=` | docente · admin | Lista de un grupo |
| `GET` | `/children` | acudiente | Sus hijos, **con o sin alerta** (`?alertId=` agrega el estado) |
| `GET` | `/alerts/:id/children` | acudiente | Estado de **sus** hijos durante una alerta |
| `POST` | `/alerts/:id/roster/:personId/safe` | docente · admin | Marcar a salvo a un estudiante sin celular |
| `GET` | `/alerts/reach` | docente · admin | A cuánta gente le llega una alerta |
| `GET` | `/protocols` · `PUT /protocols/:hazard` | con sesión · admin | Protocolos |
| `GET` | `/meeting-points` | con sesión | Puntos de evacuación, con `latitude`/`longitude` (null si coordinación aún no los ubicó) |
| `GET` | `/community` · `/community/stats` | admin | Matrícula y resumen |
| `GET` | `/community/groups` | admin | Los grupos, en orden, con su director |
| `GET` | `/community/:id` | admin | Una persona, con lo que se puede editar |
| `PATCH` | `/community/:id` | admin | Cambiar grupo, docentes, correo, materia, director de grupo |
| `POST` | `/community/students` · `/community/guardians` | admin | Dar de alta (devuelven su código **una vez**); el acudiente se vincula a estudiantes de la matrícula |
| `DELETE` | `/community/:id` | admin | Eliminar (409 si tiene historial que conservar) |
| `POST` `PATCH` `DELETE` | `/meeting-points[/:code]` | admin | Puntos de encuentro (el código lo pone el servidor y no se reutiliza). `latitude` y `longitude` van juntas; `null` las quita |
| `POST` | `/community/teachers` | admin | Crear un docente (devuelve su contraseña temporal **una vez**) |
| `POST` | `/community/:id/password` | admin | Restablecer la contraseña de un docente |
| `POST` | `/community/:id/deactivate` | admin | Dar de baja a un docente |
| `POST` | `/community/:id/code` | admin | Código nuevo para un estudiante o acudiente |
| `POST` | `/community/:id/sign-out` | admin | Cerrar todas las sesiones de una persona |
| `POST` | `/community/students/import` | admin | Cargar una lista de estudiantes (hasta 300) y devolver el código de cada uno. Todo o nada: la fila mala se nombra y no se crea ninguna |
| `POST` | `/community/codes/generate` | admin | Emitir códigos en bloque: `grades` (por grupo), `includeGuardians`, `reissue` (reemplazar los no usados). Nunca toca a quien ya se registró |
| `POST` | `/community/codes/:id/revoke` | admin | Revocar un código |
| `POST` | `/incidents` | estudiante · docente | **Reportar una emergencia** |
| `GET` | `/incidents` | docente · admin | Reportes sin atender (cada quien ve los suyos) |
| `POST` | `/incidents/:id/handle` | docente · admin | Atenderlo o descartarlo |
| `GET` | `/school` | con sesión | Datos del colegio (teléfono de coordinación) |
| `POST` | `/devices` | con sesión | Registrar este celular para notificaciones |
| `DELETE` | `/devices` | con sesión | Darlo de baja al cerrar sesión |
| `GET` | `/support/me` · `POST /support/me/messages` | estudiante · acudiente | Su conversación con el colegio (un hilo por persona, asignado al director de grupo) |
| `GET` | `/support/threads` · `/support/unread` | docente · admin | Bandeja de mensajes (el docente ve solo los hilos que le asignaron; coordinación, todos) |
| `GET` `POST` | `/support/threads/:id[/messages]` | docente · admin | Leer y responder |
| `PATCH` | `/support/threads/:id` | admin | Reasignar a otro docente o a coordinación |
| `GET` | `/support/assignees` | admin | Quién puede atender un hilo |
| `GET` `PATCH` | `/me/settings` | con sesión | Ajustes: alertas críticas, ubicación en emergencias, información médica |
| `GET` `POST` `DELETE` | `/me/contacts[/:id]` | con sesión | Contactos de la familia (avisos y llamadas) |
| `GET` | `/me/feed` | con sesión | «Alertas y avisos»: lo que pasó en el colegio y los reportes propios |
| `GET` `POST` `DELETE` | `/drills[/:id]` | con sesión · admin | Simulacros: próximo y último resultado; programar y cancelar (admin) |
| `POST` | `/risks` · `GET /risks/mine` | con sesión | Reportar un riesgo (grieta, cable, gotera…) y ver el estado de los propios |
| `GET` `PATCH` | `/risks[/:id]` | docente · admin | Bandeja de riesgos (el docente, la de sus grupos) y cambio de estado (admin) |
| `GET` | `/hazards/signals` | docente · admin | Avisos de fuentes externas |
| `POST` | `/hazards/signals/:id/dismiss` | admin | Descartar un aviso |

### Dos formas de entrar, una por público

| | Estudiantes y acudientes | Docentes y administradores |
|---|---|---|
| Cómo entran | Código de un solo uso del carné | Correo y contraseña |
| Ruta | `/auth/code/redeem` | `/auth/login` |
| Cuántas veces | Una | Las que hagan falta |

**Por qué no un solo método.** Son mil doscientas personas que hay que registrar
en unos pocos días: pedirle crear una cuenta con correo a un niño de sexto y a
una madre que quizá no tiene uno haría que media matrícula se quedara por fuera.
El código resuelve eso.

**Cómo es el código.** Ocho caracteres en dos grupos: `IICB-7K4P`. Los **cuatro
primeros son del colegio** (`SCHOOL_CODE`) y los **cuatro últimos de la persona**,
aleatorios y sin repetirse en el colegio. Uno de otro colegio se rechaza antes de
gastar un hash.

El costo: los cuatro de la persona son 27⁴ ≈ 531 mil combinaciones. Contra quien
adivina por la red protegen el límite de intentos (15 fallos por 20 minutos por IP), que sea de un solo uso y que **venza a la hora**; contra
quien se llevara la base y probara sin conexión, el hash ya casi no protege. Trata
la base (y sus copias de seguridad) como secreta.

**Emitir en bloque.** `POST /community/students/import` carga la lista de un
grupo (nombre, grupo, documento y, si se quiere, `guardianName` y
`guardianDocument`) y devuelve el código de cada uno. El acudiente se busca por
documento: si ya existe se vincula, si no se crea con su código, así los hermanos
comparten acudiente. `POST /community/codes/generate` con `{"grades": ["10° B"]}`
emite a quien aún no tiene código o cuyo código **venció**, y con
`"reissue": true` reemplaza también los vigentes sin usar. La lista sale ordenada
por grupo y nombre.

**Vigencia y visibilidad.** Un código sin usar vale **una hora** (`CODE_TTL_MINUTES`
en `src/lib/codes.ts`); pasada, `validate`/`redeem` responden `codigo_vencido`, la
persona aparece como `vencido` y se le puede generar otro. Mientras está vigente,
coordinación lo **ve** en `/community` y en el detalle (`code`). Para eso se guarda
una copia cifrada con AES-256-GCM (`code_enc`), con una llave sacada de
`JWT_SECRET`: sin ese secreto la base no la abre, y si cambias `JWT_SECRET` los
pendientes dejan de mostrarse y se generan otros. Usado, vencido o revocado, el
código completo no se devuelve.

Pero quien puede **emitir una alerta para 1.248 personas** no puede entrar con un
papel: un código impreso se queda sobre un escritorio, se fotografía y no se
puede cambiar. Una contraseña se cambia, no viaja en papel, y se puede revocar
sin cambiar ningún papel.

La regla vive en un solo sitio, `domain/constants.ts` (`usesCode` /
`usesPassword`), y las dos rutas la consultan. Un código viejo de docente que
quede en la base de datos responde 409 diciendo que use «Ya tengo cuenta», **sin
quemarse**.

### Cómo se protege el inicio de sesión

- **Todo falla igual.** Correo inexistente, contraseña mala, cuenta sin
  contraseña o rol que no entra por ahí: el mismo 401 con el mismo texto.
- **Siempre se verifica un hash**, exista la cuenta o no. Si un correo
  desconocido respondiera de inmediato, medir la demora diría cuáles son reales.
  Medido: 240 ms contra una cuenta real, 219 ms contra una inventada.
- **scrypt con coste alto** (N = 2^16, ~400 ms por verificación), muy por encima
  del de los códigos: una contraseña la elige una persona y va a ser el nombre
  del colegio con un año detrás. Se usa la variante **asíncrona**, porque
  `scryptSync` bloquearía el bucle de eventos medio segundo por inicio de sesión
  y dejaría al servidor sin atender los «estoy bien» de un salón entero.
- **Los fallos se cuentan por cuenta y por IP** (10 en 15 minutos). Por cuenta,
  para que nadie machaque la del rector desde direcciones distintas; por IP, para
  que nadie pruebe un correo nuevo en cada intento. Entrar bien borra el contador.
- **El correo se guarda hasheado** en la tabla de intentos, para que no sea un
  directorio de las cuentas del colegio.

### Quién recibe qué por el canal en vivo

`GET /alerts/stream` no manda lo mismo a todos. Antes, cualquier conectado —un
estudiante, por ejemplo— recibía el identificador de quien reportaba.

| Aviso | Lo reciben | Qué lleva |
|---|---|---|
| `estado` (alerta activa o `null`) | todos | la alerta |
| `reporte` | docentes y coordinación | solo `alertId`: **nunca el identificador de nadie** |
| `incidente` | docentes y coordinación | nada: vuelven a pedir la bandeja |
| `aviso_externo` | docentes y coordinación | nada |
| `hijo_reporto` | el acudiente de **ese** hijo | solo `alertId` |

Un aviso es «algo cambió, vuelve a preguntar», **nunca un dato**: el servidor
aplica a cada quien lo que le corresponde cuando vuelve a consultar, así que el
canal no es una segunda vía por donde se filtre información.

Los reportes se **agrupan** (uno cada 0,8 s por conexión): durante una alerta roja
pueden llegar mil en un minuto, y mil avisos a cada pantalla solo lograrían que
cada una pida el tablero mil veces. Los reportes de emergencia **no** se agrupan:
uno de incendio no puede esperar.

### Reportes de emergencia

Un estudiante ve humo y lo avisa con `POST /incidents`. **Nunca emite una
alerta**: avisa, y un docente o coordinación decide si se convierte en una para
toda la comunidad (`POST /alerts` acepta `incidentId` y deja el reporte
«escalado», enlazado a la alerta que motivó).

- **Cada quien ve lo suyo.** Un docente solo ve los de estudiantes de sus grupos
  (los que dicta y el que dirige); coordinación, todos; quien reporta, solo la
  confirmación.
- **Un doble toque no duplica**: si ya hay uno igual sin atender de hace menos de
  tres minutos, se devuelve ese.
- **Límite por persona, no por IP**: cuatro en diez minutos. En el colegio todos
  salen por la misma IP, y un límite por IP bloquearía a todos por lo que haga
  uno.
- Queda **quién** lo atendió y cuándo, y a qué alerta escaló.

### Marcar a salvo desde la lista

Para el niño que no tiene celular: el docente lo ve en el punto de encuentro y lo
registra (`POST /alerts/:id/roster/:personId/safe`). Tres reglas, todas del
servidor:

- Un docente solo marca a estudiantes **de sus grupos**; coordinación, a cualquiera.
- **No se pisa un pedido de ayuda**: un toque accidental en la lista no puede
  esconder del tablero a quien pidió ayuda.
- Queda registrado **quién** lo marcó (`reported_by`).

### Administrar la comunidad y las credenciales

Las rutas de `community/directory.routes.ts` son de coordinación. Tres reglas las
atraviesan:

1. **Las credenciales se entregan una sola vez.** Una contraseña temporal o un
   código nuevo salen en la respuesta que los crea; después solo existe el hash.
   La contraseña temporal la **elige el servidor** (12 caracteres de un alfabeto
   sin `0/O/1/I/L`, agrupados de a cuatro): una persona que inventa la contraseña
   de otra termina escribiendo el nombre del colegio y el año.
2. **Cambiar una credencial cierra las sesiones de esa persona.** Cada persona
   tiene una `session_version` y el token lleva la que había al abrirse; la
   comprueba `requireSession` contra la base de datos en cada petición (una
   consulta por clave primaria). Restablecer una contraseña, renovar un código,
   dar de baja o cambiarla uno mismo sube el número y todos los tokens anteriores
   dejan de valer **en el acto**, no a las 12 horas. También se borran sus
   celulares registrados: un teléfono perdido no debe seguir recibiendo avisos con
   el nombre de un menor. Los tokens firmados antes de existir esto cuentan como
   versión 0 y siguen valiendo hasta que se cambie algo.
3. **Dentro de una transacción solo se usa su `tx`.** `db.transaction(fn)` entrega
   una conexión del pool; una consulta suelta sobre `db` podría caer en otra y
   quedar fuera del `BEGIN`. El hash de la contraseña (lento, a propósito) se
   calcula antes de abrirla.

Reglas de negocio, todas aquí y no en la app:

- Un grupo tiene **un solo director**. Quien lo toma reemplaza al anterior y la
  respuesta dice a quién (`replacedDirector`). El director siempre dicta en su
  grupo.
- Un docente con acceso tiene **al menos un grupo**: sin él, su pantalla de inicio
  no tiene nada que mostrar. Por eso restablecer la contraseña de alguien sin
  grupos responde 409.
- Al cambiar de grupo a un estudiante hereda el salón del grupo nuevo (o ninguno),
  nunca el del anterior, y se actualiza el «director de grupo» que ven los
  estudiantes de ese grupo.
- **Dar de baja** quita la contraseña y los grupos, no a la persona: su historial
  de alertas se conserva.
- Los campos se aceptan según el rol **de la persona editada** y se rechaza el
  resto (`.strict()`): mandar `grade` para un docente es un 400, no se ignora en
  silencio. Los administradores no se editan por aquí.
- Cada acción queda en el registro con **identificadores y nombres de campo**,
  nunca nombres, correos ni credenciales.

`POST /auth/password` pide la contraseña actual aunque haya sesión (un celular
prestado y desbloqueado no basta), cuenta los fallos como un inicio de sesión
—si no, sería otro sitio donde adivinarla sin freno—, y devuelve un **token
nuevo** para que quien la cambió siga dentro mientras las demás sesiones se cierran.
Un error en la contraseña actual es un 400 y no un 401: el cliente interpreta el
401 como «tu sesión ya no vale» y sacaría a la persona de la app.

### Por qué SSE y no WebSocket

Por este canal solo empuja el servidor; el cliente nunca manda nada. SSE viaja
sobre HTTP normal, se reconecta solo y atraviesa cualquier proxy del colegio.
Un WebSocket sería una pieza más que mantener para la misma función.

## Seguridad

- **Los códigos se guardan hasheados** (scrypt con sal). Si alguien se lleva la
  base de datos no se lleva credenciales: no puede registrarse haciéndose pasar
  por un estudiante. Coordinación lo ve mientras está vigente, desde una copia
  cifrada (ver «Vigencia y visibilidad»).
- **Quemar el código es atómico.** La comprobación y el marcado van en una
  transacción `BEGIN IMMEDIATE`: dos celulares que manden el mismo código a la
  vez no abren dos sesiones.
- **El rol lo pone el servidor**, a partir de la matrícula, y viaja firmado
  dentro del token. Un cliente no puede pedir un rol distinto.
- **Cada ruta declara su rol.** Un estudiante no puede emitir una alerta aunque
  modifique la app; un acudiente solo ve a los hijos que el colegio le vinculó,
  porque la consulta parte de su propio id.
- **Todo lo que entra se valida con Zod**, incluidos los límites de longitud,
  que son los mismos que la app impone al recibir la alerta.
- **Comparación en tiempo constante** al verificar el código, para que medir la
  demora no permita adivinarlo carácter por carácter.
- **Límite de peticiones** general (120/min) y estricto en las rutas de código.
  Ese límite es alto a propósito: en el colegio todos salen por la misma IP
  pública, y un salón registrándose junto es una ráfaga legítima. Contra la
  fuerza bruta protege lo otro: entropía del código, hash, un solo uso, y un
  contador de intentos **fallidos** en la base de datos.
- **El token de un celular no es una credencial.** Se guarda en claro porque
  hay que usarlo para enviar, pero con él solo se le puede *mandar* un aviso a
  ese teléfono, no leer nada suyo. Aun así no aparece en los logs.
- **Nada personal en los logs.** Pasa todo por `src/lib/redact.ts`.
- **Los errores no describen el sistema.** Lo inesperado sale como 500 genérico;
  el detalle queda en el log. Un código que no existe y uno mal escrito responden
  lo mismo, para no permitir averiguar qué códigos existen probando.

Pendiente antes de producción: HTTPS con certificado (Caddy o el proxy del
hosting), copias de seguridad de la base, y rotación del `JWT_SECRET`.

## Notificaciones push

Se envían con **Firebase Cloud Messaging (HTTP v1)**, sin el paquete
`firebase-admin`: ese paquete trae más de cuarenta dependencias para hacer dos
cosas que aquí caben en un archivo —firmar un JWT y llamar a dos URLs— y
`node:crypto` y `fetch` ya vienen con Node. Cada dependencia en un servidor que
corre en un computador del colegio es superficie de ataque y trabajo de
mantenimiento.

**Es opcional.** Sin `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL` y `FCM_PRIVATE_KEY` el
servidor arranca igual, lo dice en el log y las alertas siguen viajando por SSE.
Ver `../alertic/FIREBASE.md` para conectarlo.

Dos formas de enviar, cada una para lo suyo:

- **Por tema**, para la alerta: hay un tema por rol, así que una alerta son tres
  peticiones en vez de 1.248. Con envíos uno por uno tomaría minutos, que es
  justo el tiempo que no hay.
- **Por token**, para lo personal: «tu hijo pidió ayuda» va solo a los celulares
  de ese acudiente.

**Los temas los asigna el servidor**, a partir del rol que la persona tiene en la
matrícula. Si la app eligiera su tema, un estudiante se suscribiría al de
docentes con solo modificar la app. Es la misma regla que el resto de la API: lo
que decide un permiso nunca viene del cliente.

**El envío nunca bloquea la emisión.** Si Firebase está caído, la alerta ya
quedó guardada y ya salió por SSE; el error se registra y nada más. Una
notificación que no sale no puede tumbar una evacuación.

**Los tokens muertos se limpian solos**: cuando alguien desinstala la app,
Firebase responde `UNREGISTERED` al primer envío y la fila se borra.

## Fuentes externas de amenazas

El servidor consulta cada 5 minutos, y **nunca dispara una alerta solo**:

| Fuente | Qué da | Costo |
|---|---|---|
| [USGS](https://earthquake.usgs.gov/earthquakes/feed/v1.0/) | Sismos, GeoJSON, actualizado cada minuto | Gratis, sin llave |
| [Open-Meteo](https://open-meteo.com/) | Precipitación hora a hora | Gratis, sin llave |

Se filtran por distancia al colegio (haversine) y magnitud. Lo que encuentran
queda como **sugerencia** en el panel, y una persona de coordinación decide.

Esto es deliberado: un sismo M4.0 a 200 km se siente pero no obliga a evacuar, y
sacar a 1.248 personas al patio tiene sus propios riesgos. Esa decisión es
humana, no de una API.

Pendientes como mejora: el feed del Servicio Geológico Colombiano (SGC), que da
los sismos locales con más detalle, y las estaciones hidrológicas del IDEAM para
el nivel de la quebrada.

## Estructura

```
src/
  server.ts        arranque
  app.ts           plugins, manejo de errores, rutas
  config.ts        entorno validado con Zod
  db/              esquema SQL, conexión y matrícula de prueba
  domain/          vocabulario compartido con la app
  lib/             códigos, contraseñas, errores, nombres, grupos, redacción
  plugins/         seguridad (helmet, CORS, límite) y sesión (JWT)
  tools/           herramientas de línea de comandos (`fcm:set`, `fcm:check`)
  modules/
    auth/          validar y quemar códigos
    alerts/        emitir, responder, tablero, SSE
    community/     matrícula, códigos y administración de personas
    protocols/     protocolos y puntos de encuentro
    incidents/     reportes de emergencia de la comunidad
    school/        datos del colegio (teléfono de coordinación)
    push/          notificaciones (cliente de FCM y registro de celulares)
    hazards/       fuentes externas
```

## Chat con el colegio, simulacros y riesgos

- **Chat.** Un hilo por estudiante o acudiente, asignado automáticamente al director
  de grupo. Coordinación ve todos; el docente, solo los suyos. Por el canal en vivo y
  por push viaja **el aviso, nunca el texto** del mensaje. Un mensaje puede marcarse
  urgente (pedido de ayuda).
- **Respuestas automáticas.** Al escribir, ALERTIC confirma en la conversación que el
  mensaje llegó y a quién se asignó («Se lo asignamos a …, tu director de grupo»). Se
  repite como máximo cada 15 minutos y solo si el colegio no ha escrito en ese rato; un
  pedido de ayuda se confirma aparte y menciona la Línea 123. Si coordinación reasigna la
  conversación, la persona recibe un aviso con quién la atiende ahora. Van marcadas
  `auto: true` (remitente «ALERTIC») y llegan también como notificación.
- **Simulacros.** Una alerta emitida con `drill: true` (y opcionalmente `drillId`) se
  marca como práctica en todas las pantallas y cierra el simulacro programado, con los
  tiempos de quienes confirmaron.
- **Información médica.** La anota cada persona en sus ajustes. Solo la recibe
  coordinación, y únicamente dentro del tablero de una alerta, junto a quien pidió
  ayuda. Es un dato sensible (Ley 1581 de 2012): no se muestra a nadie más.
- **Datos del colegio.** `SCHOOL_NAME`, `SCHOOL_CITY` y `SCHOOL_CODE` salen de
  `.env`, no del código.

## Pruebas

```bash
npm run typecheck
npm test              # 172 pruebas
```

Levantan **la aplicación completa** —seguridad, rutas y canal en vivo— en un
puerto libre, con una base de datos en memoria y la matrícula de prueba. Lo que se
prueba es lo que corre de verdad, y ninguna prueba toca tus datos. Cada archivo
levanta su propio servidor: los códigos son de un solo uso, y una prueba que los
quemara dejaría sin código a la siguiente.

| Archivo | Qué cuida |
|---|---|
| `test/acceso.test.ts` | Las dos puertas de entrada, los permisos por rol, la fuerza bruta |
| `test/tiempo-real.test.ts` | A quién le llega cada aviso, el tablero, marcar a salvo |
| `test/reportes.test.ts` | Los reportes: quién ve cuáles, el abuso, escalar a alerta |
| `test/administracion.test.ts` | Cambiar de grupo, director único, crear docentes, contraseñas temporales |
| `test/servidor-vacio.test.ts` | Un servidor vacío responde bien; alta, vínculos, edición y baja de personas; puntos de encuentro |
| `test/codigos-masivos.test.ts` | Formato del código (4 del colegio + 4 de la persona), unicidad, carga masiva todo o nada, emisión por grupo |
| `test/credenciales.test.ts` | Que cambiar una credencial **saque** a quien tenía la vieja; migración de una base que ya existía |

La app tiene además pruebas de integración que corren contra este servidor:

```bash
cd ../alertic && flutter test test/integration/api_test.dart
```

## Publicarlo

> **No en Vercel.** Es la pregunta natural —es gratis y sale en un `git push`—,
> pero esta API no es de las que Vercel ejecuta bien, por tres razones que se
> comprueban en el código:
>
> 1. **Sin `DATABASE_URL`, la base es un archivo** (PGlite en `data/pglite`). En
>    Vercel cada función corre en un sistema de archivos que se descarta: cada
>    despliegue y cada arranque en frío dejarían al colegio sin matrícula, sin
>    cuentas y sin historial de alertas. Con un PostgreSQL externo (Supabase) este
>    punto deja de aplicar; los otros dos siguen en pie.
> 2. **El canal en vivo es una conexión abierta** (SSE, `/alerts/stream`). Las
>    funciones de Vercel tienen un tiempo máximo y no están hechas para mantener
>    miles de conexiones abiertas: justo lo que hace falta durante una alerta.
> 3. **Hay un proceso en segundo plano** (`HazardWatcher`) que consulta USGS y
>    Open-Meteo cada cinco minutos. Una función sin servidor no tiene dónde vivir
>    entre petición y petición.
>
> El panel web, si algún día se hace en web, sí podría ir en Vercel: es estático.

Lo que sí sirve es **un proceso de Node que no se apague, con un disco que no se
borre**:

| Opción | Disco | Notas |
|---|---|---|
| Un VPS pequeño (Hetzner, DigitalOcean, Contabo…; unos pocos dólares al mes) | El del servidor | La más simple de razonar: es tu computador, pero siempre encendido. |
| Fly.io | Un *volume* | Tiene Dockerfile y HTTPS incluido. |
| Railway | Un *volume* | Despliegue desde GitHub. |
| Render | *Persistent disk* | El disco es de pago; el plan gratis duerme el servicio, y un servicio dormido no avisa una alerta. |

Qué hace falta, sea cual sea:

- **Node 22.9 o superior** (lo que pide `package.json`).
- **PostgreSQL** en `DATABASE_URL` (`postgresql://usuario:clave@host:5432/base`). Fuera
  de `localhost` la conexión usa TLS. El esquema se aplica solo al arrancar.
- **HTTPS.** Las plataformas de arriba lo dan solo. Si la app apunta a
  `http://` fuera de una red local, deja el aviso en su registro (no en pantalla).
- **Variables de entorno** (las de `.env`): `NODE_ENV=production`, un `JWT_SECRET`
  **nuevo** de 48 bytes —no el de desarrollo—, `CORS_ORIGINS` con la dirección del
  panel web si lo usas, `SCHOOL_PHONE`, y las tres de Firebase (`npm run fcm:set`
  las escribe en `.env`; en una plataforma se cargan como secretos).
- **Copia de seguridad de la base.** Es *toda* la matrícula: `pg_dump` programado,
  o las copias automáticas del proveedor.
- **Una sola instancia por ahora.** La base ya admite varias, pero el canal en
  vivo (SSE) no se reparte entre instancias: cada una conoce solo sus conexiones.

Con `NODE_ENV=production` el servidor confía en el proxy de la plataforma
(`trustProxy`) para ver la IP real de cada cliente; sin eso, el límite de
peticiones vería a todo el mundo como una sola dirección.

*Esto lo describo por lo que hace el código; no lo he desplegado en ninguna de
esas plataformas.*

## Notificaciones: conectar Firebase

Dos herramientas, para no copiar a mano una llave de varias líneas:

```bash
npm run fcm:set -- ruta/a/clave-de-servicio.json [ruta/a/google-services.json]
npm run fcm:check       # comprueba las credenciales SIN mandarle nada a nadie
```

`fcm:set` escribe las tres variables en el `.env` y **nunca imprime la llave**; con
el segundo archivo comprueba que la app y el servidor sean del mismo proyecto
(el error clásico). `fcm:check` pide un token a Google y manda un mensaje con
`validate_only`, y si falla dice qué hacer. Recorrido completo, con la consola de
Firebase: `../alertic/FIREBASE.md`.
=======
# alerticapi
>>>>>>> 9b9c531ae652b2bde10849c7e9cf978b3b342a4e
