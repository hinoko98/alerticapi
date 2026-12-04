import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../../db/index.ts';
import { roleSchema } from '../../domain/constants.ts';
import { CODE_EXPIRED_SQL, issueUniqueCode, openCode } from '../../lib/codes.ts';
import { errors } from '../../lib/errors.ts';
import { sortGroups } from '../../lib/groups.ts';
import { shortName } from '../../lib/names.ts';

/**
 * Con quién está vinculada cada persona, para la columna «vinculado con».
 *
 * Un estudiante, con sus acudientes; un acudiente, con sus hijos y el grado de
 * cada uno; un docente, con los grupos que dicta. Una sola pasada por las tablas
 * de vínculos en vez de una consulta por fila: son unos cientos de renglones.
 */
async function relatedPeople(db: Database) {
  const related = new Map<string, string[]>();
  const add = (id: string, text: string) => {
    related.set(id, [...(related.get(id) ?? []), text]);
  };

  const rows = await db
    .prepare(
      `SELECT g.guardian_id, g.student_id,
              pg.full_name AS guardian_name, ps.full_name AS student_name, ps.grade
         FROM guardianships g
         JOIN people pg ON pg.id = g.guardian_id
         JOIN people ps ON ps.id = g.student_id
        ORDER BY ps.full_name, pg.full_name`,
    )
    .all() as unknown as Array<{
    guardian_id: string;
    student_id: string;
    guardian_name: string;
    student_name: string;
    grade: string | null;
  }>;

  for (const row of rows) {
    add(row.student_id, shortName(row.guardian_name));
    add(
      row.guardian_id,
      `${row.student_name.split(' ')[0]}${row.grade ? ` (${row.grade})` : ''}`,
    );
  }

  const groups = new Map<string, string[]>();
  const assignments = await db
    .prepare('SELECT teacher_id, grade FROM teaching_assignments')
    .all() as unknown as Array<{ teacher_id: string; grade: string }>;
  for (const row of assignments) {
    groups.set(row.teacher_id, sortGroups([...(groups.get(row.teacher_id) ?? []), row.grade]));
  }

  return { related, groups };
}

/** Tope de personas por tanda: el hash de cada código bloquea el servidor un instante. */
const MAX_BULK = 600;

/**
 * Comunidad y códigos: la pestaña del panel del colegio.
 *
 * Todo aquí exige rol de docente (coordinación). Es la parte más sensible de la
 * API: quien pueda generar códigos puede registrarse como cualquiera.
 */
export async function communityRoutes(
  app: FastifyInstance,
  db: Database,
  schoolCode: string,
  secret: string,
): Promise<void> {
  /** Listado con filtro por rol y búsqueda por nombre. */
  app.get(
    '/community',
    { onRequest: [app.requireRole('administrador')] },
    async (request) => {
      const query = request.query as Record<string, unknown>;

      const role = roleSchema.optional().catch(undefined).parse(query?.role);
      const search = z
        .string()
        .trim()
        .max(80)
        .catch('')
        .parse(query?.q);
      const limit = z.coerce.number().int().min(1).max(200).catch(50).parse(query?.limit);

      // Consulta parametrizada: el texto que escriba secretaría nunca se
      // concatena dentro del SQL. Se une solo el **último** código de cada
      // persona: una con un código revocado y uno nuevo, y sin esto
      // aparecería dos veces.
      const rows = await db
        .prepare(
          `SELECT p.id, p.full_name, p.role, p.grade, p.document, p.subject,
                  p.homeroom_group, p.password_hash IS NOT NULL AS has_password,
                  c.code_hint, c.code_enc,
                  CASE WHEN ${CODE_EXPIRED_SQL} THEN 'vencido' ELSE c.status END AS code_status
             FROM people p
             LEFT JOIN registration_codes c
                    ON c.id = (SELECT id FROM registration_codes
                                WHERE person_id = p.id ORDER BY seq DESC LIMIT 1)
            WHERE (?::text IS NULL OR p.role = ?)
              AND (? = '' OR p.full_name ILIKE '%' || ? || '%'
                          OR COALESCE(p.document, '') ILIKE '%' || ? || '%')
            ORDER BY p.full_name
            LIMIT ?`,
        )
        .all(role ?? null, role ?? null, search, search, search, limit) as unknown as Array<
        Record<string, unknown>
      >;

      const links = await relatedPeople(db);

      return {
        people: rows.map((row) => {
          const id = row.id as string;
          const isTeacher = row.role === 'docente';
          const usesPassword = isTeacher || row.role === 'administrador';

          return {
            id,
            fullName: row.full_name,
            role: row.role,
            grade: isTeacher
              ? row.homeroom_group
                ? `Dir. ${row.homeroom_group}`
                : null
              : row.grade,
            // Coordinación ve el código mientras está vigente; usado, vencido o
            // revocado ya no sirve y solo queda la pista.
            codeHint: row.code_hint,
            ...(row.code_status === 'pendiente' || row.code_status === 'entregado'
              ? { code: openCode(row.code_enc as string | null, secret) ?? undefined }
              : {}),
            // Quien entra con contraseña no tiene código: su estado es el de la
            // cuenta, no el de un código que no usa.
            codeStatus: usesPassword
              ? row.has_password
                ? 'con_cuenta'
                : 'sin_acceso'
              : (row.code_status ?? 'sin_generar'),
            linkedTo: isTeacher
              ? [row.subject, links.groups.get(id)?.join(', ')].filter(Boolean).join(' · ') || null
              : row.role === 'administrador'
                ? 'Todo el instituto'
                : (links.related.get(id)?.join(', ') ?? null),
          };
        }),
      };
    },
  );

  /** Resumen para el encabezado del panel. */
  app.get(
    '/community/stats',
    { onRequest: [app.requireRole('administrador')] },
    async () => {
      const byRole = await db
        .prepare('SELECT role, COUNT(*) AS total FROM people GROUP BY role')
        .all() as unknown as Array<{ role: string; total: number }>;

      const codes = await db
        .prepare(
          `SELECT
             SUM(CASE WHEN status = 'usado' THEN 1 ELSE 0 END) AS activos,
             SUM(CASE WHEN status IN ('pendiente','entregado') THEN 1 ELSE 0 END) AS pendientes
           FROM registration_codes`,
        )
        .get() as { activos: number | null; pendientes: number | null };

      const total = byRole.reduce((sum, row) => sum + row.total, 0);

      return {
        total,
        byRole: Object.fromEntries(byRole.map((row) => [row.role, row.total])),
        activeCodes: codes.activos ?? 0,
        pendingCodes: codes.pendientes ?? 0,
      };
    },
  );

  /**
   * Genera códigos en bloque: por grupo, por lista de personas o los que faltan.
   *
   * - `grades`: los estudiantes de esos grupos (`["10° A", "10° B"]`). Con
   *   `includeGuardians`, también los acudientes vinculados a ellos.
   * - `personIds`: exactamente esas personas.
   * - Sin ninguno de los dos: todo estudiante y acudiente sin código.
   *
   * Por omisión se emite a quien **no tiene** código o cuyo código ya **venció**
   * (pasó una hora sin usarlo). Con `reissue` también a quien tiene uno vigente
   * sin usar: el anterior se revoca. A quien ya se registró nunca se le toca: reemitirle le cerraría la
   * sesión sin avisarle; para eso está el botón individual.
   *
   * Los códigos en claro se devuelven **una sola vez**, en esta respuesta, para
   * que secretaría los imprima. Después solo queda el hash: ni siquiera desde el
   * panel se pueden volver a ver. Si se pierde la impresión, se genera otro.
   */
  app.post(
    '/community/codes/generate',
    { onRequest: [app.requireRole('administrador')] },
    async (request) => {
      const parsed = z
        .object({
          personIds: z.array(z.string().uuid()).min(1).max(MAX_BULK).optional(),
          grades: z
            .array(z.string().trim().regex(/^(?:[1-9]|1[01])° [A-Z]$/))
            .min(1)
            .max(60)
            .optional(),
          includeGuardians: z.boolean().default(false),
          reissue: z.boolean().default(false),
        })
        .strict()
        .safeParse(request.body ?? {});

      if (!parsed.success) {
        throw errors.invalidInput('Revisa los grupos o la lista de personas.');
      }
      const { personIds, grades, includeGuardians, reissue } = parsed.data;

      interface Target {
        id: string;
        full_name: string;
        role: string;
        grade: string | null;
        last_status: string | null;
        last_expired: number | null;
      }

      // Último código de cada persona: decide si falta, si está sin usar o si ya
      // se registró. Los docentes y el administrador entran con contraseña.
      const base = `SELECT p.id, p.full_name, p.role, p.grade,
                           (SELECT c.status FROM registration_codes c
                             WHERE c.person_id = p.id ORDER BY c.seq DESC LIMIT 1) AS last_status,
                           (SELECT (${CODE_EXPIRED_SQL})::int FROM registration_codes c
                             WHERE c.person_id = p.id ORDER BY c.seq DESC LIMIT 1) AS last_expired
                      FROM people p
                     WHERE p.role IN ('estudiante', 'acudiente')`;

      let candidates: Target[];
      if (personIds) {
        candidates = await db
          .prepare(`${base} AND p.id IN (${personIds.map(() => '?').join(',')})`)
          .all(...personIds) as unknown as Target[];
      } else if (grades) {
        const marks = grades.map(() => '?').join(',');
        candidates = await db
          .prepare(
            `${base} AND (
               (p.role = 'estudiante' AND p.grade IN (${marks}))
               OR (? = 1 AND p.role = 'acudiente' AND p.id IN (
                     SELECT g.guardian_id FROM guardianships g
                       JOIN people s ON s.id = g.student_id
                      WHERE s.grade IN (${marks})))
             )`,
          )
          .all(...grades, includeGuardians ? 1 : 0, ...grades) as unknown as Target[];
      } else {
        candidates = await db.prepare(base).all() as unknown as Target[];
      }

      const registered = candidates.filter((person) => person.last_status === 'usado');
      const targets = candidates
        .filter((person) => person.last_status !== 'usado')
        // Sin código, o con uno que ya venció: a esos siempre se les genera otro.
        .filter((person) => reissue || person.last_status === null || person.last_expired === 1)
        .sort(
          (a, b) =>
            (a.grade ?? '').localeCompare(b.grade ?? '', 'es', { numeric: true }) ||
            a.full_name.localeCompare(b.full_name, 'es'),
        );

      if (targets.length > MAX_BULK) {
        throw errors.invalidInput(
          `Son ${targets.length} personas; el máximo por vez es ${MAX_BULK}. Hazlo por grupos.`,
        );
      }

      const issued: Array<{
        personId: string;
        fullName: string;
        role: string;
        grade: string | null;
        code: string;
      }> = [];

      await db.transaction(async (db) => {
        const revoke = db.prepare(
          `UPDATE registration_codes SET status = 'revocado'
            WHERE person_id = ? AND status <> 'revocado'`,
        );
        const insert = db.prepare(
          `INSERT INTO registration_codes (id, person_id, code_hash, code_hint, code_enc, status)
           VALUES (?, ?, ?, ?, ?, 'pendiente')`,
        );

        for (const person of targets) {
          await revoke.run(person.id);
          const code = await issueUniqueCode(db, schoolCode, secret);
          await insert.run(randomUUID(), person.id, code.hash, code.hint, code.sealed);
          issued.push({
            personId: person.id,
            fullName: person.full_name,
            role: person.role,
            grade: person.grade,
            code: code.code,
          });
        }
      })

      request.log.warn({ count: issued.length }, 'códigos generados');
      return { issued, alreadyRegistered: registered.length };
    },
  );

  /** Revoca un código: se usa cuando alguien pierde el carné. */
  app.post(
    '/community/codes/:id/revoke',
    { onRequest: [app.requireRole('administrador')] },
    async (request) => {
      const parsed = z
        .object({ id: z.string().uuid() })
        .safeParse(request.params);
      if (!parsed.success) {
        throw errors.invalidInput('Identificador inválido.');
      }

      const result = await db
        .prepare(`UPDATE registration_codes SET status = 'revocado' WHERE id = ?`)
        .run(parsed.data.id);

      if (result.changes === 0) {
        throw errors.notFound('ese código');
      }
      return { ok: true };
    },
  );
}
