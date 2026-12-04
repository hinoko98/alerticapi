import type { FastifyBaseLogger } from 'fastify';
import type { Config } from '../../config.ts';
import type { Database } from '../../db/index.ts';
import type { AlertLevel, Role } from '../../domain/constants.ts';
import type { AlertDto } from '../alerts/alerts.repo.ts';
import { FcmClient, type FcmFailure, type FcmMessage } from './fcm.client.ts';

/**
 * Notificaciones push del colegio.
 *
 * Dos formas de enviar, cada una para lo suyo:
 *
 * - **Por tema**, para la alerta. Hay un tema por rol, así que una alerta son
 *   tres peticiones a Firebase en vez de 1.248. Con el envío uno por uno, mandar
 *   la alerta tomaría minutos: exactamente el tiempo que no hay.
 * - **Por token**, para lo personal. «Tu hijo pidió ayuda» va solo a los
 *   celulares de ese acudiente.
 *
 * Los temas los asigna el servidor a partir del rol que la persona tiene en la
 * matrícula. Si la app eligiera su tema, un estudiante se suscribiría al de
 * docentes con solo modificar la app.
 */

/** Un tema por rol: los tres reciben la misma alerta, pero no igual. */
/** Cómo se dice cada pedido de ayuda en un aviso corto. */
const HELP_KIND_LABEL: Record<string, string> = {
  herido: 'Está herido',
  atrapado: 'Está atrapado',
  otra_persona: 'Otra persona necesita ayuda',
  otra_cosa: 'Pidió ayuda',
};

/** Dónde dijo estar quien pidió ayuda. */
const LOCATION_LABEL: Record<string, string> = {
  punto_encuentro: 'En el punto de encuentro',
  salon: 'Sigue en el salón',
  fuera: 'Fuera del colegio',
};

const TOPIC_BY_ROLE: Record<Role, string> = {
  estudiante: 'alertic-estudiante',
  docente: 'alertic-docente',
  acudiente: 'alertic-acudiente',
  // El administrador tiene el suyo aunque hoy reciba lo mismo que un docente:
  // es quien decide finalizar la alerta, y tarde o temprano va a necesitar
  // avisos que los demás no reciben.
  administrador: 'alertic-administrador',
};

/**
 * Cuánto vale la pena reintentar la entrega, por nivel.
 *
 * Una alerta roja que llega cuarenta minutos tarde no ayuda: estorba. Firebase
 * la descarta sola pasado el plazo en vez de despertar el celular con una
 * instrucción que ya no aplica.
 */
const TTL_BY_LEVEL: Record<AlertLevel, string> = {
  roja: '900s',
  naranja: '1800s',
  amarilla: '3600s',
};

/** Cómo se nombra cada amenaza en un aviso. */
const HAZARD_LABEL: Record<string, string> = {
  lluvia: 'lluvia fuerte',
  inundacion: 'inundación',
  sismo: 'sismo',
  incendio: 'incendio',
};

interface DeviceRow {
  token: string;
  platform: string;
}

export class PushService {
  private readonly db: Database;
  private readonly log: FastifyBaseLogger;
  private readonly fcm: FcmClient | null;

  constructor(db: Database, config: Config, log: FastifyBaseLogger) {
    this.db = db;
    this.log = log;

    if (config.FCM_PROJECT_ID && config.FCM_CLIENT_EMAIL && config.FCM_PRIVATE_KEY) {
      this.fcm = new FcmClient({
        projectId: config.FCM_PROJECT_ID,
        clientEmail: config.FCM_CLIENT_EMAIL,
        privateKey: config.FCM_PRIVATE_KEY,
      });
      log.info('notificaciones push activas');
    } else {
      this.fcm = null;
      // No es un error. Sin Firebase el sistema funciona igual mientras la app
      // esté abierta: las alertas llegan por SSE. Lo que falta es avisarle a
      // quien tiene el celular guardado.
      log.warn(
        'notificaciones push apagadas: falta configurar FCM_PROJECT_ID, '
          + 'FCM_CLIENT_EMAIL y FCM_PRIVATE_KEY',
      );
    }
  }

  get enabled(): boolean {
    return this.fcm !== null;
  }

  /**
   * Registra el celular de una persona.
   *
   * El mismo token puede haber quedado registrado a otra persona: pasa cuando
   * dos hermanos usan el mismo teléfono. Por eso la clave es el token y se
   * reasigna, en vez de acumular dos filas que mandarían la alerta dos veces.
   */
  async registerDevice(
    personId: string,
    role: Role,
    token: string,
    platform: 'android' | 'ios',
  ): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO device_tokens (token, person_id, platform)
         VALUES (?, ?, ?)
         ON CONFLICT (token) DO UPDATE SET
           person_id = excluded.person_id,
           platform = excluded.platform,
           last_seen_at = alertic_now()`,
      )
      .run(token, personId, platform);

    if (!this.fcm) return;

    // Se quita de los otros dos temas antes de suscribirlo al suyo: si el
    // teléfono pasó de un estudiante a su acudiente, no debe seguir recibiendo
    // la notificación que le tapa la pantalla.
    for (const [otherRole, topic] of Object.entries(TOPIC_BY_ROLE)) {
      if (otherRole === role) continue;
      await this.fcm.unsubscribe([token], topic).catch((error: unknown) => {
        this.log.debug({ err: error }, 'no se pudo desuscribir del tema');
      });
    }

    await this.fcm.subscribe([token], TOPIC_BY_ROLE[role]).catch((error: unknown) => {
      // Que falle la suscripción no invalida el registro: la fila ya quedó y el
      // envío por token sigue funcionando.
      this.log.error({ err: error }, 'no se pudo suscribir al tema del rol');
    });
  }

  /** Cierra el dispositivo. Se llama al cerrar sesión. */
  async unregisterDevice(personId: string, token: string): Promise<void> {
    await this.db
      .prepare('DELETE FROM device_tokens WHERE token = ? AND person_id = ?')
      .run(token, personId);

    if (!this.fcm) return;
    for (const topic of Object.values(TOPIC_BY_ROLE)) {
      await this.fcm.unsubscribe([token], topic).catch(() => {
        // Da igual: sin la fila ya no se le envía nada por token, y el tema
        // muere con el token cuando se desinstala la app.
      });
    }
  }

  /**
   * Avisa de una alerta nueva.
   *
   * La carga va **solo como datos**, sin bloque `notification`. Así la que
   * construye el aviso es la app, que es la única que puede decidir taparle la
   * pantalla a un estudiante y no a un acudiente manejando. El precio es que la
   * app tiene que despertar para dibujarlo; a cambio se gana el control, que en
   * una alerta roja es lo que importa.
   */
  async notifyNewAlert(alert: AlertDto): Promise<void> {
    if (!this.fcm) return;

    const base: Record<string, string> = {
      tipo: 'alerta_nueva',
      alertId: alert.id,
      nivel: alert.level,
      amenaza: alert.hazard,
      titulo: alert.title,
      alcance: alert.scope,
      puntoEncuentro: alert.meetingPoint ?? '',
      // Primera instrucción, para que el aviso diga algo útil sin abrir la app.
      primerPaso: alert.instructions[0] ?? '',
    };

    await Promise.allSettled(
      (Object.keys(TOPIC_BY_ROLE) as Role[]).map((role) => {
        /*
         * Solo al estudiante y al docente se les toma la pantalla, y solo en
         * roja. El acudiente recibe el mismo aviso arriba, sin bloquearle el
         * teléfono: las instrucciones de evacuación son para quien está dentro
         * del edificio, y a una madre manejando le taparían justo lo que
         * necesita ver. Es la misma decisión que toma `AlertGate` en la app.
         */
        const takeOverScreen = alert.level === 'roja' && role !== 'acudiente';

        return this.fcm!.sendToTopic(TOPIC_BY_ROLE[role], {
          data: { ...base, tomarPantalla: String(takeOverScreen) },
          android: {
            priority: 'high',
            ttl: TTL_BY_LEVEL[alert.level],
            // Una alerta reemplaza el aviso de la anterior en la bandeja.
            collapseKey: 'alertic-alerta',
          },
          apns: apnsFor(alert, role),
        });
      }),
    ).then((results) => this.logTopicResults(results, 'alerta nueva'));
  }

  /**
   * Una actualización de coordinación durante la alerta.
   *
   * Va como `alerta_nueva` porque así la entienden todas las versiones de la
   * app, pero **sin tomar la pantalla**: la persona ya está en la alerta, solo
   * hay algo nuevo que leer. Reemplaza el aviso anterior en la bandeja.
   */
  async notifyAlertUpdate(alert: AlertDto): Promise<void> {
    if (!this.fcm || !alert.coordinatorNote) return;

    const data: Record<string, string> = {
      tipo: 'alerta_nueva',
      alertId: alert.id,
      nivel: alert.level,
      amenaza: alert.hazard,
      titulo: `${alert.title} · actualización`,
      alcance: alert.scope,
      primerPaso: alert.coordinatorNote,
      tomarPantalla: 'false',
    };

    await Promise.allSettled(
      Object.values(TOPIC_BY_ROLE).map((topic) =>
        this.fcm!.sendToTopic(topic, {
          data,
          android: { priority: 'high', ttl: TTL_BY_LEVEL[alert.level], collapseKey: 'alertic-alerta' },
          apns: {
            headers: { 'apns-priority': '10' },
            payload: {
              aps: {
                alert: { title: `${alert.title} · actualización`, body: alert.coordinatorNote },
                sound: 'default',
              },
            },
          },
        }),
      ),
    ).then((results) => this.logTopicResults(results, 'actualización de alerta'));
  }

  /**
   * Le avisa a quien coordinación mandó por alguien que pidió ayuda.
   *
   * Va como `reporte_emergencia` (el tipo que ya ven docentes y coordinación) y
   * privado: lleva el nombre de un menor.
   */
  async notifyHelpAssigned(
    alertId: string,
    assigneeId: string,
    help: { fullName: string; grade: string | null; location: string; helpKind: string | null },
  ): Promise<void> {
    if (!this.fcm) return;

    const rows = await this.db
      .prepare('SELECT token, platform FROM device_tokens WHERE person_id = ?')
      .all(assigneeId) as unknown as DeviceRow[];
    if (rows.length === 0) return;

    const firstName = help.fullName.split(' ')[0] ?? 'Alguien';
    const who = help.grade ? `${firstName} (${help.grade})` : firstName;
    const what = HELP_KIND_LABEL[help.helpKind ?? ''] ?? 'Pidió ayuda';
    const where = LOCATION_LABEL[help.location] ?? help.location;
    const title = `Ve por ${who}`;
    const body = `${what} · ${where}`;

    const failures = await this.fcm.sendToTokens(
      rows.map((row) => row.token),
      {
        data: {
          tipo: 'reporte_emergencia',
          alertId,
          titulo: title,
          primerPaso: body,
          nivel: 'roja',
          tomarPantalla: 'false',
          privado: 'true',
        },
        android: { priority: 'high', ttl: '900s' },
        apns: {
          headers: { 'apns-priority': '10' },
          payload: { aps: { alert: { title, body }, sound: 'default' } },
        },
      },
    );
    await this.pruneDeadTokens(failures);
  }

  /** Avisa de que la alerta terminó. Sin urgencia: ya nadie corre. */
  async notifyAlertEnded(alert: AlertDto): Promise<void> {
    if (!this.fcm) return;

    const data: Record<string, string> = {
      tipo: 'alerta_finalizada',
      alertId: alert.id,
      titulo: 'Alerta finalizada',
      alcance: alert.scope,
      tomarPantalla: 'false',
    };

    await Promise.allSettled(
      Object.values(TOPIC_BY_ROLE).map((topic) =>
        this.fcm!.sendToTopic(topic, {
          data,
          android: { priority: 'normal', ttl: '3600s', collapseKey: 'alertic-alerta' },
          apns: {
            headers: { 'apns-priority': '5' },
            payload: {
              aps: {
                alert: { title: 'Alerta finalizada', body: `${alert.scope}. Ya puedes volver a clase.` },
                sound: 'default',
              },
            },
          },
        }),
      ),
    ).then((results) => this.logTopicResults(results, 'alerta finalizada'));
  }

  /**
   * Le avisa a los acudientes de un estudiante que pidió ayuda.
   *
   * Va por token, no por tema: es de las pocas notificaciones con información
   * de una persona concreta. Lleva el primer nombre porque un acudiente con
   * tres hijos en el colegio necesita saber cuál; la app lo muestra con
   * `visibility: private`, así que en la pantalla bloqueada se ve que hay un
   * aviso de ALERTIC pero no de quién, y el nombre aparece al desbloquear.
   */
  async notifyGuardiansOfHelpRequest(alertId: string, studentId: string): Promise<void> {
    if (!this.fcm) return;

    const rows = await this.db
      .prepare(
        `SELECT d.token, d.platform, p.full_name AS student_name
           FROM guardianships g
           JOIN device_tokens d ON d.person_id = g.guardian_id
           JOIN people p ON p.id = g.student_id
          WHERE g.student_id = ?`,
      )
      .all(studentId) as unknown as Array<DeviceRow & { student_name: string }>;

    if (rows.length === 0) return;

    const firstName = rows[0]!.student_name.split(' ')[0] ?? 'Tu hijo';
    const data: Record<string, string> = {
      tipo: 'hijo_necesita_ayuda',
      alertId,
      titulo: `${firstName} pidió ayuda`,
      primerPaso: 'Coordinación ya fue avisada. Abre ALERTIC para ver el estado.',
      nivel: 'roja',
      tomarPantalla: 'false',
      privado: 'true',
    };

    const failures = await this.fcm.sendToTokens(
      rows.map((row) => row.token),
      {
        data,
        android: { priority: 'high', ttl: '900s' },
        apns: {
          headers: { 'apns-priority': '10' },
          payload: {
            aps: {
              alert: { title: `${firstName} pidió ayuda`, body: 'Abre ALERTIC para ver el estado.' },
              sound: 'default',
            },
          },
        },
      },
    );

    await this.pruneDeadTokens(failures);
  }

  /**
   * Avisa de un reporte de emergencia a quien tiene que verlo.
   *
   * Le llega al **director de grupo** del estudiante y a **coordinación**. A los
   * demás docentes no: un reporte de otro grupo sería ruido en un celular que
   * tiene que estar atento a lo suyo.
   *
   * Lleva el primer nombre y el grado porque quien lo recibe necesita saber
   * dónde ir, pero va con `privado`: en la pantalla bloqueada se ve que hay un
   * reporte, y el nombre del menor aparece al desbloquear.
   */
  async notifyIncident(incidentId: string): Promise<void> {
    if (!this.fcm) return;

    const incident = await this.db
      .prepare(
        `SELECT i.hazard, r.full_name, r.grade
           FROM incident_reports i JOIN people r ON r.id = i.reporter_id
          WHERE i.id = ?`,
      )
      .get(incidentId) as { hazard: string; full_name: string; grade: string | null } | undefined;
    if (!incident) return;

    const firstName = incident.full_name.split(' ')[0] ?? 'Un estudiante';
    const where = incident.grade ? ` · ${incident.grade}` : '';
    const data: Record<string, string> = {
      tipo: 'reporte_emergencia',
      incidentId,
      titulo: `Reporte de ${HAZARD_LABEL[incident.hazard] ?? 'emergencia'}`,
      primerPaso: `${firstName}${where}. Abre ALERTIC para verlo.`,
      nivel: 'naranja',
      tomarPantalla: 'false',
      privado: 'true',
    };
    const android = { priority: 'high' as const, ttl: '900s' };

    // Coordinación, por tema: son pocas personas y ya están suscritas.
    const toAdmins = this.fcm
      .sendToTopic(TOPIC_BY_ROLE.administrador, { data, android })
      .catch((error: unknown) => {
        this.log.error({ err: error }, 'no se pudo avisar a coordinación del reporte');
      });

    // El director de grupo, por dispositivo: es el único que debe enterarse.
    const teacherTokens = incident.grade
      ? (await this.db
          .prepare(
            `SELECT d.token FROM device_tokens d
               JOIN people t ON t.id = d.person_id
              WHERE t.role = 'docente' AND t.homeroom_group = ?`,
          )
          .all(incident.grade) as unknown as Array<{ token: string }>)
      : [];

    const toTeacher =
      teacherTokens.length === 0
        ? Promise.resolve()
        : this.fcm
            .sendToTokens(
              teacherTokens.map((row) => row.token),
              { data, android },
            )
            .then(async (failures) => await this.pruneDeadTokens(failures));

    await Promise.allSettled([toAdmins, toTeacher]);
  }

  /**
   * Avisa a docentes y coordinación de un aviso de amenaza por revisar.
   *
   * No es una alerta: no toma la pantalla ni suena como una. Pide a una persona
   * que mire y decida, y por eso tiene que llegar aunque el celular esté
   * guardado: la supervisión humana no puede depender de que alguien abra la app.
   */
  async notifyHazardSignal(signalId: string): Promise<void> {
    if (!this.fcm) return;

    const signal = await this.db
      .prepare(
        `SELECT s.headline, r.needs_approval
           FROM hazard_signals s
           LEFT JOIN hazard_signal_reviews r ON r.signal_id = s.id
          WHERE s.id = ?`,
      )
      .get(signalId) as { headline: string; needs_approval: number | null } | undefined;
    if (!signal) return;

    const data: Record<string, string> = {
      tipo: 'aviso_amenaza',
      titulo: signal.headline.slice(0, 60),
      primerPaso:
        signal.needs_approval === 1
          ? 'Lo reportó una persona y necesita la aprobación de otra. Ábrelo en ALERTIC.'
          : 'Revísalo en ALERTIC y decide si se emite la alerta.',
      nivel: 'naranja',
      tomarPantalla: 'false',
      privado: 'false',
    };
    const android = { priority: 'high' as const, ttl: '1800s' };

    const sends = (['administrador', 'docente'] as const).map((role) =>
      this.fcm!
        .sendToTopic(TOPIC_BY_ROLE[role], { data, android })
        .catch((error: unknown) => {
          this.log.error({ err: error, role }, 'no se pudo avisar del aviso de amenaza');
        }),
    );
    await Promise.allSettled(sends);
  }

  /**
   * Avisa a los acudientes de que su hijo confirmó que está a salvo.
   *
   * Solo si el estudiante lo dejó activado (`notify_family`, que viene encendido) y
   * a cada acudiente que no haya apagado este aviso (`notify_child_safe`).
   * Va con `privado`: la pantalla bloqueada dice que hay un aviso, no de quién.
   */
  async notifyGuardiansOfSafe(alertId: string, studentId: string): Promise<void> {
    if (!this.fcm) return;

    const allowed = await this.db
      .prepare('SELECT notify_family FROM person_settings WHERE person_id = ?')
      .get(studentId) as { notify_family: number } | undefined;
    if (allowed && allowed.notify_family === 0) return;

    const rows = await this.db
      .prepare(
        `SELECT d.token, p.full_name AS student_name
           FROM guardianships g
           JOIN device_tokens d ON d.person_id = g.guardian_id
           JOIN people p ON p.id = g.student_id
           LEFT JOIN person_settings s ON s.person_id = g.guardian_id
          WHERE g.student_id = ? AND COALESCE(s.notify_child_safe, 1) = 1`,
      )
      .all(studentId) as unknown as Array<{ token: string; student_name: string }>;
    if (rows.length === 0) return;

    const firstName = rows[0]!.student_name.split(' ')[0] ?? 'Tu hijo';
    const failures = await this.fcm.sendToTokens(
      rows.map((row) => row.token),
      {
        data: {
          tipo: 'hijo_a_salvo',
          alertId,
          titulo: `${firstName} está a salvo`,
          primerPaso: 'Abre ALERTIC para ver dónde está.',
          nivel: 'amarilla',
          tomarPantalla: 'false',
          privado: 'true',
        },
        android: { priority: 'high', ttl: '900s', collapseKey: `alertic-salvo-${studentId}` },
      },
    );
    await this.pruneDeadTokens(failures);
  }

  /**
   * Avisa de un mensaje nuevo en una conversación de soporte.
   *
   * Si escribió la persona, le llega al docente asignado y a coordinación; si
   * respondió el colegio, a la persona. Nunca lleva el texto: dice que hay un
   * mensaje y el nombre de pila de quien lo escribió, con `privado` para que la
   * pantalla bloqueada no lo muestre.
   */
  async notifyChatMessage(
    threadId: string,
    fromStaff: boolean,
    urgent = false,
    /** Una respuesta automática: lleva su propio título y línea (no hay texto de una persona). */
    auto?: { title: string; line: string },
  ): Promise<void> {
    if (!this.fcm) return;

    try {
      const thread = await this.db
        .prepare(
          `SELECT t.person_id, t.assigned_to, p.full_name
             FROM support_threads t JOIN people p ON p.id = t.person_id WHERE t.id = ?`,
        )
        .get(threadId) as { person_id: string; assigned_to: string | null; full_name: string } | undefined;
      if (!thread) return;

      const rows = (
        fromStaff
          ? (await this.db
              .prepare('SELECT token FROM device_tokens WHERE person_id = ?')
              .all(thread.person_id))
          : (await this.db
              .prepare(
                `SELECT d.token FROM device_tokens d JOIN people s ON s.id = d.person_id
                  WHERE s.role = 'administrador' OR s.id = ?`,
              )
              .all(thread.assigned_to))
      ) as unknown as Array<{ token: string }>;
      if (rows.length === 0) return;

      const firstName = thread.full_name.split(' ')[0] ?? 'Alguien';
      const failures = await this.fcm.sendToTokens(
        rows.map((row) => row.token),
        {
          data: {
            tipo: 'chat_mensaje',
            threadId,
            titulo:
              auto?.title ??
              (urgent
                ? `${firstName} pide ayuda`
                : fromStaff
                  ? 'Mensaje del colegio'
                  : `Mensaje de ${firstName}`),
            primerPaso:
              auto?.line ?? (urgent ? 'Abre ALERTIC para verlo ahora.' : 'Abre ALERTIC para leerlo.'),
            nivel: urgent ? 'naranja' : 'amarilla',
            tomarPantalla: 'false',
            privado: 'true',
          },
          android: { priority: 'high', ttl: '3600s', collapseKey: `alertic-chat-${threadId}` },
        },
      );
      await this.pruneDeadTokens(failures);
    } catch (error) {
      // Un aviso que no sale no puede tumbar el mensaje: ya quedó guardado.
      this.log.error({ err: error }, 'no se pudo avisar del mensaje de soporte');
    }
  }

  /**
   * Borra los tokens que Firebase reporta como inexistentes.
   *
   * Es la única limpieza que necesita la tabla: cuando alguien desinstala la
   * app, el token queda muerto y se sabe al primer envío.
   */
  private async pruneDeadTokens(failures: readonly FcmFailure[]): Promise<void> {
    const dead = failures.filter((failure) => failure.kind === 'token_muerto');
    if (dead.length === 0) {
      if (failures.length > 0) {
        this.log.warn({ fallos: failures.length }, 'envíos push fallidos');
      }
      return;
    }

    const statement = this.db.prepare('DELETE FROM device_tokens WHERE token = ?');
    for (const failure of dead) {
      await statement.run(failure.token);
    }
    this.log.info({ borrados: dead.length }, 'tokens muertos borrados');
  }

  private logTopicResults(results: readonly PromiseSettledResult<void>[], what: string): void {
    const failed = results.filter((result) => result.status === 'rejected');
    if (failed.length === 0) {
      this.log.info({ temas: results.length }, `push enviado: ${what}`);
      return;
    }
    // Se registra el error pero no se propaga: si Firebase está caído, la
    // alerta ya quedó guardada y viaja por SSE. Una notificación que no sale no
    // puede tumbar la emisión de la alerta.
    this.log.error(
      { err: (failed[0] as PromiseRejectedResult).reason, fallos: failed.length },
      `push no enviado: ${what}`,
    );
  }
}

/** Texto visible para iOS, que no entrega mensajes solo-datos de forma fiable. */
function apnsFor(alert: AlertDto, role: Role): FcmMessage['apns'] {
  const body = alert.instructions[0] ?? alert.scope;
  return {
    headers: { 'apns-priority': '10' },
    payload: {
      aps: {
        alert: { title: alert.title, body },
        sound: alert.level === 'roja' ? 'default' : 'default',
        // Las alertas críticas de iOS necesitan un permiso especial de Apple que
        // se pide por formulario. Mientras no esté, suena como una normal.
        'interruption-level': alert.level === 'roja' && role !== 'acudiente' ? 'critical' : 'time-sensitive',
      },
    },
  };
}
