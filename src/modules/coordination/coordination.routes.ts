import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Database } from '../../db/index.ts';
import { errors } from '../../lib/errors.ts';
import { alertBus } from '../alerts/alerts.events.ts';
import { findAlertById, toDto } from '../alerts/alerts.repo.ts';
import type { PushService } from '../push/push.service.ts';

/**
 * Lo que coordinación hace **durante** una alerta, y lo que prepara antes.
 *
 * - Mandar una actualización a todo el colegio («el bloque B ya está
 *   despejado»): queda como la nota de coordinación de la alerta en curso, que
 *   cada celular muestra debajo de las instrucciones.
 * - Asignar a alguien que vaya por quien pidió ayuda, y avisarle.
 * - Leer la tarea de emergencia de un docente y los compañeros de apoyo de un
 *   estudiante, que hasta ahora solo se podían escribir.
 */
export async function coordinationRoutes(
  app: FastifyInstance,
  db: Database,
  push: PushService,
): Promise<void> {
  const admin = { onRequest: [app.requireRole('administrador')] };
  const alertParam = z.object({ id: z.string().min(1).max(64) });
  const personParam = z.object({ id: z.string().uuid() });

  /** Una actualización para todo el colegio, mientras la alerta sigue en curso. */
  app.post('/alerts/:id/note', admin, async (request) => {
    const { id } = alertParam.parse(request.params);
    const parsed = z.object({ note: z.string().trim().min(1).max(240) }).strict().safeParse(request.body);
    if (!parsed.success) throw errors.invalidInput('Escribe la actualización (hasta 240 caracteres).');

    const alert = await findAlertById(db, id);
    if (!alert) throw errors.notFound('esa alerta');
    // Una nota en una alerta terminada no le llega a nadie: la pantalla ya no
    // está abierta. Mejor decirlo que fingir que se envió.
    if (alert.ended_at) throw errors.conflict('Esa alerta ya terminó.');

    await db.prepare('UPDATE alerts SET coordinator_note = ? WHERE id = ?').run(parsed.data.note, id);
    alertBus.emitEvent({ type: 'alerta_actualizada', alertId: id });

    const dto = await toDto(db, (await findAlertById(db, id))!);
    void push.notifyAlertUpdate(dto).catch((error: unknown) => {
      request.log.error({ err: error }, 'no se pudo notificar la actualización');
    });
    return { alert: dto };
  });

  /** Quién puede ir por alguien: docentes activos y coordinación. */
  app.get('/alerts/responders', admin, async () => ({
    responders: (await db
      .prepare(
        `SELECT id, full_name, role FROM people
          WHERE role IN ('docente', 'administrador') AND password_hash IS NOT NULL
          ORDER BY role DESC, full_name`,
      )
      .all() as Array<{ id: string; full_name: string; role: string }>)
      .map((row) => ({ id: row.id, fullName: row.full_name, role: row.role })),
  }));

  /** Coordinación manda a alguien por quien pidió ayuda. */
  app.post('/alerts/:id/help/:personId/assign', admin, async (request) => {
    const { id, personId } = z
      .object({ id: z.string().min(1).max(64), personId: z.string().uuid() })
      .parse(request.params);
    const parsed = z.object({ assigneeId: z.string().uuid() }).strict().safeParse(request.body);
    if (!parsed.success) throw errors.invalidInput('Escoge a quién mandar.');

    const alert = await findAlertById(db, id);
    if (!alert) throw errors.notFound('esa alerta');
    if (alert.ended_at) throw errors.conflict('Esa alerta ya terminó.');

    const help = await db
      .prepare(
        `SELECT p.full_name, p.grade, r.location, r.help_kind
           FROM safety_reports r JOIN people p ON p.id = r.person_id
          WHERE r.alert_id = ? AND r.person_id = ? AND r.status = 'necesita_ayuda'`,
      )
      .get(id, personId) as
      | { full_name: string; grade: string | null; location: string; help_kind: string | null }
      | undefined;
    if (!help) throw errors.conflict('Esa persona no tiene un pedido de ayuda abierto.');

    const assignee = await db
      .prepare(
        `SELECT full_name FROM people
          WHERE id = ? AND role IN ('docente', 'administrador') AND password_hash IS NOT NULL`,
      )
      .get(parsed.data.assigneeId) as { full_name: string } | undefined;
    if (!assignee) throw errors.invalidInput('Solo se puede mandar a un docente o a coordinación.');

    await db.prepare(
      `INSERT INTO help_assignments (alert_id, person_id, assignee_id, assigned_by)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (alert_id, person_id) DO UPDATE SET assignee_id = excluded.assignee_id,
         assigned_by = excluded.assigned_by, assigned_at = alertic_now()`,
    ).run(id, personId, parsed.data.assigneeId, request.session!.sub);

    // Los tableros vuelven a pedir los números: así ven «X va en camino».
    alertBus.emitEvent({ type: 'reporte', alertId: id, personId });
    void push
      .notifyHelpAssigned(id, parsed.data.assigneeId, {
        fullName: help.full_name,
        grade: help.grade,
        location: help.location,
        helpKind: help.help_kind,
      })
      .catch((error: unknown) => {
        request.log.error({ err: error }, 'no se pudo avisar al brigadista');
      });

    return { personId, assigneeId: parsed.data.assigneeId, assignee: assignee.full_name };
  });

  /** A quién se mandó por cada pedido de ayuda de la alerta. */
  app.get('/alerts/:id/help-assignments', admin, async (request) => {
    const { id } = alertParam.parse(request.params);
    const rows = await db
      .prepare(
        `SELECT h.person_id, h.assignee_id, a.full_name AS assignee, h.assigned_at
           FROM help_assignments h JOIN people a ON a.id = h.assignee_id
          WHERE h.alert_id = ?`,
      )
      .all(id) as Array<{ person_id: string; assignee_id: string; assignee: string; assigned_at: string }>;
    return {
      assignments: rows.map((row) => ({
        personId: row.person_id,
        assigneeId: row.assignee_id,
        assignee: row.assignee,
        assignedAt: `${row.assigned_at.replace(' ', 'T')}Z`,
      })),
    };
  });

  /** La tarea de emergencia de un docente, para editarla desde el panel. */
  app.get('/community/:id/emergency-task', admin, async (request) => {
    const { id } = personParam.parse(request.params);
    const row = await db
      .prepare('SELECT title, detail FROM emergency_tasks WHERE person_id = ?')
      .get(id) as { title: string; detail: string | null } | undefined;
    return { task: row ? { title: row.title, detail: row.detail } : null };
  });

  /** Los compañeros que van por un estudiante en una alerta. */
  app.get('/community/:id/support-buddies', admin, async (request) => {
    const { id } = personParam.parse(request.params);
    const need = await db
      .prepare('SELECT need FROM evacuation_support WHERE person_id = ?')
      .get(id) as { need: string } | undefined;
    const buddies = await db
      .prepare(
        `SELECT p.id, p.full_name, p.grade FROM support_buddies b
           JOIN people p ON p.id = b.buddy_id
          WHERE b.person_id = ? ORDER BY p.full_name`,
      )
      .all(id) as Array<{ id: string; full_name: string; grade: string | null }>;
    return {
      need: need?.need ?? null,
      buddies: buddies.map((row) => ({ id: row.id, fullName: row.full_name, grade: row.grade })),
    };
  });
}
