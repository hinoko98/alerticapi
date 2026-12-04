import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../../db/index.ts';
import { hazardSchema } from '../../domain/constants.ts';
import { errors } from '../../lib/errors.ts';

/**
 * Simulacros: programarlos y medir cómo salió cada uno.
 *
 * Un simulacro se **emite como una alerta** (`POST /alerts` con `drill: true`, y
 * `drillId` si estaba programado), así que corre por el mismo camino que una
 * emergencia y se practica lo que de verdad va a pasar. Lo que este módulo agrega
 * es el calendario y los resultados: cuánto tardó cada persona en confirmar que
 * estaba a salvo, y qué porcentaje del colegio lo hizo dentro de la meta.
 */

/** Meta de evacuación: confirmar a salvo dentro de este tiempo. */
const GOAL_SECONDS = 300;

const createSchema = z
  .object({
    hazard: hazardSchema,
    scheduledAt: z.string().datetime(),
    scope: z.string().trim().min(3).max(60).default('Todo el colegio'),
    note: z.string().trim().max(160).optional(),
  })
  .strict();

interface DrillRow {
  id: string;
  hazard: string;
  scheduled_at: string;
  scope: string;
  note: string | null;
  status: string;
  alert_id: string | null;
}

export async function drillRoutes(app: FastifyInstance, db: Database): Promise<void> {
  /**
   * El próximo simulacro, los programados y los ya realizados con su resultado.
   *
   * A cada persona le sale **su** tiempo (el que tardó en confirmar a salvo) y el
   * porcentaje del colegio; a nadie le sale el de otra.
   */
  app.get('/drills', { onRequest: [app.requireSession] }, async (request) => {
    const personId = request.session!.sub;

    const upcoming = await db
      .prepare(
        `SELECT * FROM drills WHERE status = 'programado' AND scheduled_at >= ?
          ORDER BY scheduled_at LIMIT 10`,
      )
      .all(new Date(Date.now() - 6 * 3600_000).toISOString()) as unknown as DrillRow[];

    const done = await db
      .prepare(
        `SELECT a.id AS alert_id, a.hazard, a.issued_at, a.scope, a.ended_at,
                r.reported_at AS my_reported_at, r.status AS my_status
           FROM alerts a
           LEFT JOIN safety_reports r ON r.alert_id = a.id AND r.person_id = ?
          WHERE a.is_drill = 1
          ORDER BY a.issued_at DESC LIMIT 12`,
      )
      .all(personId) as unknown as Array<{
      alert_id: string;
      hazard: string;
      issued_at: string;
      scope: string;
      ended_at: string | null;
      my_reported_at: string | null;
      my_status: string | null;
    }>;

    const iso = (value: string): string => `${value.replace(' ', 'T')}Z`;
    const total = (
      await db.prepare(`SELECT COUNT(*) AS total FROM people WHERE role IN ('estudiante', 'docente')`).get() as {
        total: number;
      }
    ).total;
    const withinGoal = db.prepare(
      `SELECT COUNT(*) AS total FROM safety_reports r JOIN alerts a ON a.id = r.alert_id
        WHERE r.alert_id = ? AND r.status = 'a_salvo'
          AND EXTRACT(EPOCH FROM (r.reported_at::timestamp - a.issued_at::timestamp)) <= ?`,
    );

    const history = await Promise.all(done.map(async (row) => {
      const seconds =
        row.my_status === 'a_salvo' && row.my_reported_at
          ? Math.max(0, Math.round((Date.parse(iso(row.my_reported_at)) - Date.parse(iso(row.issued_at))) / 1000))
          : null;
      const confirmed = (await withinGoal.get(row.alert_id, GOAL_SECONDS) as { total: number }).total;

      return {
        alertId: row.alert_id,
        hazard: row.hazard,
        at: iso(row.issued_at),
        scope: row.scope,
        mySeconds: seconds,
        onTime: seconds === null ? null : seconds <= GOAL_SECONDS,
        schoolPercent: total === 0 ? 0 : Math.round((confirmed / total) * 100),
      };
    }));

    return {
      goalSeconds: GOAL_SECONDS,
      next: upcoming[0] ? describe(upcoming[0]) : null,
      upcoming: upcoming.map(describe),
      history,
    };
  });

  /** Programar un simulacro. */
  app.post('/drills', { onRequest: [app.requireRole('administrador')] }, async (request, reply) => {
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) {
      throw errors.invalidInput('Revisa la amenaza, la fecha y el alcance del simulacro.');
    }
    if (Date.parse(parsed.data.scheduledAt) < Date.now() - 60_000) {
      throw errors.invalidInput('La fecha del simulacro ya pasó.');
    }

    const id = randomUUID();
    await db.prepare(
      `INSERT INTO drills (id, hazard, scheduled_at, scope, note, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      parsed.data.hazard,
      parsed.data.scheduledAt,
      parsed.data.scope,
      parsed.data.note ?? null,
      request.session!.sub,
    );

    reply.code(201);
    return { drill: describe(await db.prepare('SELECT * FROM drills WHERE id = ?').get(id) as unknown as DrillRow) };
  });

  /** Cancelar un simulacro que todavía no se hizo. */
  app.delete('/drills/:id', { onRequest: [app.requireRole('administrador')] }, async (request) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!params.success) throw errors.invalidInput('Identificador inválido.');

    const result = await db
      .prepare(`UPDATE drills SET status = 'cancelado' WHERE id = ? AND status = 'programado'`)
      .run(params.data.id);
    if (result.changes === 0) throw errors.notFound('ese simulacro');
    return { ok: true };
  });
}

function describe(row: DrillRow) {
  return {
    id: row.id,
    hazard: row.hazard,
    scheduledAt: row.scheduled_at,
    scope: row.scope,
    note: row.note,
  };
}
