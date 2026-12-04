import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Database } from '../../db/index.ts';
import { errors } from '../../lib/errors.ts';

/**
 * El grupo de un docente: cuántos tienen la app, cuántos acudientes están
 * vinculados, quién necesita apoyo para evacuar y qué falta por activar. Y la
 * tarea que coordinación le asigna para una emergencia.
 */

const gradeParam = z.object({ grade: z.string().trim().min(1).max(10) });

const taskSchema = z
  .object({
    title: z.string().trim().min(3).max(80),
    detail: z.string().trim().max(120).optional(),
  })
  .strict();

export async function groupRoutes(app: FastifyInstance, db: Database): Promise<void> {
  /** Un docente ve los grupos que dicta o dirige; coordinación, cualquiera. */
  app.get(
    '/groups/:grade/overview',
    { onRequest: [app.requireRole('docente', 'administrador')] },
    async (request) => {
      const { grade } = gradeParam.parse(request.params);
      const session = request.session!;

      if (session.role === 'docente') {
        const teaches = await db
          .prepare(
            `SELECT 1 AS ok FROM teaching_assignments WHERE teacher_id = ? AND grade = ?
             UNION
             SELECT 1 AS ok FROM people WHERE id = ? AND homeroom_group = ?`,
          )
          .get(session.sub, grade, session.sub, grade);
        if (!teaches) throw errors.forbidden('Ese grupo no es tuyo.');
      }

      const students = await db
        .prepare(
          `SELECT p.id, p.full_name, p.classroom, p.meeting_point,
                  (EXISTS (SELECT 1 FROM registration_codes c WHERE c.person_id = p.id AND c.status = 'usado')
                   OR EXISTS (SELECT 1 FROM device_tokens d WHERE d.person_id = p.id))::int AS app_active,
                  EXISTS (SELECT 1 FROM guardianships g WHERE g.student_id = p.id)::int AS has_guardian
             FROM people p WHERE p.role = 'estudiante' AND p.grade = ? ORDER BY p.full_name`,
        )
        .all(grade) as unknown as Array<{
        id: string;
        full_name: string;
        classroom: string | null;
        meeting_point: string | null;
        app_active: number;
        has_guardian: number;
      }>;

      const support = await db
        .prepare(
          `SELECT s.person_id, s.need FROM evacuation_support s
             JOIN people p ON p.id = s.person_id WHERE p.grade = ?`,
        )
        .all(grade) as unknown as Array<{ person_id: string; need: string }>;
      const buddies = await db
        .prepare(
          `SELECT b.person_id, bp.full_name FROM support_buddies b
             JOIN people p ON p.id = b.person_id
             JOIN people bp ON bp.id = b.buddy_id WHERE p.grade = ?`,
        )
        .all(grade) as unknown as Array<{ person_id: string; full_name: string }>;

      const byId = new Map(students.map((s) => [s.id, s]));

      return {
        grade,
        enrolled: students.length,
        classroom: students.find((s) => s.classroom)?.classroom ?? null,
        meetingPoint: students.find((s) => s.meeting_point)?.meeting_point ?? null,
        appActive: students.filter((s) => s.app_active === 1).length,
        guardiansLinked: students.filter((s) => s.has_guardian === 1).length,
        needsSupport: support
          .filter((row) => byId.has(row.person_id))
          .map((row) => ({
            fullName: byId.get(row.person_id)!.full_name,
            need: row.need,
            buddies: buddies.filter((b) => b.person_id === row.person_id).map((b) => b.full_name),
          })),
        pending: students.flatMap((s) => [
          ...(s.app_active === 1 ? [] : [{ fullName: s.full_name, reason: 'sin_app' }]),
          ...(s.has_guardian === 1 ? [] : [{ fullName: s.full_name, reason: 'sin_acudiente' }]),
        ]),
      };
    },
  );

  /**
   * El docente le entrega a coordinación la lista de su grupo.
   *
   * Los números salen de las respuestas guardadas, no del cuerpo de la petición:
   * un celular no puede declarar «32 a salvo» si el servidor tiene 28.
   */
  app.post(
    '/alerts/:id/roster/submit',
    { onRequest: [app.requireRole('docente', 'administrador')] },
    async (request) => {
      const { id } = z.object({ id: z.string().min(1).max(64) }).parse(request.params);
      const { grade } = z.object({ grade: z.string().trim().min(1).max(10) }).strict().parse(request.body);
      const session = request.session!;

      const alert = await db.prepare('SELECT id FROM alerts WHERE id = ?').get(id);
      if (!alert) throw errors.notFound('esa alerta');

      if (session.role === 'docente') {
        const teaches = await db
          .prepare(
            `SELECT 1 AS ok FROM teaching_assignments WHERE teacher_id = ? AND grade = ?
             UNION
             SELECT 1 AS ok FROM people WHERE id = ? AND homeroom_group = ?`,
          )
          .get(session.sub, grade, session.sub, grade);
        if (!teaches) throw errors.forbidden('Ese grupo no es tuyo.');
      }

      const counts = await db
        .prepare(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN r.status = 'a_salvo' THEN 1 ELSE 0 END) AS safe,
                  SUM(CASE WHEN r.status = 'necesita_ayuda' THEN 1 ELSE 0 END) AS need_help,
                  SUM(CASE WHEN r.status = 'a_salvo' AND r.reported_by IS NOT NULL THEN 1 ELSE 0 END) AS by_teacher
             FROM people p
             LEFT JOIN safety_reports r ON r.person_id = p.id AND r.alert_id = ?
            WHERE p.role = 'estudiante' AND p.grade = ?`,
        )
        .get(id, grade) as {
        total: number;
        safe: number | null;
        need_help: number | null;
        by_teacher: number | null;
      };
      const safe = counts.safe ?? 0;
      const needHelp = counts.need_help ?? 0;
      const pending = counts.total - safe - needHelp;

      await db.prepare(
        `INSERT INTO roster_submissions (alert_id, grade, teacher_id, safe, need_help, pending, marked_by_teacher)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (alert_id, grade) DO UPDATE SET teacher_id = excluded.teacher_id,
           safe = excluded.safe, need_help = excluded.need_help, pending = excluded.pending,
           marked_by_teacher = excluded.marked_by_teacher, submitted_at = alertic_now()`,
      ).run(id, grade, session.sub, safe, needHelp, pending, counts.by_teacher ?? 0);

      return { grade, safe, needHelp, pending, markedByTeacher: counts.by_teacher ?? 0 };
    },
  );

  /** Las listas que han entregado los docentes en una alerta. */
  app.get(
    '/alerts/:id/roster-submissions',
    { onRequest: [app.requireRole('administrador')] },
    async (request) => {
      const { id } = z.object({ id: z.string().min(1).max(64) }).parse(request.params);
      const rows = await db
        .prepare(
          `SELECT s.grade, s.safe, s.need_help, s.pending, s.marked_by_teacher, s.submitted_at,
                  t.full_name AS teacher
             FROM roster_submissions s JOIN people t ON t.id = s.teacher_id
            WHERE s.alert_id = ? ORDER BY s.grade`,
        )
        .all(id) as unknown as Array<Record<string, string | number>>;
      return {
        submissions: rows.map((r) => ({
          grade: r.grade,
          teacher: r.teacher,
          safe: r.safe,
          needHelp: r.need_help,
          pending: r.pending,
          markedByTeacher: r.marked_by_teacher,
          submittedAt: `${String(r.submitted_at).replace(' ', 'T')}Z`,
        })),
      };
    },
  );

  /* Coordinación escribe la tarea de cada docente. */
  const admin = { onRequest: [app.requireRole('administrador')] };

  app.put('/community/:id/emergency-task', admin, async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const parsed = taskSchema.safeParse(request.body);
    if (!parsed.success) throw errors.invalidInput('Escribe qué le toca hacer al docente.');

    const person = await db.prepare('SELECT role FROM people WHERE id = ?').get(id) as
      | { role: string }
      | undefined;
    if (!person) throw errors.notFound('esa persona');
    if (person.role !== 'docente') {
      throw errors.invalidInput('La tarea de emergencia es solo para docentes.');
    }

    await db.prepare(
      `INSERT INTO emergency_tasks (person_id, title, detail) VALUES (?, ?, ?)
       ON CONFLICT (person_id) DO UPDATE SET title = excluded.title, detail = excluded.detail,
         updated_at = alertic_now()`,
    ).run(id, parsed.data.title, parsed.data.detail || null);
    return { ok: true };
  });

  app.delete('/community/:id/emergency-task', admin, async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    await db.prepare('DELETE FROM emergency_tasks WHERE person_id = ?').run(id);
    return { ok: true };
  });
}
