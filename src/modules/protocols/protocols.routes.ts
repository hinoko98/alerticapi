import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Database } from '../../db/index.ts';
import { hazardSchema } from '../../domain/constants.ts';
import { errors } from '../../lib/errors.ts';

const meetingPointBase = z
  .object({
    name: z.string().trim().min(2).max(60),
    routeHint: z.string().trim().min(2).max(120),
    distanceMeters: z.number().int().min(0).max(5000).default(0),
    walkMinutes: z.number().int().min(0).max(120).default(0),
    // Algunos puntos solo valen para una amenaza (la zona alta, en una inundación).
    onlyFor: hazardSchema.nullable().default(null),
    // Se mandan juntas o ninguna: una latitud sola no ubica nada. `null` las quita.
    latitude: z.number().min(-90).max(90).nullable().default(null),
    longitude: z.number().min(-180).max(180).nullable().default(null),
  })
  .strict();

const meetingPointInput = meetingPointBase.refine((point) => (point.latitude === null) === (point.longitude === null), {
  message: 'La latitud y la longitud van juntas.',
});

const stepsSchema = z.array(z.string().trim().min(3).max(160)).max(8);

const updateSchema = z.object({
  beforeSteps: stepsSchema,
  duringSteps: stepsSchema.min(1),
  afterSteps: stepsSchema,
});

/**
 * Protocolos del colegio.
 *
 * La app los descarga y los guarda: es el contenido que hay que poder leer sin
 * señal. Por eso la respuesta lleva `updatedAt`, para que el celular sepa si lo
 * que tiene guardado sigue vigente sin bajarlo todo otra vez.
 */
export async function protocolRoutes(
  app: FastifyInstance,
  db: Database,
): Promise<void> {
  app.get('/protocols', { onRequest: [app.requireSession] }, async () => {
    const rows = await db
      .prepare('SELECT * FROM protocols ORDER BY hazard')
      .all() as unknown as Array<{
      hazard: string;
      before_steps: string;
      during_steps: string;
      after_steps: string;
      updated_at: string;
    }>;

    return {
      protocols: rows.map((row) => ({
        hazard: row.hazard,
        beforeSteps: JSON.parse(row.before_steps) as string[],
        duringSteps: JSON.parse(row.during_steps) as string[],
        afterSteps: JSON.parse(row.after_steps) as string[],
        updatedAt: row.updated_at,
      })),
    };
  });

  /** Puntos de encuentro del plan de evacuación. */
  app.get('/meeting-points', { onRequest: [app.requireSession] }, async () => {
    const rows = await db.prepare('SELECT * FROM meeting_points ORDER BY code').all() as unknown as Array<{
      code: string;
      name: string;
      route_hint: string;
      distance_meters: number;
      walk_minutes: number;
      only_for_hazard: string | null;
      latitude: number | null;
      longitude: number | null;
    }>;

    return {
      meetingPoints: rows.map((row) => ({
        code: row.code,
        name: row.name,
        routeHint: row.route_hint,
        distanceMeters: row.distance_meters,
        walkMinutes: row.walk_minutes,
        onlyFor: row.only_for_hazard,
        latitude: row.latitude,
        longitude: row.longitude,
      })),
    };
  });


  /**
   * Crear, cambiar y quitar puntos de encuentro (coordinación).
   *
   * El código lo pone el servidor (`P1`, `P2`…): lo ven los estudiantes y va en
   * las alertas, y dejarlo escribir a mano daría `p1`, `P 1` y `P1` como tres
   * puntos distintos.
   */
  app.post(
    '/meeting-points',
    { onRequest: [app.requireRole('administrador')] },
    async (request, reply) => {
      const parsed = meetingPointInput.safeParse(request.body);
      if (!parsed.success) {
        throw errors.invalidInput('Revisa el nombre y cómo llegar al punto de encuentro.');
      }
      const input = parsed.data;

      // También cuentan los que ya salieron en alertas pasadas: reusar el `P2` de un
      // punto eliminado haría que el historial dijera «fueron a P2» y señalara un
      // lugar distinto del que era.
      const taken = (
        await db
          .prepare(
            `SELECT code FROM meeting_points
             UNION SELECT meeting_point FROM alerts WHERE meeting_point IS NOT NULL`,
          )
          .all() as unknown as Array<{ code: string }>
      ).map((row) => Number(row.code.slice(1)));
      const code = `P${Math.max(0, ...taken.filter(Number.isFinite)) + 1}`;

      await db.prepare(
        `INSERT INTO meeting_points
           (code, name, route_hint, distance_meters, walk_minutes, only_for_hazard,
            latitude, longitude)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        code,
        input.name,
        input.routeHint,
        input.distanceMeters,
        input.walkMinutes,
        input.onlyFor,
        input.latitude,
        input.longitude,
      );

      reply.code(201);
      return { code };
    },
  );

  app.patch(
    '/meeting-points/:code',
    { onRequest: [app.requireRole('administrador')] },
    async (request) => {
      const code = parseCode(request.params);
      const parsed = meetingPointBase.partial().safeParse(request.body);
      if (!parsed.success || Object.keys(parsed.data).length === 0) {
        throw errors.invalidInput('Revisa los datos del punto de encuentro.');
      }
      const input = parsed.data;

      const current = await db.prepare('SELECT * FROM meeting_points WHERE code = ?').get(code) as
        | Record<string, unknown>
        | undefined;
      if (!current) {
        throw errors.notFound('ese punto de encuentro');
      }

      // Las coordenadas se cambian juntas: o las dos, o ninguna.
      if ((input.latitude === undefined) !== (input.longitude === undefined)) {
        throw errors.invalidInput('La latitud y la longitud van juntas.');
      }
      const latitude =
        input.latitude !== undefined ? input.latitude : (current.latitude as number | null);
      const longitude =
        input.longitude !== undefined ? input.longitude : (current.longitude as number | null);

      await db.prepare(
        `UPDATE meeting_points
            SET name = ?, route_hint = ?, distance_meters = ?, walk_minutes = ?,
                only_for_hazard = ?, latitude = ?, longitude = ?
          WHERE code = ?`,
      ).run(
        input.name ?? (current.name as string),
        input.routeHint ?? (current.route_hint as string),
        input.distanceMeters ?? (current.distance_meters as number),
        input.walkMinutes ?? (current.walk_minutes as number),
        input.onlyFor !== undefined ? input.onlyFor : (current.only_for_hazard as string | null),
        latitude,
        longitude,
        code,
      );
      return { ok: true };
    },
  );

  app.delete(
    '/meeting-points/:code',
    { onRequest: [app.requireRole('administrador')] },
    async (request) => {
      const code = parseCode(request.params);

      const inUse = await db
        .prepare(`SELECT COUNT(*) AS total FROM people WHERE meeting_point = ?`)
        .get(code) as { total: number };
      if (inUse.total > 0) {
        throw errors.conflict(
          `${inUse.total} estudiante(s) están asignados a ese punto. Cámbialos de punto primero.`,
        );
      }

      const general = await db
        .prepare(
          `SELECT COUNT(*) AS total FROM meeting_points
            WHERE only_for_hazard IS NULL AND code <> ?`,
        )
        .get(code) as { total: number };
      if (general.total === 0) {
        throw errors.conflict(
          'Tiene que quedar al menos un punto de encuentro general: una alerta '
            + 'roja necesita decir a dónde ir.',
        );
      }

      const result = await db.prepare('DELETE FROM meeting_points WHERE code = ?').run(code);
      if (result.changes === 0) {
        throw errors.notFound('ese punto de encuentro');
      }
      return { ok: true };
    },
  );

  /** Coordinación actualiza un protocolo desde el panel. */
  app.put(
    '/protocols/:hazard',
    { onRequest: [app.requireRole('administrador')] },
    async (request) => {
      const hazard = hazardSchema.safeParse(
        (request.params as Record<string, unknown>)?.hazard,
      );
      if (!hazard.success) {
        throw errors.notFound('esa amenaza');
      }

      const parsed = updateSchema.safeParse(request.body);
      if (!parsed.success) {
        throw errors.invalidInput(
          parsed.error.issues[0]?.message ?? 'El protocolo viene incompleto.',
        );
      }

      await db.prepare(
        `INSERT INTO protocols (hazard, before_steps, during_steps, after_steps, updated_at)
         VALUES (?, ?, ?, ?, alertic_now())
         ON CONFLICT (hazard) DO UPDATE SET
           before_steps = excluded.before_steps,
           during_steps = excluded.during_steps,
           after_steps = excluded.after_steps,
           updated_at = alertic_now()`,
      ).run(
        hazard.data,
        JSON.stringify(parsed.data.beforeSteps),
        JSON.stringify(parsed.data.duringSteps),
        JSON.stringify(parsed.data.afterSteps),
      );

      return { ok: true };
    },
  );
}

function parseCode(params: unknown): string {
  const parsed = z.object({ code: z.string().regex(/^P[0-9]{1,3}$/) }).safeParse(params);
  if (!parsed.success) {
    throw errors.invalidInput('Código de punto de encuentro inválido.');
  }
  return parsed.data.code;
}
