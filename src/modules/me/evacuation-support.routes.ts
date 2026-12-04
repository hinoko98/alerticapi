import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Database } from '../../db/index.ts';
import { errors } from '../../lib/errors.ts';

/**
 * Apoyo para evacuar: accesibilidad e inclusión.
 *
 * El estudiante dice qué apoyo necesita y cómo quiere que le llegue la alerta;
 * coordinación le asigna compañeros de apoyo. Lo que dice el estudiante sale de
 * su sesión: nadie lee ni cambia el apoyo de otra persona desde `/me`.
 */

export const SUPPORT_NEEDS = ['movilidad', 'vision', 'audicion', 'temporal'] as const;

const supportSchema = z
  .object({
    need: z.enum(SUPPORT_NEEDS),
    vibrate: z.boolean(),
    flash: z.boolean(),
    readAloud: z.boolean(),
  })
  .strict();

interface SupportRow {
  need: (typeof SUPPORT_NEEDS)[number];
  vibrate: number;
  flash: number;
  read_aloud: number;
}

async function readSupport(db: Database, personId: string) {
  const row = await db
    .prepare('SELECT need, vibrate, flash, read_aloud FROM evacuation_support WHERE person_id = ?')
    .get(personId) as SupportRow | undefined;

  const support = row
    ? {
        need: row.need,
        vibrate: row.vibrate === 1,
        flash: row.flash === 1,
        readAloud: row.read_aloud === 1,
      }
    : null;

  const buddies = await db
    .prepare(
      `SELECT p.full_name, p.grade FROM support_buddies b JOIN people p ON p.id = b.buddy_id
        WHERE b.person_id = ? ORDER BY p.full_name`,
    )
    .all(personId) as unknown as Array<{ full_name: string; grade: string | null }>;

  const teacher = await db
    .prepare('SELECT homeroom_teacher FROM people WHERE id = ?')
    .get(personId) as { homeroom_teacher: string | null } | undefined;

  return {
    support,
    buddies: [
      ...buddies.map((b) => ({
        fullName: b.full_name,
        detail: b.grade ? `Compañero · ${b.grade}` : 'Compañero',
      })),
      ...(teacher?.homeroom_teacher
        ? [{ fullName: teacher.homeroom_teacher, detail: 'Director de grupo' }]
        : []),
    ],
  };
}

export async function evacuationSupportRoutes(app: FastifyInstance, db: Database): Promise<void> {
  const student = { onRequest: [app.requireRole('estudiante')] };
  const admin = { onRequest: [app.requireRole('administrador')] };

  app.get('/me/support', student, async (request) => await readSupport(db, request.session!.sub));

  app.put('/me/support', student, async (request) => {
    const parsed = supportSchema.safeParse(request.body);
    if (!parsed.success) {
      throw errors.invalidInput('Elige qué apoyo necesitas.');
    }
    const input = parsed.data;
    await db.prepare(
      `INSERT INTO evacuation_support (person_id, need, vibrate, flash, read_aloud)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (person_id) DO UPDATE SET need = excluded.need, vibrate = excluded.vibrate,
         flash = excluded.flash, read_aloud = excluded.read_aloud, updated_at = alertic_now()`,
    ).run(request.session!.sub, input.need, input.vibrate ? 1 : 0, input.flash ? 1 : 0, input.readAloud ? 1 : 0);
    return await readSupport(db, request.session!.sub);
  });

  /** Dejar de pedir apoyo. Los compañeros asignados se conservan. */
  app.delete('/me/support', student, async (request) => {
    await db.prepare('DELETE FROM evacuation_support WHERE person_id = ?').run(request.session!.sub);
    return await readSupport(db, request.session!.sub);
  });

  /* Coordinación asigna y quita compañeros de apoyo. */

  const buddySchema = z.object({ buddyId: z.string().uuid() }).strict();
  const idParam = z.object({ id: z.string().uuid() });

  app.post('/community/:id/support-buddies', admin, async (request) => {
    const { id } = idParam.parse(request.params);
    const parsed = buddySchema.safeParse(request.body);
    if (!parsed.success) throw errors.invalidInput('Falta el compañero de apoyo.');

    const people = await db
      .prepare('SELECT id, role FROM people WHERE id IN (?, ?)')
      .all(id, parsed.data.buddyId) as unknown as Array<{ id: string; role: string }>;
    const person = people.find((p) => p.id === id);
    const buddy = people.find((p) => p.id === parsed.data.buddyId);
    if (!person || !buddy) throw errors.notFound('esa persona');
    if (person.role !== 'estudiante') {
      throw errors.invalidInput('Solo un estudiante puede tener compañeros de apoyo.');
    }
    if (id === parsed.data.buddyId) {
      throw errors.invalidInput('Un estudiante no puede ser su propio compañero de apoyo.');
    }
    if (buddy.role !== 'estudiante') {
      throw errors.invalidInput('El compañero de apoyo debe ser un estudiante.');
    }

    await db.prepare('INSERT INTO support_buddies (person_id, buddy_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(
      id,
      parsed.data.buddyId,
    );
    return await readSupport(db, id);
  });

  app.delete('/community/:id/support-buddies/:buddyId', admin, async (request) => {
    const params = z.object({ id: z.string().uuid(), buddyId: z.string().uuid() }).parse(request.params);
    await db.prepare('DELETE FROM support_buddies WHERE person_id = ? AND buddy_id = ?').run(
      params.id,
      params.buddyId,
    );
    return await readSupport(db, params.id);
  });
}
