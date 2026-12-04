import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../../db/index.ts';
import { errors } from '../../lib/errors.ts';

/**
 * Lo propio de cada persona: sus ajustes, su información médica, sus contactos
 * de familia y su historial de avisos.
 *
 * Todo sale de la sesión. Ninguna ruta recibe «de quién» se pide: no hay forma de
 * leer ni cambiar lo de otra persona.
 */

const MAX_CONTACTS = 6;

const settingsSchema = z
  .object({
    criticalAlerts: z.boolean(),
    shareLocation: z.boolean(),
    notifyFamily: z.boolean(),
    notifyChildSafe: z.boolean(),
    // `null` borra lo anotado. Corto a propósito: es para un brigadista, no un historial clínico.
    medicalInfo: z.string().trim().max(500).nullable(),
  })
  .partial()
  .strict();

const contactSchema = z
  .object({
    fullName: z
      .string()
      .trim()
      .min(3)
      .max(80)
      .regex(/^[\p{L}\p{M}][\p{L}\p{M}' .-]*$/u),
    relationship: z
      .string()
      .trim()
      .min(2)
      .max(30)
      .regex(/^[\p{L}][\p{L} ./-]*$/u),
    phone: z.string().trim().regex(/^[0-9+() -]{7,20}$/),
  })
  .strict();

interface SettingsRow {
  critical_alerts: number;
  share_location: number;
  notify_family: number;
  notify_child_safe: number;
  medical_info: string | null;
}

/** `300 ••• 12 34`: reconoce el número sin dejarlo a la vista de quien mire de reojo. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 7) return '••••';
  return `${digits.slice(0, 3)} ••• ${digits.slice(-4, -2)} ${digits.slice(-2)}`;
}

export async function meRoutes(app: FastifyInstance, db: Database): Promise<void> {
  const session = { onRequest: [app.requireSession] };
  const family = { onRequest: [app.requireRole('estudiante', 'acudiente')] };

  /* ------------------------------------------------------------------------ */
  /* Ajustes                                                                  */
  /* ------------------------------------------------------------------------ */

  app.get('/me/settings', session, async (request) => ({
    settings: (await readSettings(db, request.session!.sub)),
  }));

  app.patch('/me/settings', session, async (request) => {
    const parsed = settingsSchema.safeParse(request.body);
    if (!parsed.success) {
      throw errors.invalidInput('Revisa los ajustes que enviaste.');
    }
    const personId = request.session!.sub;
    const data = parsed.data;

    await db.prepare('INSERT INTO person_settings (person_id) VALUES (?) ON CONFLICT DO NOTHING').run(personId);

    if (data.criticalAlerts !== undefined) {
      await db.prepare('UPDATE person_settings SET critical_alerts = ? WHERE person_id = ?').run(
        data.criticalAlerts ? 1 : 0,
        personId,
      );
    }
    if (data.shareLocation !== undefined) {
      await db.prepare('UPDATE person_settings SET share_location = ? WHERE person_id = ?').run(
        data.shareLocation ? 1 : 0,
        personId,
      );
    }
    if (data.notifyFamily !== undefined) {
      await db.prepare('UPDATE person_settings SET notify_family = ? WHERE person_id = ?').run(
        data.notifyFamily ? 1 : 0,
        personId,
      );
    }
    if (data.notifyChildSafe !== undefined) {
      await db.prepare('UPDATE person_settings SET notify_child_safe = ? WHERE person_id = ?').run(
        data.notifyChildSafe ? 1 : 0,
        personId,
      );
    }
    if (data.medicalInfo !== undefined) {
      await db.prepare('UPDATE person_settings SET medical_info = ? WHERE person_id = ?').run(
        data.medicalInfo && data.medicalInfo.length > 0 ? data.medicalInfo : null,
        personId,
      );
    }
    await db.prepare(`UPDATE person_settings SET updated_at = alertic_now() WHERE person_id = ?`).run(
      personId,
    );

    return { settings: (await readSettings(db, personId)) };
  });

  /* ------------------------------------------------------------------------ */
  /* Contactos de familia                                                     */
  /* ------------------------------------------------------------------------ */

  /**
   * Los acudientes que cargó el colegio (no se pueden quitar desde aquí) y los
   * que la persona sumó.
   */
  app.get('/me/contacts', family, async (request) => ({
    contacts: (await listContacts(db, request.session!.sub)),
  }));

  app.post('/me/contacts', family, async (request, reply) => {
    const parsed = contactSchema.safeParse(request.body);
    if (!parsed.success) {
      throw errors.invalidInput('Revisa el nombre, el parentesco y el celular.');
    }
    const personId = request.session!.sub;

    const count = await db
      .prepare('SELECT COUNT(*) AS total FROM family_contacts WHERE person_id = ?')
      .get(personId) as { total: number };
    if (count.total >= MAX_CONTACTS) {
      throw errors.conflict(`Puedes tener hasta ${MAX_CONTACTS} contactos agregados.`);
    }

    await db.prepare(
      'INSERT INTO family_contacts (id, person_id, full_name, relationship, phone) VALUES (?, ?, ?, ?, ?)',
    ).run(
      randomUUID(),
      personId,
      parsed.data.fullName,
      parsed.data.relationship,
      parsed.data.phone,
    );

    reply.code(201);
    return { contacts: (await listContacts(db, personId)) };
  });

  app.delete('/me/contacts/:id', family, async (request) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!params.success) throw errors.invalidInput('Identificador inválido.');

    const result = await db
      .prepare('DELETE FROM family_contacts WHERE id = ? AND person_id = ?')
      .run(params.data.id, request.session!.sub);
    if (result.changes === 0) throw errors.notFound('ese contacto');

    return { contacts: (await listContacts(db, request.session!.sub)) };
  });

  /* ------------------------------------------------------------------------ */
  /* Historial de avisos                                                      */
  /* ------------------------------------------------------------------------ */

  /**
   * «Alertas y avisos»: lo que pasó en el colegio y lo que reportó la persona,
   * junto y en orden. Cada elemento dice de qué tipo es para que la app lo pinte.
   */
  app.get('/me/feed', session, async (request) => {
    const personId = request.session!.sub;

    const alerts = await db
      .prepare(
        `SELECT a.id, a.level, a.hazard, a.title, a.is_drill, a.issued_at, a.ended_at,
                r.status AS my_status, r.reported_at AS my_reported_at
           FROM alerts a
           LEFT JOIN safety_reports r ON r.alert_id = a.id AND r.person_id = ?
          WHERE a.issued_at > alertic_now('-90 days')
          ORDER BY a.issued_at DESC LIMIT 40`,
      )
      .all(personId) as unknown as Array<{
      id: string;
      level: string;
      hazard: string;
      title: string;
      is_drill: number;
      issued_at: string;
      ended_at: string | null;
      my_status: string | null;
      my_reported_at: string | null;
    }>;

    const risks = await db
      .prepare(
        `SELECT id, kind, place, status, created_at FROM risk_reports
          WHERE reporter_id = ? AND created_at > alertic_now('-90 days')
          ORDER BY created_at DESC LIMIT 40`,
      )
      .all(personId) as unknown as Array<{
      id: string;
      kind: string;
      place: string;
      status: string;
      created_at: string;
    }>;

    const iso = (value: string): string => `${value.replace(' ', 'T')}Z`;

    const items = [
      ...alerts.map((row) => ({
        id: row.id,
        kind: row.is_drill === 1 ? 'simulacro' : 'alerta',
        hazard: row.hazard,
        level: row.level,
        title: row.title,
        active: row.ended_at === null,
        at: iso(row.issued_at),
        myStatus: row.my_status,
        mySeconds:
          row.my_status === 'a_salvo' && row.my_reported_at
            ? Math.max(
                0,
                Math.round((Date.parse(iso(row.my_reported_at)) - Date.parse(iso(row.issued_at))) / 1000),
              )
            : null,
      })),
      ...risks.map((row) => ({
        id: row.id,
        kind: 'reporte_riesgo',
        riskKind: row.kind,
        title: row.place,
        status: row.status,
        at: iso(row.created_at),
      })),
    ].sort((a, b) => b.at.localeCompare(a.at));

    return { items };
  });
}

async function readSettings(db: Database, personId: string) {
  const row = await db
    .prepare(
      'SELECT critical_alerts, share_location, notify_family, notify_child_safe, medical_info FROM person_settings WHERE person_id = ?',
    )
    .get(personId) as SettingsRow | undefined;

  return {
    criticalAlerts: (row?.critical_alerts ?? 1) === 1,
    shareLocation: (row?.share_location ?? 1) === 1,
    notifyFamily: (row?.notify_family ?? 1) === 1,
    notifyChildSafe: (row?.notify_child_safe ?? 1) === 1,
    medicalInfo: row?.medical_info ?? null,
  };
}

async function listContacts(db: Database, personId: string) {
  const fromSchool = await db
    .prepare(
      `SELECT g.guardian_id AS id, p.full_name, g.relationship, p.phone
         FROM guardianships g JOIN people p ON p.id = g.guardian_id
        WHERE g.student_id = ? ORDER BY p.full_name`,
    )
    .all(personId) as unknown as Array<{
    id: string;
    full_name: string;
    relationship: string;
    phone: string | null;
  }>;

  const added = await db
    .prepare(
      `SELECT id, full_name, relationship, phone FROM family_contacts
        WHERE person_id = ? ORDER BY created_at`,
    )
    .all(personId) as unknown as Array<{
    id: string;
    full_name: string;
    relationship: string;
    phone: string;
  }>;

  return [
    ...fromSchool.map((row) => ({
      id: row.id,
      fullName: row.full_name,
      relationship: row.relationship,
      maskedPhone: row.phone ? maskPhone(row.phone) : null,
      source: 'colegio' as const,
    })),
    ...added.map((row) => ({
      id: row.id,
      fullName: row.full_name,
      relationship: row.relationship,
      maskedPhone: maskPhone(row.phone),
      source: 'agregado' as const,
    })),
  ];
}
