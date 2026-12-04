import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../../db/index.ts';
import { errors } from '../../lib/errors.ts';
import { alertBus } from '../alerts/alerts.events.ts';

/**
 * Reportes de riesgo: una grieta, un cable suelto, una gotera.
 *
 * No son una emergencia (esas van por `/incidents`) sino lo que hay que arreglar
 * antes de que lo sea. Llegan al comité de gestión del riesgo, es decir, a
 * coordinación; un docente ve los de sus estudiantes y los suyos.
 *
 * Quien reporta ve el estado de **sus** reportes, para saber que alguien los leyó.
 */

const KINDS = ['grieta', 'cable', 'agua', 'humo', 'arbol', 'otro'] as const;

const createSchema = z
  .object({
    kind: z.enum(KINDS),
    place: z.string().trim().min(3).max(80),
    details: z.string().trim().max(240).optional(),
  })
  .strict();

const handleSchema = z.object({ status: z.enum(['en_revision', 'atendido', 'descartado']) }).strict();

/** Frena a quien reporta en bucle: seis por diez minutos. */
const MAX_PER_WINDOW = 6;

interface RiskRow {
  id: string;
  number: number;
  kind: string;
  place: string;
  details: string | null;
  status: string;
  created_at: string;
  handled_at: string | null;
  reporter_name: string;
  reporter_role: string;
  reporter_grade: string | null;
  handler_name: string | null;
}

export async function riskRoutes(app: FastifyInstance, db: Database): Promise<void> {
  /** Reportar un riesgo. Cualquier persona con sesión. */
  app.post('/risks', { onRequest: [app.requireSession] }, async (request, reply) => {
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) {
      throw errors.invalidInput('Cuéntanos qué viste y dónde.');
    }
    const personId = request.session!.sub;

    const recent = await db
      .prepare(
        `SELECT COUNT(*) AS total FROM risk_reports
          WHERE reporter_id = ? AND created_at > alertic_now('-10 minutes')`,
      )
      .get(personId) as { total: number };
    if (recent.total >= MAX_PER_WINDOW) {
      throw errors.tooManyAttempts();
    }

    const id = randomUUID();
    await db.prepare(
      `INSERT INTO risk_reports (id, reporter_id, kind, place, details) VALUES (?, ?, ?, ?, ?)`,
    ).run(id, personId, parsed.data.kind, parsed.data.place, parsed.data.details ?? null);

    alertBus.emitEvent({ type: 'riesgo', reportId: id, reporterId: personId });

    const created = await db
      .prepare('SELECT seq AS number, created_at FROM risk_reports WHERE id = ?')
      .get(id) as { number: number; created_at: string };

    reply.code(201);
    return {
      report: {
        id,
        number: created.number,
        status: 'nuevo',
        createdAt: `${created.created_at.replace(' ', 'T')}Z`,
      },
    };
  });

  /** Mis reportes y cómo van. */
  app.get('/risks/mine', { onRequest: [app.requireSession] }, async (request) => {
    const rows = await db
      .prepare(`${SELECT} WHERE r.reporter_id = ? ORDER BY r.created_at DESC LIMIT 50`)
      .all(request.session!.sub) as unknown as RiskRow[];
    return { reports: rows.map((row) => describe(row, false)) };
  });

  /** La bandeja del comité: coordinación ve todo; un docente, lo de sus grupos. */
  app.get(
    '/risks',
    { onRequest: [app.requireRole('docente', 'administrador')] },
    async (request) => {
      const session = request.session!;
      const rows = (
        session.role === 'administrador'
          ? (await db.prepare(`${SELECT} ORDER BY (r.status IN ('nuevo', 'en_revision')) DESC, r.created_at DESC LIMIT 100`).all())
          : (await db
              .prepare(
                `${SELECT}
                  WHERE r.reporter_id = ?
                     OR p.grade IN (
                          SELECT grade FROM teaching_assignments WHERE teacher_id = ?
                          UNION SELECT homeroom_group FROM people WHERE id = ? AND homeroom_group IS NOT NULL)
                  ORDER BY r.created_at DESC LIMIT 100`,
              )
              .all(session.sub, session.sub, session.sub))
      ) as unknown as RiskRow[];

      return { reports: rows.map((row) => describe(row, true)) };
    },
  );

  /** Cambiar el estado de un reporte. Solo coordinación. */
  app.patch('/risks/:id', { onRequest: [app.requireRole('administrador')] }, async (request) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    const parsed = handleSchema.safeParse(request.body);
    if (!params.success || !parsed.success) {
      throw errors.invalidInput('Revisa el estado del reporte.');
    }

    const found = await db
      .prepare('SELECT reporter_id FROM risk_reports WHERE id = ?')
      .get(params.data.id) as { reporter_id: string } | undefined;
    if (!found) throw errors.notFound('ese reporte');

    await db.prepare(
      `UPDATE risk_reports SET status = ?, handled_by = ?, handled_at = alertic_now() WHERE id = ?`,
    ).run(parsed.data.status, request.session!.sub, params.data.id);

    alertBus.emitEvent({ type: 'riesgo', reportId: params.data.id, reporterId: found.reporter_id });
    return { ok: true };
  });
}

const SELECT = `SELECT r.id, r.seq AS number, r.kind, r.place, r.details, r.status, r.created_at, r.handled_at,
                       p.full_name AS reporter_name, p.role AS reporter_role, p.grade AS reporter_grade,
                       h.full_name AS handler_name
                  FROM risk_reports r
                  JOIN people p ON p.id = r.reporter_id
                  LEFT JOIN people h ON h.id = r.handled_by`;

function describe(row: RiskRow, forStaff: boolean) {
  const iso = (value: string): string => `${value.replace(' ', 'T')}Z`;
  return {
    id: row.id,
    // El «n.º 128» que la persona ve y puede decir en secretaría. Sale de la
    // fila, no de un contador aparte: no se repite y nunca cambia.
    number: row.number,
    kind: row.kind,
    place: row.place,
    details: row.details,
    status: row.status,
    createdAt: iso(row.created_at),
    handledAt: row.handled_at ? iso(row.handled_at) : null,
    ...(forStaff
      ? {
          reporter: {
            fullName: row.reporter_name,
            role: row.reporter_role,
            grade: row.reporter_grade,
          },
          handledBy: row.handler_name,
        }
      : {}),
  };
}
