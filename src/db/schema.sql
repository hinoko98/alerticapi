-- Esquema de ALERTIC (PostgreSQL).
--
-- Corre igual en Supabase / cualquier PostgreSQL y en PGlite (el PostgreSQL
-- embebido que usan las pruebas). Es idempotente: todo es `IF NOT EXISTS`.
--
-- Las fechas siguen siendo TEXT con formato fijo, como cuando la base era SQLite:
-- 'YYYY-MM-DD HH:MM:SS' en UTC. Ordenan y se comparan como texto, y la API ya
-- las entrega así a la app.

-- Reloj de la base, con el mismo formato que usaba `datetime('now', '-5 minutes')`.
-- `modifier` es un intervalo de PostgreSQL ('-90 days', '-61 minutes').
CREATE OR REPLACE FUNCTION alertic_now(modifier text DEFAULT NULL) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT to_char((now() AT TIME ZONE 'utc') + COALESCE(modifier, '0')::interval,
                 'YYYY-MM-DD HH24:MI:SS')
$$;

-- Igual, en ISO 8601 con milisegundos (el chat de soporte ordena por esto).
CREATE OR REPLACE FUNCTION alertic_now_iso(modifier text DEFAULT NULL) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT to_char((now() AT TIME ZONE 'utc') + COALESCE(modifier, '0')::interval,
                 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

-- Personas de la comunidad, tal como las carga secretaría.
CREATE TABLE IF NOT EXISTS people (
  id                TEXT PRIMARY KEY,
  full_name         TEXT NOT NULL,
  role              TEXT NOT NULL
                    CHECK (role IN ('estudiante', 'docente', 'acudiente', 'administrador')),
  document          TEXT UNIQUE,

  -- Credenciales de quien entra con correo y contraseña: docentes y
  -- administradores. Estudiantes y acudientes las tienen en NULL, porque ellos
  -- entran con el código de un solo uso que da secretaría.
  --
  -- Quien puede evacuar el colegio no debería poder hacerlo con un papel que se
  -- quedó sobre un escritorio: una contraseña se cambia, un código impreso no.
  email             TEXT UNIQUE,
  password_hash     TEXT,

  -- Estudiante
  grade             TEXT,
  shift             TEXT,
  classroom         TEXT,
  homeroom_teacher  TEXT,
  meeting_point     TEXT,

  -- Acudiente
  phone             TEXT,

  -- Docente
  subject           TEXT,
  homeroom_group    TEXT,

  -- Versión de las sesiones de esta persona. El token lleva la que había al
  -- abrirse; si coordinación restablece la contraseña, renueva el código o da de
  -- baja la cuenta, este número sube y todos los tokens anteriores dejan de
  -- valer. Sin esto, un token robado seguiría sirviendo las 12 horas que dura
  -- aunque la contraseña ya se hubiera cambiado.
  session_version   INTEGER NOT NULL DEFAULT 0,

  created_at        TEXT NOT NULL DEFAULT (alertic_now())
);

CREATE INDEX IF NOT EXISTS idx_people_role ON people(role);
CREATE INDEX IF NOT EXISTS idx_people_email ON people(email);
CREATE INDEX IF NOT EXISTS idx_people_grade ON people(grade);

-- Vínculo acudiente <-> estudiante.
CREATE TABLE IF NOT EXISTS guardianships (
  guardian_id  TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  student_id   TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  relationship TEXT NOT NULL,
  PRIMARY KEY (guardian_id, student_id)
);

-- Grupos que dicta un docente.
CREATE TABLE IF NOT EXISTS teaching_assignments (
  teacher_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  grade      TEXT NOT NULL,
  PRIMARY KEY (teacher_id, grade)
);

-- Códigos de registro.
--
-- Se guarda el HASH del código, nunca el código. Si alguien se lleva la base de
-- datos, no se lleva credenciales utilizables: no puede registrarse haciéndose
-- pasar por un estudiante. Secretaría ve el código una sola vez, al generarlo.
CREATE TABLE IF NOT EXISTS registration_codes (
  id           TEXT PRIMARY KEY,
  -- Orden de creación (era el `rowid` de SQLite): el último código de una persona.
  seq          BIGINT GENERATED ALWAYS AS IDENTITY,
  person_id    TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  code_hash    TEXT NOT NULL,
  -- Primeros caracteres en claro, solo para que secretaría identifique el
  -- código en una lista sin poder reconstruirlo.
  code_hint    TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pendiente'
               CHECK (status IN ('pendiente', 'entregado', 'usado', 'revocado')),
  redeemed_at  TEXT,
  device_label TEXT,
  -- Copia cifrada (AES-GCM) del código, para que coordinación lo vea mientras
  -- está vigente. Ver `sealCode` en src/lib/codes.ts.
  code_enc     TEXT,
  created_at   TEXT NOT NULL DEFAULT (alertic_now())
);

CREATE INDEX IF NOT EXISTS idx_codes_person ON registration_codes(person_id);
CREATE INDEX IF NOT EXISTS idx_codes_hash ON registration_codes(code_hash);

-- Chat con el soporte del colegio: una conversación por estudiante o acudiente.
-- `assigned_to` es el docente que responde (coordinación ve todas). Las marcas de
-- lectura son por lado: lo que la persona no ha leído y lo que el colegio no ha
-- leído se cuentan aparte.
CREATE TABLE IF NOT EXISTS support_threads (
  id              TEXT PRIMARY KEY,
  person_id       TEXT NOT NULL UNIQUE REFERENCES people(id) ON DELETE CASCADE,
  assigned_to     TEXT REFERENCES people(id) ON DELETE SET NULL,
  last_message_at TEXT,
  person_read_at  TEXT,
  staff_read_at   TEXT,
  created_at      TEXT NOT NULL DEFAULT (alertic_now())
);

CREATE INDEX IF NOT EXISTS idx_support_threads_assigned ON support_threads(assigned_to);

CREATE TABLE IF NOT EXISTS support_messages (
  id         TEXT PRIMARY KEY,
  thread_id  TEXT NOT NULL REFERENCES support_threads(id) ON DELETE CASCADE,
  -- NULL si quien escribió ya no existe: el mensaje se conserva en la conversación.
  sender_id  TEXT REFERENCES people(id) ON DELETE SET NULL,
  from_staff INTEGER NOT NULL CHECK (from_staff IN (0, 1)),
  -- Un pedido de ayuda: la persona lo marca y el colegio lo ve primero y recibe
  -- un aviso prioritario. Solo lo puede marcar la persona, no el colegio.
  urgent     INTEGER NOT NULL DEFAULT 0 CHECK (urgent IN (0, 1)),
  -- Respuesta automática de ALERTIC (no la escribió una persona): 1 confirma que
  -- el mensaje llegó y a quién se asignó, 2 confirma un pedido de ayuda, 3 avisa
  -- que cambió quién atiende. Siempre es del colegio (`from_staff = 1`).
  is_auto    INTEGER NOT NULL DEFAULT 0 CHECK (is_auto IN (0, 1, 2, 3)),
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_support_messages_thread ON support_messages(thread_id, created_at);

-- Ajustes de cada persona y su información médica opcional.
--
-- La información médica la escribe la persona, es opcional y la ve solo
-- coordinación: es lo que un brigadista necesita saber si alguien pide ayuda.
CREATE TABLE IF NOT EXISTS person_settings (
  person_id       TEXT PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
  critical_alerts INTEGER NOT NULL DEFAULT 1,
  share_location  INTEGER NOT NULL DEFAULT 1,
  notify_family   INTEGER NOT NULL DEFAULT 1,
  -- Del acudiente: recibir el aviso cuando su hijo confirma que está a salvo.
  notify_child_safe INTEGER NOT NULL DEFAULT 1,
  medical_info    TEXT,
  updated_at      TEXT NOT NULL DEFAULT (alertic_now())
);

-- Contactos de familia que la persona suma a los acudientes que ya cargó el colegio.
CREATE TABLE IF NOT EXISTS family_contacts (
  id           TEXT PRIMARY KEY,
  person_id    TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  full_name    TEXT NOT NULL,
  relationship TEXT NOT NULL,
  phone        TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (alertic_now())
);

CREATE INDEX IF NOT EXISTS idx_family_contacts_person ON family_contacts(person_id);

-- Reportes de riesgo: una grieta, un cable suelto, una gotera. Van al comité de
-- gestión del riesgo, no son una emergencia.
CREATE TABLE IF NOT EXISTS risk_reports (
  id          TEXT PRIMARY KEY,
  -- Número de reporte que ve el comité (era el `rowid` de SQLite).
  seq         BIGINT GENERATED ALWAYS AS IDENTITY,
  reporter_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('grieta', 'cable', 'agua', 'humo', 'arbol', 'otro')),
  place       TEXT NOT NULL,
  details     TEXT,
  status      TEXT NOT NULL DEFAULT 'nuevo'
              CHECK (status IN ('nuevo', 'en_revision', 'atendido', 'descartado')),
  handled_by  TEXT REFERENCES people(id) ON DELETE SET NULL,
  handled_at  TEXT,
  created_at  TEXT NOT NULL DEFAULT (alertic_now())
);

CREATE INDEX IF NOT EXISTS idx_risk_reports_status ON risk_reports(status, created_at);
CREATE INDEX IF NOT EXISTS idx_risk_reports_reporter ON risk_reports(reporter_id, created_at);

-- Alertas emitidas.
CREATE TABLE IF NOT EXISTS alerts (
  id             TEXT PRIMARY KEY,
  level          TEXT NOT NULL CHECK (level IN ('amarilla', 'naranja', 'roja')),
  hazard         TEXT NOT NULL CHECK (hazard IN ('lluvia', 'inundacion', 'sismo', 'incendio')),
  title          TEXT NOT NULL,
  scope          TEXT NOT NULL,
  meeting_point  TEXT,
  instructions   TEXT NOT NULL,
  coordinator_note TEXT,
  issued_by      TEXT NOT NULL REFERENCES people(id),
  issued_at      TEXT NOT NULL DEFAULT (alertic_now()),
  ended_at       TEXT,
  -- De dónde salió: la emitió una persona o la sugirió una fuente externa.
  source         TEXT NOT NULL DEFAULT 'manual',
  -- Un simulacro se emite como cualquier alerta, pero se marca para que nadie lo
  -- confunda con una emergencia y para medir los tiempos de evacuación.
  is_drill       INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_alerts_active ON alerts(ended_at);

-- Simulacros programados. Al emitir la alerta de un simulacro queda enlazada aquí.
CREATE TABLE IF NOT EXISTS drills (
  id           TEXT PRIMARY KEY,
  hazard       TEXT NOT NULL CHECK (hazard IN ('lluvia', 'inundacion', 'sismo', 'incendio')),
  scheduled_at TEXT NOT NULL,
  scope        TEXT NOT NULL,
  note         TEXT,
  status       TEXT NOT NULL DEFAULT 'programado'
               CHECK (status IN ('programado', 'realizado', 'cancelado')),
  alert_id     TEXT REFERENCES alerts(id) ON DELETE SET NULL,
  created_by   TEXT REFERENCES people(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL DEFAULT (alertic_now())
);

CREATE INDEX IF NOT EXISTS idx_drills_when ON drills(status, scheduled_at);

-- Respuestas de las personas durante una alerta.
CREATE TABLE IF NOT EXISTS safety_reports (
  id          TEXT PRIMARY KEY,
  alert_id    TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  person_id   TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  status      TEXT NOT NULL CHECK (status IN ('a_salvo', 'necesita_ayuda')),
  location    TEXT NOT NULL CHECK (location IN ('punto_encuentro', 'salon', 'fuera')),
  latitude    DOUBLE PRECISION,
  longitude   DOUBLE PRECISION,
  accuracy_m  DOUBLE PRECISION,
  -- Quién lo registró cuando no fue la propia persona: un docente que marca a
  -- salvo a un alumno sin celular. NULL = lo reportó ella misma. Queda para
  -- poder responder, después de una emergencia, «¿quién dijo que estaba bien?».
  reported_by TEXT REFERENCES people(id),
  -- Qué pasa, cuando pide ayuda: herido, atrapado, otra_persona u otra_cosa.
  help_kind    TEXT,
  help_details TEXT,
  reported_at TEXT NOT NULL DEFAULT (alertic_now()),
  -- Una persona reporta una vez por alerta; si vuelve a mandar, se reemplaza.
  UNIQUE (alert_id, person_id)
);

CREATE INDEX IF NOT EXISTS idx_reports_alert ON safety_reports(alert_id);

-- Acuses de lectura de alertas amarillas y naranjas.
CREATE TABLE IF NOT EXISTS acknowledgements (
  alert_id  TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  read_at   TEXT NOT NULL DEFAULT (alertic_now()),
  PRIMARY KEY (alert_id, person_id)
);

-- Protocolos que el colegio publica y la app guarda para consultar sin señal.
CREATE TABLE IF NOT EXISTS protocols (
  hazard       TEXT PRIMARY KEY
               CHECK (hazard IN ('lluvia', 'inundacion', 'sismo', 'incendio')),
  before_steps TEXT NOT NULL,
  during_steps TEXT NOT NULL,
  after_steps  TEXT NOT NULL,
  updated_at   TEXT NOT NULL DEFAULT (alertic_now())
);

-- Puntos de encuentro del plan de evacuación.
CREATE TABLE IF NOT EXISTS meeting_points (
  code             TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  route_hint       TEXT NOT NULL,
  distance_meters  INTEGER NOT NULL,
  walk_minutes     INTEGER NOT NULL,
  only_for_hazard  TEXT,
  -- Dónde está el punto en el mapa. Opcionales: coordinación los pone parándose
  -- en el punto; sin ellos la app no dibuja una ruta en vivo hacia él.
  latitude         DOUBLE PRECISION,
  longitude        DOUBLE PRECISION
);

-- Avisos de fuentes externas (USGS, Open-Meteo).
--
-- Nunca disparan una alerta solos: quedan aquí como sugerencia y una persona de
-- coordinación decide. Evacuar un colegio es una decisión humana.
CREATE TABLE IF NOT EXISTS hazard_signals (
  id           TEXT PRIMARY KEY,
  source       TEXT NOT NULL,
  hazard       TEXT NOT NULL,
  headline     TEXT NOT NULL,
  detail       TEXT NOT NULL,
  magnitude    DOUBLE PRECISION,
  distance_km  DOUBLE PRECISION,
  occurred_at  TEXT NOT NULL,
  detected_at  TEXT NOT NULL DEFAULT (alertic_now()),
  status       TEXT NOT NULL DEFAULT 'nueva'
               CHECK (status IN ('nueva', 'atendida', 'descartada')),
  alert_id     TEXT REFERENCES alerts(id)
);

CREATE INDEX IF NOT EXISTS idx_signals_status ON hazard_signals(status);

-- Intentos de validación de código, para frenar la fuerza bruta por persona.
CREATE TABLE IF NOT EXISTS code_attempts (
  ip          TEXT NOT NULL,
  attempted_at TEXT NOT NULL DEFAULT (alertic_now())
);

CREATE INDEX IF NOT EXISTS idx_attempts_ip ON code_attempts(ip, attempted_at);

-- Tokens de los celulares registrados, para las notificaciones push.
--
-- El token lo emite Firebase y lo manda la app después de abrir sesión. Se
-- guarda en claro porque hay que usarlo para enviar; no es una credencial de la
-- persona, es la dirección de un dispositivo, y con él solo se puede *mandarle*
-- una notificación, no leer nada suyo.
--
-- Cuando la persona reinstala la app, Firebase emite un token nuevo y el viejo
-- queda muerto. Firebase lo reporta como `UNREGISTERED` al primer envío y ahí se
-- borra: la tabla se limpia sola.
CREATE TABLE IF NOT EXISTS device_tokens (
  token        TEXT PRIMARY KEY,
  person_id    TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  platform     TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
  created_at   TEXT NOT NULL DEFAULT (alertic_now()),
  last_seen_at TEXT NOT NULL DEFAULT (alertic_now())
);

CREATE INDEX IF NOT EXISTS idx_tokens_person ON device_tokens(person_id);

-- Intentos fallidos de inicio de sesión con contraseña.
--
-- Se cuentan por correo **y** por IP: por correo, para que nadie pruebe mil
-- contraseñas contra la cuenta del rector desde direcciones distintas; por IP,
-- para que nadie pruebe un correo distinto en cada intento. El correo se guarda
-- hasheado, para que esta tabla no sea un directorio de cuentas del colegio.
CREATE TABLE IF NOT EXISTS login_attempts (
  email_hash   TEXT NOT NULL,
  ip           TEXT NOT NULL,
  attempted_at TEXT NOT NULL DEFAULT (alertic_now())
);

CREATE INDEX IF NOT EXISTS idx_login_email ON login_attempts(email_hash, attempted_at);
CREATE INDEX IF NOT EXISTS idx_login_ip ON login_attempts(ip, attempted_at);

-- Reportes de emergencia que hace la comunidad.
--
-- Un estudiante ve humo, o siente que algo no está bien, y lo avisa. **Nunca
-- emite una alerta**: avisa, y un docente o coordinación decide si se convierte
-- en una para 1.248 personas. Por eso es una tabla aparte de `alerts`.
CREATE TABLE IF NOT EXISTS incident_reports (
  id          TEXT PRIMARY KEY,
  reporter_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  hazard      TEXT NOT NULL CHECK (hazard IN ('lluvia', 'inundacion', 'sismo', 'incendio')),
  details     TEXT,
  status      TEXT NOT NULL DEFAULT 'nuevo'
              CHECK (status IN ('nuevo', 'atendido', 'descartado', 'escalado')),
  -- Quién lo resolvió y cuándo, para poder responder después «¿quién lo vio?».
  handled_by  TEXT REFERENCES people(id),
  handled_at  TEXT,
  -- La alerta a la que escaló, si coordinación decidió emitirla.
  alert_id    TEXT REFERENCES alerts(id),
  created_at  TEXT NOT NULL DEFAULT (alertic_now())
);

CREATE INDEX IF NOT EXISTS idx_incidents_status ON incident_reports(status, created_at);
CREATE INDEX IF NOT EXISTS idx_incidents_reporter ON incident_reports(reporter_id, created_at);


-- Solicitudes de vinculación de un acudiente que se registra con el documento
-- del estudiante.
--
-- El documento de un estudiante y el de su acudiente no son secretos, así que
-- por sí solos nunca abren una sesión: la solicitud queda pendiente hasta que el
-- colegio la aprueba, y la sesión solo se entrega al celular que la creó, el
-- único que conoce el secreto de reclamo (se guarda su hash).
CREATE TABLE IF NOT EXISTS guardian_link_requests (
  id                  TEXT PRIMARY KEY,
  student_id          TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  relationship        TEXT NOT NULL,
  full_name           TEXT NOT NULL,
  document_type       TEXT NOT NULL,
  document            TEXT NOT NULL,
  phone               TEXT NOT NULL,
  email               TEXT,
  -- El acudiente que el colegio ya tenía con ese documento, si coincide.
  matched_guardian_id TEXT REFERENCES people(id) ON DELETE SET NULL,
  claim_hash          TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pendiente'
                      CHECK (status IN ('pendiente', 'aprobada', 'rechazada', 'reclamada')),
  guardian_id         TEXT REFERENCES people(id) ON DELETE SET NULL,
  decided_by          TEXT REFERENCES people(id) ON DELETE SET NULL,
  decided_at          TEXT,
  created_at          TEXT NOT NULL DEFAULT (alertic_now())
);

CREATE INDEX IF NOT EXISTS idx_link_requests_status ON guardian_link_requests(status, created_at);


-- Cómo le fue a cada persona en la evacuación, que contesta al terminar la
-- alerta. Una respuesta por persona y alerta; si vuelve a contestar se reemplaza.
-- Sirve para mejorar las rutas: no es una evaluación de la persona.
CREATE TABLE IF NOT EXISTS evacuation_feedback (
  alert_id   TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  person_id  TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  rating     TEXT NOT NULL CHECK (rating IN ('bien', 'regular', 'mal')),
  created_at TEXT NOT NULL DEFAULT (alertic_now()),
  PRIMARY KEY (alert_id, person_id)
);


-- Apoyo para evacuar: quien necesita ayuda para salir lo pide aquí.
--
-- Sin fila = no pidió apoyo. Lo ven solo los compañeros de apoyo, el brigadista
-- y el director de grupo; nunca el resto del colegio.
CREATE TABLE IF NOT EXISTS evacuation_support (
  person_id  TEXT PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
  need       TEXT NOT NULL CHECK (need IN ('movilidad', 'vision', 'audicion', 'temporal')),
  vibrate    INTEGER NOT NULL DEFAULT 1 CHECK (vibrate IN (0, 1)),
  flash      INTEGER NOT NULL DEFAULT 0 CHECK (flash IN (0, 1)),
  read_aloud INTEGER NOT NULL DEFAULT 0 CHECK (read_aloud IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT (alertic_now())
);

-- Los compañeros que coordinación asigna para ir por esa persona en una alerta.
CREATE TABLE IF NOT EXISTS support_buddies (
  person_id  TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  buddy_id   TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (alertic_now()),
  PRIMARY KEY (person_id, buddy_id),
  CHECK (person_id <> buddy_id)
);


-- Lo que le toca hacer a cada docente en una emergencia («Guiar a 9.° B al
-- Punto A por la escalera sur»). Lo escribe coordinación desde el panel.
CREATE TABLE IF NOT EXISTS emergency_tasks (
  person_id  TEXT PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  detail     TEXT,
  updated_at TEXT NOT NULL DEFAULT (alertic_now())
);


-- Supabase publica por su API REST toda tabla del esquema `public` a quien tenga
-- la llave `anon`. Aquí hay datos de menores, así que se activa RLS en todas y no
-- se crea ninguna política: esa API queda cerrada. El servidor entra con el rol
-- dueño de las tablas, que no pasa por RLS, y no se ve afectado.
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = current_schema() LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;


-- La lista que un docente le entrega a coordinación al terminar de pasar lista
-- en el punto de encuentro. Una por alerta y grupo; si la manda otra vez se
-- reemplaza. Los números los cuenta el servidor, no el celular.
CREATE TABLE IF NOT EXISTS roster_submissions (
  alert_id     TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  grade        TEXT NOT NULL,
  teacher_id   TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  safe         INTEGER NOT NULL,
  need_help    INTEGER NOT NULL,
  pending      INTEGER NOT NULL,
  marked_by_teacher INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT NOT NULL DEFAULT alertic_now(),
  PRIMARY KEY (alert_id, grade)
);

-- Ajustes de la vigilancia de amenazas externas. Los edita coordinación desde el
-- panel; un registro por grupo (`sismos`, `lluvia`, `creciente`, `general`) con
-- el JSON de sus valores. Lo que falte se completa con los valores por omisión
-- del servidor, así que una base vieja sigue funcionando.
CREATE TABLE IF NOT EXISTS hazard_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_by TEXT REFERENCES people(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (alertic_now())
);

-- Cómo le fue a cada fuente en su última consulta: así el panel puede decir
-- «el USGS no responde desde las 10:05» en vez de mostrar una lista vacía que
-- parece tranquilidad.
CREATE TABLE IF NOT EXISTS hazard_source_runs (
  source       TEXT PRIMARY KEY,
  last_run_at  TEXT NOT NULL,
  last_ok_at   TEXT,
  last_error   TEXT,
  last_count   INTEGER NOT NULL DEFAULT 0
);

-- Revisión humana de un aviso.
--
-- Ningún aviso emite una alerta por sí solo: una persona de coordinación o un
-- docente decide. Los avisos que **escribe una persona** (un incendio, que no
-- hay API que lo detecte) llevan además una segunda llave: no se pueden
-- convertir en alerta hasta que **otra** persona los apruebe, para que un error
-- o una broma de un solo teclado no evacúe a 1.248 personas.
CREATE TABLE IF NOT EXISTS hazard_signal_reviews (
  signal_id       TEXT PRIMARY KEY REFERENCES hazard_signals(id) ON DELETE CASCADE,
  -- Nivel que el sistema sugiere según la magnitud, la distancia o la lluvia.
  suggested_level TEXT CHECK (suggested_level IN ('amarilla', 'naranja', 'roja')),
  -- Quién lo escribió, si lo escribió una persona.
  reported_by     TEXT REFERENCES people(id) ON DELETE SET NULL,
  needs_approval  INTEGER NOT NULL DEFAULT 0,
  approved_by     TEXT REFERENCES people(id) ON DELETE SET NULL,
  approved_at     TEXT,
  note            TEXT
);

-- A quién mandó coordinación por cada persona que pidió ayuda en una alerta.
-- Una por pedido: reasignar reemplaza. Queda para responder después «¿quién fue
-- por Laura y cuándo lo mandaron?».
CREATE TABLE IF NOT EXISTS help_assignments (
  alert_id    TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  person_id   TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  assignee_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  assigned_by TEXT REFERENCES people(id) ON DELETE SET NULL,
  assigned_at TEXT NOT NULL DEFAULT alertic_now(),
  PRIMARY KEY (alert_id, person_id)
);
