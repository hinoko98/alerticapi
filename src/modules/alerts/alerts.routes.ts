import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../../db/index.ts';
import {
  alertLevelSchema,
  hazardSchema,
  reportedLocationSchema,
  safetyStatusSchema,
} from '../../domain/constants.ts';
import { errors } from '../../lib/errors.ts';
import type { PushService } from '../push/push.service.ts';
import { alertBus } from './alerts.events.ts';
import {
  buildBoard,
  buildRoster,
  findActiveAlert,
  findAlertById,
  listHistory,
  toDto,
} from './alerts.repo.ts';

/**
 * Lo que hace falta para emitir una alerta.
 *
 * Los límites de longitud son los mismos que la app impone al recibirla. Si el
 * servidor aceptara un título de 300 caracteres, la app lo rechazaría y la
 * alerta no se vería: más vale frenarlo aquí y decírselo a quien la emite.
 */
const createAlertSchema = z.object({
  level: alertLevelSchema,
  hazard: hazardSchema,
  title: z.string().trim().min(3).max(60),
  scope: z.string().trim().min(3).max(60),
  meetingPoint: z.string().trim().max(10).optional(),
  instructions: z.array(z.string().trim().min(3).max(120)).min(1).max(6),
  coordinatorNote: z.string().trim().max(240).optional(),
  /** Aviso externo que originó la alerta, si vino de una sugerencia. */
  signalId: z.string().min(1).max(128).optional(),
  /** Reporte de la comunidad que originó la alerta, si coordinación lo escaló. */
  incidentId: z.string().min(1).max(64).optional(),
  /** Es un simulacro. */
  drill: z.boolean().optional(),
  /** Simulacro programado que se está realizando. */
  drillId: z.string().uuid().optional(),
});

const reportSchema = z.object({
  status: safetyStatusSchema,
  location: reportedLocationSchema,
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  accuracyMeters: z.number().nonnegative().max(10_000).optional(),
  /** Qué pasa, si pide ayuda. */
  helpKind: z.enum(['herido', 'atrapado', 'otra_persona', 'otra_cosa']).optional(),
  helpDetails: z.string().trim().max(160).optional(),
});

export async function alertRoutes(
  app: FastifyInstance,
  db: Database,
  push: PushService,
): Promise<void> {
  /**
   * A cuánta gente le llega una alerta.
   *
   * Lo muestra la pantalla de emitir, antes de enviar: quien la emite tiene que
   * saber el tamaño de lo que está haciendo. Es el total de la comunidad
   * registrada, no una cifra escrita en la app.
   */
  app.get(
    '/alerts/reach',
    { onRequest: [app.requireRole('docente', 'administrador')] },
    async () => {
      const row = await db.prepare('SELECT COUNT(*) AS total FROM people').get() as {
        total: number;
      };
      return { people: row.total };
    },
  );

  /** Alerta activa, o `null` si el colegio está en calma. */
  app.get('/alerts/active', { onRequest: [app.requireSession] }, async () => {
    const row = await findActiveAlert(db);
    return { alert: row ? (await toDto(db, row)) : null };
  });

  /** Historial, para la pestaña de perfil y para el panel. */
  app.get('/alerts/history', { onRequest: [app.requireSession] }, async (request) => {
    const limit = z.coerce
      .number()
      .int()
      .min(1)
      .max(100)
      .catch(20)
      .parse((request.query as Record<string, unknown>)?.limit);

    return { alerts: await Promise.all((await listHistory(db, limit)).map((row) => toDto(db, row))) };
  });

  /**
   * Emite una alerta. Solo un docente.
   *
   * Un estudiante o un acudiente no pueden llegar aquí aunque modifiquen la
   * app: el rol sale del token que firmó el servidor.
   */
  app.post(
    '/alerts',
    { onRequest: [app.requireRole('docente', 'administrador')] },
    async (request, reply) => {
      const parsed = createAlertSchema.safeParse(request.body);
      if (!parsed.success) {
        throw errors.invalidInput(
          parsed.error.issues[0]?.message ?? 'La alerta viene incompleta.',
        );
      }
      const input = parsed.data;

      // Una alerta roja sin punto de encuentro deja a la gente en el patio sin
      // saber a dónde ir. Si quien la emite no escoge uno, se usa el principal del
      // colegio (el primero que no es solo para una amenaza); si el que escoge no
      // existe, se rechaza en vez de mandar a la gente a un lugar que nadie definió.
      let meetingPoint = input.meetingPoint ?? null;
      if (meetingPoint) {
        const known = await db
          .prepare('SELECT 1 AS found FROM meeting_points WHERE code = ?')
          .get(meetingPoint);
        if (!known) {
          throw errors.invalidInput('Ese punto de encuentro no existe.');
        }
      } else if (input.level === 'roja') {
        const main = await db
          .prepare(
            `SELECT code FROM meeting_points
              WHERE only_for_hazard IS NULL ORDER BY code LIMIT 1`,
          )
          .get() as { code: string } | undefined;
        if (!main) {
          throw errors.invalidInput(
            'Una alerta roja tiene que decir a qué punto de encuentro ir, y el '
              + 'colegio todavía no definió ninguno.',
          );
        }
        meetingPoint = main.code;
      }

      // Dos alertas activas a la vez son dos instrucciones distintas para la
      // misma persona.
      if ((await findActiveAlert(db))) {
        throw errors.conflict(
          'Ya hay una alerta activa. Finalízala antes de emitir otra.',
        );
      }

      // Una alerta que nace de un aviso externo solo sale si el aviso sigue
      // pendiente y, cuando lo escribió una persona, si **otra** ya lo aprobó:
      // es la segunda llave que evita alertas falsas.
      if (input.signalId) {
        const signal = await db
          .prepare(
            `SELECT s.status, r.needs_approval, r.approved_by
               FROM hazard_signals s
               LEFT JOIN hazard_signal_reviews r ON r.signal_id = s.id
              WHERE s.id = ?`,
          )
          .get(input.signalId) as
          | { status: string; needs_approval: number | null; approved_by: string | null }
          | undefined;
        if (!signal) {
          throw errors.notFound('ese aviso');
        }
        if (signal.status !== 'nueva') {
          throw errors.conflict('Ese aviso ya se atendió o se descartó.');
        }
        if (signal.needs_approval === 1 && !signal.approved_by) {
          throw errors.conflict(
            'Este aviso lo escribió una persona y necesita la aprobación de otra '
              + '(coordinación o un docente) antes de enviarse como alerta.',
          );
        }
      }

      const id = randomUUID();
      await db.prepare(
        `INSERT INTO alerts
           (id, level, hazard, title, scope, meeting_point, instructions,
            coordinator_note, issued_by, source, is_drill)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.level,
        input.hazard,
        input.title,
        input.scope,
        meetingPoint,
        JSON.stringify(input.instructions),
        input.coordinatorNote ?? null,
        request.session!.sub,
        input.signalId ? 'sugerida' : 'manual',
        input.drill || input.drillId ? 1 : 0,
      );

      if (input.drillId) {
        await db.prepare(
          `UPDATE drills SET status = 'realizado', alert_id = ? WHERE id = ? AND status = 'programado'`,
        ).run(id, input.drillId);
      }

      if (input.signalId) {
        await db.prepare(
          `UPDATE hazard_signals SET status = 'atendida', alert_id = ? WHERE id = ?`,
        ).run(id, input.signalId);
      }

      // El reporte que motivó la alerta queda enlazado a ella: después se puede
      // responder qué lo originó y quién decidió.
      if (input.incidentId) {
        await db.prepare(
          `UPDATE incident_reports
              SET status = 'escalado', alert_id = ?, handled_by = ?,
                  handled_at = alertic_now()
            WHERE id = ? AND status = 'nuevo'`,
        ).run(id, request.session!.sub, input.incidentId);
        alertBus.emitEvent({ type: 'incidente', incidentId: input.incidentId });
      }

      const dto = await toDto(db, (await findAlertById(db, id))!);

      alertBus.emitEvent({ type: 'alerta_nueva', alertId: id });
      request.log.warn(
        { level: input.level, hazard: input.hazard },
        'alerta emitida',
      );

      /*
       * La notificación sale sin esperarla.
       *
       * Firebase puede tardar o estar caído, y quien emite la alerta no puede
       * quedarse mirando un botón de carga por eso: la alerta ya está guardada y
       * ya salió por el canal SSE a todas las apps abiertas. El push es la capa
       * para el celular que está en el bolsillo, no la principal.
       */
      void push.notifyNewAlert(dto).catch((error: unknown) => {
        request.log.error({ err: error }, 'no se pudo notificar la alerta');
      });

      reply.code(201);
      return { alert: dto };
    },
  );

  /** Finaliza la alerta activa. */
  app.post(
    '/alerts/:id/end',
    { onRequest: [app.requireRole('docente', 'administrador')] },
    async (request) => {
      const { id } = idParam(request.params);
      const alert = await findAlertById(db, id);
      if (!alert) {
        throw errors.notFound('esa alerta');
      }
      if (alert.ended_at) {
        return { alert: (await toDto(db, alert)) };
      }

      await db.prepare(
        `UPDATE alerts SET ended_at = alertic_now() WHERE id = ?`,
      ).run(id);
      alertBus.emitEvent({ type: 'alerta_finalizada', alertId: id });

      const dto = await toDto(db, (await findAlertById(db, id))!);
      void push.notifyAlertEnded(dto).catch((error: unknown) => {
        request.log.error({ err: error }, 'no se pudo notificar el fin de la alerta');
      });

      return { alert: dto };
    },
  );

  /** Acuse de lectura, para amarilla y naranja. */
  app.post(
    '/alerts/:id/ack',
    { onRequest: [app.requireSession] },
    async (request) => {
      const { id } = idParam(request.params);
      if (!(await findAlertById(db, id))) {
        throw errors.notFound('esa alerta');
      }

      await db.prepare(
        `INSERT INTO acknowledgements (alert_id, person_id) VALUES (?, ?)
         ON CONFLICT (alert_id, person_id) DO NOTHING`,
      ).run(id, request.session!.sub);

      return { ok: true };
    },
  );

  /**
   * Cómo le fue a la persona en la evacuación. Se contesta cuando la alerta ya
   * terminó (o poco antes de que termine): por eso no exige que siga activa.
   */
  app.post(
    '/alerts/:id/feedback',
    { onRequest: [app.requireSession] },
    async (request) => {
      const { id } = idParam(request.params);
      const parsed = z.object({ rating: z.enum(['bien', 'regular', 'mal']) }).strict().safeParse(request.body);
      if (!parsed.success) {
        throw errors.invalidInput('Elige cómo te fue: bien, regular o mal.');
      }
      if (!(await findAlertById(db, id))) {
        throw errors.notFound('esa alerta');
      }

      await db.prepare(
        `INSERT INTO evacuation_feedback (alert_id, person_id, rating) VALUES (?, ?, ?)
         ON CONFLICT (alert_id, person_id) DO UPDATE SET rating = excluded.rating,
                                                         created_at = alertic_now()`,
      ).run(id, request.session!.sub, parsed.data.rating);

      return { ok: true };
    },
  );

  /**
   * Reporte de estado durante una alerta roja.
   *
   * Si la persona vuelve a mandar, se reemplaza el anterior: puede haberse
   * equivocado de botón o haber cambiado de sitio, y lo que vale es lo último.
   */
  app.post(
    '/alerts/:id/reports',
    { onRequest: [app.requireSession] },
    async (request) => {
      const { id } = idParam(request.params);
      const parsed = reportSchema.safeParse(request.body);
      if (!parsed.success) {
        throw errors.invalidInput('El reporte viene incompleto.');
      }

      const alert = await findAlertById(db, id);
      if (!alert) {
        throw errors.notFound('esa alerta');
      }
      if (alert.ended_at) {
        throw errors.conflict('Esa alerta ya terminó.');
      }

      const input = parsed.data;
      const personId = request.session!.sub;

      await db.prepare(
        `INSERT INTO safety_reports
           (id, alert_id, person_id, status, location, latitude, longitude, accuracy_m,
            help_kind, help_details)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (alert_id, person_id) DO UPDATE SET
           status = excluded.status,
           location = excluded.location,
           latitude = excluded.latitude,
           longitude = excluded.longitude,
           accuracy_m = excluded.accuracy_m,
           help_kind = excluded.help_kind,
           help_details = excluded.help_details,
           reported_at = alertic_now()`,
      ).run(
        randomUUID(),
        id,
        personId,
        input.status,
        input.location,
        input.latitude ?? null,
        input.longitude ?? null,
        input.accuracyMeters ?? null,
        input.status === 'necesita_ayuda' ? (input.helpKind ?? null) : null,
        input.status === 'necesita_ayuda' ? (input.helpDetails ?? null) : null,
      );

      alertBus.emitEvent({ type: 'reporte', alertId: id, personId });

      // Quien pide ayuda casi nunca puede llamar a su casa. El aviso a sus
      // acudientes sale solo, y va aparte del tablero de coordinación.
      if (input.status === 'necesita_ayuda') {
        void push
          .notifyGuardiansOfHelpRequest(id, personId)
          .catch((error: unknown) => {
            request.log.error({ err: error }, 'no se pudo avisar a los acudientes');
          });
      }

      // Si la persona lo quiere así, sus acudientes se enteran de que está a salvo.
      if (input.status === 'a_salvo') {
        void push.notifyGuardiansOfSafe(id, personId).catch((error: unknown) => {
          request.log.error({ err: error }, 'no se pudo avisar a los acudientes');
        });
      }

      return { ok: true };
    },
  );

  /** Tablero del colegio: conteos en vivo. */
  app.get(
    '/alerts/:id/board',
    { onRequest: [app.requireRole('docente', 'administrador')] },
    async (request) => {
      const { id } = idParam(request.params);
      if (!(await findAlertById(db, id))) {
        throw errors.notFound('esa alerta');
      }
      return await buildBoard(db, id, { includeMedical: request.session!.role === 'administrador' });
    },
  );

  /** Lista de un grupo: lo que ve el docente durante la emergencia. */
  app.get(
    '/alerts/:id/roster',
    { onRequest: [app.requireRole('docente', 'administrador')] },
    async (request) => {
      const { id } = idParam(request.params);
      const grade = z
        .string()
        .trim()
        .min(1)
        .max(10)
        .safeParse((request.query as Record<string, unknown>)?.grade);

      if (!grade.success) {
        throw errors.invalidInput('Falta el grupo.');
      }
      if (!(await findAlertById(db, id))) {
        throw errors.notFound('esa alerta');
      }

      return { students: (await buildRoster(db, id, grade.data)) };
    },
  );

  /**
   * Estado de los hijos, para el acudiente, durante una alerta.
   *
   * Un acudiente solo ve a los estudiantes que el colegio le vinculó. La
   * consulta parte de `guardianships` con su propio id: no hay forma de pedir
   * los datos de un menor ajeno.
   */
  app.get(
    '/alerts/:id/children',
    { onRequest: [app.requireRole('acudiente')] },
    async (request) => {
      const { id } = idParam(request.params);
      if (!(await findAlertById(db, id))) {
        throw errors.notFound('esa alerta');
      }
      return { children: (await listChildren(db, request.session!.sub, id)) };
    },
  );

  /**
   * Los hijos del acudiente, con o sin alerta.
   *
   * Es la que usa la pantalla en calma: quiénes son, en qué grado están y a qué
   * punto de encuentro les toca ir. Con `alertId` agrega el estado de cada uno.
   * Antes solo existía la ruta con alerta, y la app del acudiente no tenía nada
   * que mostrar cuando el colegio estaba tranquilo.
   */
  app.get(
    '/children',
    { onRequest: [app.requireRole('acudiente')] },
    async (request) => {
      const query = z
        .object({ alertId: z.string().min(1).max(64).optional() })
        .safeParse(request.query);
      if (!query.success) {
        throw errors.invalidInput('Identificador de alerta inválido.');
      }

      const alertId = query.data.alertId ?? null;
      if (alertId && !(await findAlertById(db, alertId))) {
        throw errors.notFound('esa alerta');
      }
      return { children: (await listChildren(db, request.session!.sub, alertId)) };
    },
  );

  /**
   * Marca a salvo a un estudiante desde la lista del grupo.
   *
   * Es para el niño que no tiene celular: el docente lo ve en el punto de
   * encuentro y lo registra. Sin esto, la familia y el tablero lo darían por
   * desaparecido hasta que alguien lo encontrara a mano.
   *
   * Tres reglas, todas del servidor:
   * - Un **docente** solo marca a estudiantes de sus propios grupos. Un
   *   administrador, a cualquiera.
   * - **No se pisa un pedido de ayuda.** Si el estudiante pidió ayuda, un toque
   *   accidental en la lista no puede esconderlo del tablero: coordinación
   *   tiene que atenderlo.
   * - Queda registrado **quién** lo marcó (`reported_by`), para poder responder
   *   después de una emergencia quién dijo que ese niño estaba bien.
   */
  app.post(
    '/alerts/:id/roster/:personId/safe',
    { onRequest: [app.requireRole('docente', 'administrador')] },
    async (request) => {
      const params = z
        .object({
          id: z.string().min(1).max(64),
          personId: z.string().min(1).max(64),
        })
        .safeParse(request.params);
      if (!params.success) {
        throw errors.invalidInput('Identificador inválido.');
      }
      const { id, personId } = params.data;

      const alert = await findAlertById(db, id);
      if (!alert) {
        throw errors.notFound('esa alerta');
      }
      if (alert.ended_at) {
        throw errors.conflict('Esa alerta ya terminó.');
      }

      const student = await db
        .prepare(`SELECT id, grade FROM people WHERE id = ? AND role = 'estudiante'`)
        .get(personId) as { id: string; grade: string | null } | undefined;
      if (!student) {
        throw errors.notFound('a ese estudiante');
      }

      const session = request.session!;
      if (session.role === 'docente') {
        const teaches = await db
          .prepare(
            `SELECT 1 AS ok FROM teaching_assignments WHERE teacher_id = ? AND grade = ?
             UNION
             SELECT 1 AS ok FROM people WHERE id = ? AND homeroom_group = ?`,
          )
          .get(session.sub, student.grade, session.sub, student.grade);
        if (!teaches) {
          throw errors.forbidden('Ese estudiante no es de tus grupos.');
        }
      }

      const existing = await db
        .prepare('SELECT status FROM safety_reports WHERE alert_id = ? AND person_id = ?')
        .get(id, personId) as { status: string } | undefined;
      if (existing?.status === 'necesita_ayuda') {
        throw errors.conflict(
          'Esa persona pidió ayuda. Coordinación tiene que atenderla; no se '
            + 'puede marcar a salvo desde la lista.',
        );
      }

      await db.prepare(
        `INSERT INTO safety_reports
           (id, alert_id, person_id, status, location, reported_by)
         VALUES (?, ?, ?, 'a_salvo', 'punto_encuentro', ?)
         ON CONFLICT (alert_id, person_id) DO UPDATE SET
           status = 'a_salvo',
           location = 'punto_encuentro',
           reported_by = excluded.reported_by,
           reported_at = alertic_now()`,
      ).run(randomUUID(), id, personId, session.sub);

      alertBus.emitEvent({ type: 'reporte', alertId: id, personId });
      request.log.info({ role: session.role }, 'estudiante marcado a salvo por la lista');
      return { ok: true };
    },
  );

  /**
   * Flujo de cambios en vivo (SSE).
   *
   * Se eligió SSE sobre WebSocket porque solo hace falta que el servidor
   * empuje: el cliente nunca manda nada por este canal. SSE viaja sobre HTTP
   * normal, se reconecta solo y atraviesa cualquier proxy del colegio.
   *
   * **Cada quien recibe solo lo que le corresponde.** Antes, todos los
   * conectados —incluido cualquier estudiante— recibían el identificador de
   * quien reportaba. Ahora:
   *
   * - La alerta (`estado`) la recibe todo el mundo: es lo que hay que ver.
   * - Los reportes y avisos externos, solo docentes y administradores, y **sin
   *   el identificador de nadie**: es un aviso de «algo cambió, vuelve a pedir
   *   el tablero», no un dato.
   * - Un acudiente recibe `hijo_reporto` únicamente cuando reporta uno de sus
   *   hijos. No se entera de qué hacen los hijos de otros.
   * - Un estudiante no recibe nada de lo anterior.
   */
  app.get('/alerts/stream', { onRequest: [app.requireSession] }, async (request, reply) => {
    const session = request.session!;
    const isStaff = session.role === 'docente' || session.role === 'administrador';

    // Los hijos del acudiente, una sola vez al conectar: preguntarlo por cada
    // reporte sería una consulta por evento por conectado, y durante una alerta
    // roja llegan cientos de reportes por minuto.
    const myChildren =
      session.role === 'acudiente'
        ? new Set(
            (
              await db
                .prepare('SELECT student_id FROM guardianships WHERE guardian_id = ?')
                .all(session.sub) as unknown as Array<{ student_id: string }>
            ).map((row) => row.student_id),
          )
        : new Set<string>();

    // `hijack` le dice a Fastify que la respuesta la maneja este código. Hay que
    // copiar a mano las cabeceras que ya tenía puestas (CORS, seguridad): al
    // escribir directo en el socket no se agregan solas, y el panel web no podría
    // abrir el canal.
    const inherited: Record<string, string | number | string[]> = {};
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) inherited[name] = value;
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      ...inherited,
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let closed = false;
    const send = (data: unknown): void => {
      if (!closed) reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    // Lo primero es el estado actual: quien se conecta a mitad de una alerta
    // tiene que verla, no esperar a la siguiente.
    const active = await findActiveAlert(db);
    send({ type: 'estado', alert: active ? (await toDto(db, active)) : null });

    /*
     * Los reportes se agrupan: durante una alerta roja pueden llegar mil en un
     * minuto, y mandarle mil avisos a cada pantalla de coordinación solo
     * lograría que cada una pida el tablero mil veces. Un aviso cada pocos
     * décimas alcanza para que el número se vea moverse sin ser una avalancha.
     */
    let reportTimer: NodeJS.Timeout | null = null;
    let reportAlertId = '';
    const scheduleReport = (alertId: string): void => {
      reportAlertId = alertId;
      if (reportTimer) return;
      reportTimer = setTimeout(() => {
        reportTimer = null;
        send({ type: 'reporte', alertId: reportAlertId });
      }, REPORT_COALESCE_MS);
    };

    const unsubscribe = alertBus.onEvent(async (event) => {
      switch (event.type) {
        case 'alerta_nueva':
        case 'alerta_actualizada':
        case 'alerta_finalizada': {
          const row = await findActiveAlert(db);
          send({ type: 'estado', alert: row ? (await toDto(db, row)) : null });
          return;
        }
        case 'reporte':
          if (isStaff) {
            scheduleReport(event.alertId);
          } else if (myChildren.has(event.personId)) {
            send({ type: 'hijo_reporto', alertId: event.alertId });
          }
          return;
        case 'aviso_externo':
          if (isStaff) send({ type: 'aviso_externo' });
          return;
        case 'chat':
          // Solo a quien es parte de esa conversación: la persona, el docente
          // asignado y coordinación. No lleva el texto: la app lo pide.
          if (
            session.sub === event.personId ||
            session.sub === event.assignedTo ||
            session.role === 'administrador'
          ) {
            send({ type: 'chat', threadId: event.threadId });
          }
          return;
        case 'riesgo':
          // Coordinación y docentes vuelven a pedir la bandeja; quien reportó se
          // entera de que su reporte cambió de estado.
          if (isStaff) send({ type: 'riesgo' });
          else if (session.sub === event.reporterId) send({ type: 'mi_reporte' });
          return;
        case 'incidente':
          // Sin agrupar: un reporte de incendio no puede esperar. No lleva el
          // contenido ni quién fue: coordinación y docentes vuelven a pedir la
          // bandeja, donde el servidor aplica a cada uno lo que le corresponde.
          if (isStaff) send({ type: 'incidente' });
          return;
      }
    });

    // Latido cada 25 segundos: sin tráfico, los proxies cierran la conexión.
    const heartbeat = setInterval(() => {
      if (!closed) reply.raw.write(': keep-alive\n\n');
    }, 25_000);

    request.raw.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      if (reportTimer) clearTimeout(reportTimer);
      unsubscribe();
    });
  });
}

/** Cada cuánto se avisa a coordinación de que hay reportes nuevos. */
const REPORT_COALESCE_MS = 800;

/** Un hijo tal como lo ve su acudiente. */
interface ChildDto {
  fullName: string;
  /** ¿Ya activó ALERTIC en su celular? Si no, a la familia solo le llegan avisos por el acudiente. */
  appActive: boolean;
  grade: string | null;
  shift: string | null;
  homeroomTeacher: string | null;
  meetingPoint: string | null;
  status: string | null;
  location: string | null;
  reportedAt: string | null;
  note: string | null;
}

/**
 * Los hijos de un acudiente, con su estado si hay una alerta.
 *
 * La consulta **parte de `guardianships`** con el id de la sesión: no existe
 * forma de preguntar por el hijo de otra persona. Sin `alertId`, el estado de
 * cada uno queda en `null`.
 */
async function listChildren(
  db: Database,
  guardianId: string,
  alertId: string | null,
): Promise<ChildDto[]> {
  const rows = await db
    .prepare(
      `SELECT p.full_name, p.grade, p.shift, p.homeroom_teacher, p.meeting_point,
              mp.name AS meeting_point_name,
              (EXISTS (SELECT 1 FROM registration_codes c
                        WHERE c.person_id = p.id AND c.status = 'usado')
               OR EXISTS (SELECT 1 FROM device_tokens d WHERE d.person_id = p.id)) AS app_active,
              r.status, r.location, r.reported_at
         FROM guardianships g
         JOIN people p ON p.id = g.student_id
         LEFT JOIN meeting_points mp ON mp.code = p.meeting_point
         LEFT JOIN safety_reports r
           ON r.person_id = p.id AND r.alert_id = ?
        WHERE g.guardian_id = ?
        ORDER BY p.full_name`,
    )
    .all(alertId, guardianId) as unknown as Array<Record<string, unknown>>;

  return rows.map((row) => {
    const status = (row.status as string | null) ?? null;
    const teacher = (row.homeroom_teacher as string | null) ?? null;
    const code = (row.meeting_point as string | null) ?? null;
    const placeName = (row.meeting_point_name as string | null) ?? null;

    return {
      fullName: row.full_name as string,
      appActive: Number(row.app_active) === 1,
      grade: (row.grade as string | null) ?? null,
      shift: (row.shift as string | null) ?? null,
      homeroomTeacher: teacher,
      meetingPoint: code ? (placeName ? `${code} · ${placeName}` : code) : null,
      status,
      location: (row.location as string | null) ?? null,
      reportedAt: row.reported_at
        ? `${String(row.reported_at).replace(' ', 'T')}Z`
        : null,
      // Durante una alerta, un hijo sin confirmar puede simplemente no tener
      // celular. Decirlo evita que la familia piense lo peor y se venga al
      // colegio en mitad de una evacuación.
      note:
        alertId && !status
          ? teacher
            ? `Aún no confirma. Su director de grupo, ${teacher}, está pasando lista.`
            : 'Aún no confirma. El colegio está pasando lista.'
          : null,
    };
  });
}

function idParam(params: unknown): { id: string } {
  const parsed = z
    .object({ id: z.string().min(1).max(64) })
    .safeParse(params);
  if (!parsed.success) {
    throw errors.invalidInput('Identificador inválido.');
  }
  return parsed.data;
}
