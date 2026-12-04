import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../../db/index.ts';
import { hazardSchema, type Role } from '../../domain/constants.ts';
import { AppError, errors } from '../../lib/errors.ts';
import { alertBus } from '../alerts/alerts.events.ts';
import type { PushService } from '../push/push.service.ts';

/**
 * Reportes de emergencia de la comunidad.
 *
 * Un estudiante ve humo, o siente que algo no está bien, y lo avisa. **Nunca
 * emite una alerta**: avisa, y un docente o coordinación decide si se convierte
 * en una para 1.248 personas. Un sistema donde cualquier celular pudiera
 * evacuar el colegio se usaría como broma el primer día.
 *
 * Qué ve cada quien:
 * - Quien reporta: solo que su reporte llegó. No ve los de los demás.
 * - Un docente: los de los estudiantes de sus grupos.
 * - Coordinación: todos.
 */

const reportSchema = z.object({
  hazard: hazardSchema,
  // Opcional y corto a propósito: en una emergencia nadie escribe. Es para un
  // «detrás del bloque B» que ayude a encontrarlo, no para un mensaje.
  details: z.string().trim().max(160).optional(),
});

const handleSchema = z.object({
  status: z.enum(['atendido', 'descartado']),
});

/** Cuántos reportes seguidos tolera el sistema de una misma persona. */
const MAX_REPORTS_PER_WINDOW = 4;
const WINDOW_MINUTES = 10;

/** Si ya hay uno igual sin atender de hace menos de esto, no se duplica. */
const DEDUPE_MINUTES = 3;

interface IncidentRow {
  id: string;
  hazard: string;
  details: string | null;
  status: string;
  created_at: string;
  handled_at: string | null;
  reporter_name: string;
  reporter_grade: string | null;
  reporter_role: string;
  handler_name: string | null;
}

export async function incidentRoutes(
  app: FastifyInstance,
  db: Database,
  push: PushService,
): Promise<void> {
  /**
   * Reportar una emergencia.
   *
   * El límite es **por persona y no por IP**: en el colegio todos salen por la
   * misma dirección, así que un límite por IP bloquearía a todos por lo que haga
   * uno. Un celular en el bolsillo que dispara el botón diez veces no puede
   * llenar la bandeja de coordinación.
   */
  app.post(
    '/incidents',
    { onRequest: [app.requireRole('estudiante', 'docente')] },
    async (request, reply) => {
      const parsed = reportSchema.safeParse(request.body);
      if (!parsed.success) {
        throw errors.invalidInput('Escoge qué está pasando para poder avisar.');
      }

      const reporterId = request.session!.sub;
      const { hazard } = parsed.data;
      const details = clean(parsed.data.details);

      // Un doble toque no crea dos reportes: devuelve el que ya está.
      const duplicate = await db
        .prepare(
          `SELECT id, hazard, status, created_at FROM incident_reports
            WHERE reporter_id = ? AND hazard = ? AND status = 'nuevo'
              AND created_at > alertic_now(?)
            ORDER BY created_at DESC LIMIT 1`,
        )
        .get(reporterId, hazard, `-${DEDUPE_MINUTES} minutes`) as
        | { id: string; hazard: string; status: string; created_at: string }
        | undefined;
      if (duplicate) {
        return { incident: ownDto(duplicate), repeated: true };
      }

      const recent = await db
        .prepare(
          `SELECT COUNT(*) AS total FROM incident_reports
            WHERE reporter_id = ? AND created_at > alertic_now(?)`,
        )
        .get(reporterId, `-${WINDOW_MINUTES} minutes`) as { total: number };
      if (recent.total >= MAX_REPORTS_PER_WINDOW) {
        throw new AppError(
          429,
          'demasiados_reportes',
          'Ya enviaste varios reportes y coordinación los está viendo. Si es '
            + 'urgente, avisa a un docente en persona.',
        );
      }

      const id = randomUUID();
      await db.prepare(
        `INSERT INTO incident_reports (id, reporter_id, hazard, details)
         VALUES (?, ?, ?, ?)`,
      ).run(id, reporterId, hazard, details);

      alertBus.emitEvent({ type: 'incidente', incidentId: id });
      request.log.warn({ hazard, role: request.session!.role }, 'reporte de emergencia');

      // El aviso al celular sale sin esperarlo: el reporte ya quedó guardado y ya
      // viaja por el canal en vivo a las pantallas abiertas.
      void push.notifyIncident(id).catch((error: unknown) => {
        request.log.error({ err: error }, 'no se pudo notificar el reporte');
      });

      reply.code(201);
      return {
        incident: ownDto({
          id,
          hazard,
          status: 'nuevo',
          created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
        }),
      };
    },
  );

  /** Los reportes que le tocan a quien pregunta. */
  app.get(
    '/incidents',
    { onRequest: [app.requireRole('docente', 'administrador')] },
    async (request) => {
      const query = z
        .object({ status: z.enum(['abiertos', 'todos']).catch('abiertos') })
        .parse(request.query ?? {});

      const session = request.session!;
      const isAdmin = session.role === 'administrador' ? 1 : 0;

      const rows = await db
        .prepare(
          `SELECT i.id, i.hazard, i.details, i.status, i.created_at, i.handled_at,
                  r.full_name AS reporter_name, r.grade AS reporter_grade,
                  r.role AS reporter_role, h.full_name AS handler_name
             FROM incident_reports i
             JOIN people r ON r.id = i.reporter_id
             LEFT JOIN people h ON h.id = i.handled_by
            WHERE (? = 'todos' OR i.status = 'nuevo')
              AND (
                ? = 1
                OR r.id = ?
                OR r.grade IN (SELECT grade FROM teaching_assignments WHERE teacher_id = ?)
                OR r.grade = (SELECT homeroom_group FROM people WHERE id = ?)
              )
            ORDER BY i.created_at DESC
            LIMIT 50`,
        )
        .all(
          query.status,
          isAdmin,
          session.sub,
          session.sub,
          session.sub,
        ) as unknown as IncidentRow[];

      return { incidents: rows.map(staffDto) };
    },
  );

  /**
   * Da por visto un reporte: atendido, o descartado si no ameritaba nada.
   *
   * Un docente solo resuelve los de sus grupos. Queda quién lo hizo y cuándo.
   */
  app.post(
    '/incidents/:id/handle',
    { onRequest: [app.requireRole('docente', 'administrador')] },
    async (request) => {
      const { id } = z
        .object({ id: z.string().min(1).max(64) })
        .parse(request.params);

      const parsed = handleSchema.safeParse(request.body);
      if (!parsed.success) {
        throw errors.invalidInput('El reporte solo se puede atender o descartar.');
      }

      const row = await db
        .prepare(
          `SELECT i.id, i.status, r.id AS reporter_id, r.grade
             FROM incident_reports i JOIN people r ON r.id = i.reporter_id
            WHERE i.id = ?`,
        )
        .get(id) as
        | { id: string; status: string; reporter_id: string; grade: string | null }
        | undefined;
      if (!row) {
        throw errors.notFound('ese reporte');
      }

      const session = request.session!;
      if (!(await canSee(db, session.role, session.sub, row.reporter_id, row.grade))) {
        throw errors.forbidden('Ese reporte no es de tus grupos.');
      }

      // Ya resuelto: no se pisa quién lo hizo ni cuándo. Es idempotente.
      if (row.status !== 'nuevo') {
        return { ok: true, status: row.status };
      }

      await db.prepare(
        `UPDATE incident_reports
            SET status = ?, handled_by = ?, handled_at = alertic_now()
          WHERE id = ? AND status = 'nuevo'`,
      ).run(parsed.data.status, session.sub, id);

      alertBus.emitEvent({ type: 'incidente', incidentId: id });
      return { ok: true, status: parsed.data.status };
    },
  );
}

/** ¿Esta persona puede ver el reporte de ese estudiante? */
async function canSee(
  db: Database,
  role: Role,
  staffId: string,
  reporterId: string,
  reporterGrade: string | null,
): Promise<boolean> {
  if (role === 'administrador' || reporterId === staffId) {
    return true;
  }
  if (!reporterGrade) {
    return false;
  }
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM teaching_assignments WHERE teacher_id = ? AND grade = ?
       UNION
       SELECT 1 AS ok FROM people WHERE id = ? AND homeroom_group = ?`,
    )
    .get(staffId, reporterGrade, staffId, reporterGrade);
  return Boolean(row);
}

/** Quita caracteres de control: un salto de línea no debe romper una pantalla. */
function clean(value: string | undefined): string | null {
  if (!value) return null;
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
  return text === '' ? null : text;
}

function toIso(value: string): string {
  return value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
}

/** Lo que ve quien reportó: que llegó, nada más. */
function ownDto(row: { id: string; hazard: string; status: string; created_at: string }) {
  return {
    id: row.id,
    hazard: row.hazard,
    status: row.status,
    createdAt: toIso(row.created_at),
  };
}

/** Lo que ve un docente o coordinación. */
function staffDto(row: IncidentRow) {
  return {
    id: row.id,
    hazard: row.hazard,
    details: row.details,
    status: row.status,
    createdAt: toIso(row.created_at),
    handledAt: row.handled_at ? toIso(row.handled_at) : null,
    handledBy: row.handler_name,
    reporter: {
      fullName: row.reporter_name,
      grade: row.reporter_grade,
      role: row.reporter_role,
    },
  };
}
