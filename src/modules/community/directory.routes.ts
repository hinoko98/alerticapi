import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../../db/index.ts';
import type { Role } from '../../domain/constants.ts';
import { CODE_TTL_MINUTES, issueUniqueCode, openCode } from '../../lib/codes.ts';
import { errors } from '../../lib/errors.ts';
import { compareGroups, sortGroups } from '../../lib/groups.ts';
import { shortName } from '../../lib/names.ts';
import {
  emailFingerprint,
  generateTemporaryPassword,
  hashPassword,
  normalizeEmail,
} from '../../lib/passwords.ts';

/**
 * Administración de la comunidad: cambiar de grupo, cambiar docentes, cuentas y
 * credenciales. Todo es de coordinación; ninguna ruta de aquí la usa otro rol.
 *
 * Tres reglas que atraviesan el archivo:
 *
 * 1. **Las credenciales se entregan una sola vez.** Una contraseña temporal o un
 *    código nuevo salen en la respuesta que los crea; después solo existe el
 *    hash. Ni coordinación puede volver a verlos: si se pierden, se generan otros.
 * 2. **Cambiar una credencial cierra las sesiones de esa persona.** Se sube su
 *    `session_version` y se borran los celulares registrados. Restablecer una
 *    contraseña que deja entrar con la vieja no restablece nada.
 * 3. **Nada de `await` ajeno dentro de una transacción.** Dentro se usa el `tx`
 *    que recibe `transaction()`, que es una sola conexión del pool; una consulta
 *    suelta sobre la base podría caer en otra y quedar fuera del `BEGIN`. Lo
 *    lento (el hash de la contraseña) se calcula antes de abrirla.
 */

/** Cómo se escribe un grupo: `10° B`. */
const GROUP_PATTERN = /^(?:[1-9]|1[01])° [A-Z]$/;

const groupSchema = z.string().trim().regex(GROUP_PATTERN);

const nameSchema = z
  .string()
  .trim()
  .min(5)
  .max(120)
  .regex(/^[\p{L}\p{M}][\p{L}\p{M}' .-]*$/u)
  .refine((value) => value.split(/\s+/).length >= 2);

const idSchema = z.string().uuid();
const emailSchema = z.string().trim().min(5).max(160).email();
const subjectSchema = z.string().trim().min(2).max(60);

const phoneSchema = z.string().trim().regex(/^[0-9+() -]{7,20}$/);
const documentSchema = z.string().trim().regex(/^[0-9A-Za-z.-]{4,20}$/);
const meetingPointSchema = z.string().trim().regex(/^P[0-9]{1,3}$/);
const shiftSchema = z.enum(['Mañana', 'Tarde']);
const classroomSchema = z.string().trim().min(1).max(60);

/** Parentesco con el estudiante: `Madre`, `Padre`, `Acudiente`, `Abuela`… */
const relationshipSchema = z
  .string()
  .trim()
  .min(2)
  .max(30)
  .regex(/^[\p{L}][\p{L} ./-]*$/u);

const childLinkSchema = z
  .object({ studentId: idSchema, relationship: relationshipSchema })
  .strict();

const studentPatch = z
  .object({
    fullName: nameSchema,
    grade: groupSchema,
    shift: shiftSchema,
    classroom: classroomSchema,
    document: documentSchema,
    meetingPoint: meetingPointSchema,
  })
  .partial()
  .strict();

const teacherPatch = z
  .object({
    fullName: nameSchema,
    email: emailSchema,
    subject: subjectSchema,
    homeroomGroup: groupSchema.nullable(),
    groups: z.array(groupSchema).max(12),
  })
  .partial()
  .strict();

const guardianPatch = z
  .object({
    fullName: nameSchema,
    phone: phoneSchema,
    document: documentSchema,
    children: z.array(childLinkSchema).max(12),
  })
  .partial()
  .strict();

const newStudentSchema = z
  .object({
    fullName: nameSchema,
    grade: groupSchema,
    shift: shiftSchema.default('Mañana'),
    classroom: classroomSchema.optional(),
    document: documentSchema.optional(),
    meetingPoint: meetingPointSchema.optional(),
  })
  .strict();

/**
 * Una fila de la carga masiva: el estudiante y, si se quiere, su acudiente con su
 * documento. Con el mismo documento de acudiente en varias filas (hermanos), es
 * una sola persona vinculada a todos.
 */
const importRowSchema = newStudentSchema
  .extend({
    guardianName: nameSchema.optional(),
    guardianDocument: documentSchema.optional(),
  })
  .refine((row) => !row.guardianName === !row.guardianDocument, {
    message: 'guardian',
    path: ['guardianName'],
  });

const newGuardianSchema = z
  .object({
    fullName: nameSchema,
    phone: phoneSchema.optional(),
    document: documentSchema.optional(),
    children: z.array(childLinkSchema).max(12).default([]),
  })
  .strict();

const newTeacherSchema = z
  .object({
    fullName: nameSchema,
    email: emailSchema,
    subject: subjectSchema,
    homeroomGroup: groupSchema.nullable().optional(),
    groups: z.array(groupSchema).max(12).default([]),
  })
  .strict();

/** Estudiantes por carga. */
const MAX_IMPORT = 300;

const FIELD_LABELS: Record<string, string> = {
  fullName: 'nombre',
  email: 'correo',
  subject: 'materia',
  homeroomGroup: 'director de grupo',
  groups: 'grupos',
  grade: 'grupo',
  shift: 'jornada',
  classroom: 'salón',
  phone: 'celular',
  document: 'documento',
  children: 'estudiantes vinculados',
  meetingPoint: 'punto de encuentro',
};

/**
 * Dice qué campo está mal, en español.
 *
 * Los mensajes de Zod vienen en inglés y describen el esquema por dentro; a quien
 * está en el panel le sirve más saber cuál casilla corregir.
 */
function badInput(error: z.ZodError) {
  const issue = error.issues[0];
  if (issue?.code === 'unrecognized_keys') {
    return errors.invalidInput('Ese dato no se puede cambiar en este tipo de cuenta.');
  }
  const label = FIELD_LABELS[String(issue?.path[0] ?? '')];
  return errors.invalidInput(
    label ? `Revisa el campo «${label}».` : 'Revisa los datos que enviaste.',
  );
}

interface PersonRow {
  id: string;
  full_name: string;
  role: Role;
  email: string | null;
  has_password: number;
  grade: string | null;
  shift: string | null;
  classroom: string | null;
  subject: string | null;
  homeroom_group: string | null;
  phone: string | null;
  document: string | null;
  meeting_point: string | null;
}

const PERSON_COLUMNS = `id, full_name, role, email, password_hash IS NOT NULL AS has_password,
                        grade, shift, classroom, subject, homeroom_group,
                        phone, document, meeting_point`;

export async function directoryRoutes(
  app: FastifyInstance,
  db: Database,
  schoolCode: string,
  secret: string,
): Promise<void> {
  const admin = { onRequest: [app.requireRole('administrador')] };

  /**
   * Los grupos del colegio, con quién los dirige.
   *
   * Es de donde la app saca las opciones al cambiar a alguien de grupo: así
   * coordinación elige de una lista y no escribe «10°b», «10 B» y «10° B» como
   * tres grupos distintos.
   */
  app.get('/community/groups', admin, async () => ({ groups: (await listGroups(db)) }));

  /** Lo que se puede editar de una persona, con el estado de su acceso. */
  app.get('/community/:id', admin, async (request) => {
    const person = await requirePerson(db, request.params);
    return { person: (await describe(db, person, secret)) };
  });

  /**
   * Cambia datos de una persona.
   *
   * Lo que se acepta depende del rol de **la persona editada**, y se rechaza lo
   * demás (`strict`): mandar `grade` para un docente no se ignora en silencio, se
   * responde con un error. Los administradores no se editan desde aquí.
   */
  app.patch('/community/:id', admin, async (request) => {
    const person = await requireEditable(db, request.params);

    const schema =
      person.role === 'estudiante'
        ? studentPatch
        : person.role === 'docente'
          ? teacherPatch
          : guardianPatch;
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) {
      throw badInput(parsed.error);
    }
    const data = parsed.data as Record<string, unknown>;
    if (Object.keys(data).length === 0) {
      throw errors.invalidInput('No hay nada que cambiar.');
    }

    let replaced: { id: string; fullName: string; group: string } | undefined;

    await db.transaction(async (db) => {
      const affectedGroups = new Set<string | null>();

      if (typeof data.fullName === 'string') {
        await db.prepare('UPDATE people SET full_name = ? WHERE id = ?').run(data.fullName, person.id);
        affectedGroups.add(person.homeroom_group);
      }

      if (person.role === 'estudiante') {
        await applyStudentChanges(db, person, data);
        if (typeof data.grade === 'string') affectedGroups.add(data.grade);
      }

      if (person.role === 'acudiente') {
        await applyGuardianChanges(db, person, data);
      }

      if (person.role === 'docente') {
        if (typeof data.email === 'string') {
          const email = normalizeEmail(data.email);
          await assertEmailFree(db, email, person.id);
          await db.prepare('UPDATE people SET email = ? WHERE id = ?').run(email, person.id);
        }
        if (typeof data.subject === 'string') {
          await db.prepare('UPDATE people SET subject = ? WHERE id = ?').run(data.subject, person.id);
        }

        const homeroom =
          'homeroomGroup' in data ? (data.homeroomGroup as string | null) : person.homeroom_group;
        const groups = (data.groups as string[] | undefined) ?? (await teachingGroups(db, person.id));

        affectedGroups.add(person.homeroom_group);
        replaced = await assignTeacher(db, person.id, { homeroom, groups });
        affectedGroups.add(homeroom);

        // Un docente con acceso y sin ningún grupo abre una app vacía. Quien aún
        // no tiene acceso (dado de baja) sí puede prepararse antes de volver.
        if (person.has_password && !homeroom && groups.length === 0) {
          throw errors.invalidInput(
            'Un docente necesita al menos un grupo. Para quitarle el acceso usa «Dar de baja».',
          );
        }
      }

      await syncHomeroomNames(db, affectedGroups);
    })

    audit(request, 'cuenta_editada', person.id, Object.keys(data));
    return {
      person: (await describe(db, (await requirePerson(db, { id: person.id })), secret)),
      ...(replaced ? { replacedDirector: replaced } : {}),
    };
  });

  /**
   * Da de alta a un estudiante.
   *
   * Nace con su código de un solo uso, que se devuelve **una vez** para imprimirlo
   * en el carné. Sin salón, hereda el del grupo; sin punto de encuentro, el
   * principal del colegio.
   */
  app.post('/community/students', admin, async (request, reply) => {
    const parsed = newStudentSchema.safeParse(request.body);
    if (!parsed.success) {
      throw badInput(parsed.error);
    }
    const data = parsed.data;
    const id = randomUUID();
    let code = '';

    await db.transaction(async (db) => {
      if (data.document) await assertDocumentFree(db, data.document, id);
      const meetingPoint = await resolveMeetingPoint(db, data.meetingPoint);
      const classroom = data.classroom ?? (await inheritedClassroom(db, data.grade, id));

      await db.prepare(
        `INSERT INTO people (id, full_name, role, document, grade, shift, classroom, meeting_point)
         VALUES (?, ?, 'estudiante', ?, ?, ?, ?, ?)`,
      ).run(id, data.fullName, data.document ?? null, data.grade, data.shift, classroom, meetingPoint);

      code = await issueCode(db, id, schoolCode, secret);
      await syncHomeroomNames(db, [data.grade]);
    })

    audit(request, 'estudiante_creado', id, []);
    reply.code(201);
    return { person: (await describe(db, (await requirePerson(db, { id })), secret)), code };
  });

  /**
   * Carga una lista de estudiantes de una vez (el listado del SIMAT o de una hoja
   * de cálculo) y devuelve el código de cada uno.
   *
   * Cada fila puede traer a su acudiente (`guardianName` y `guardianDocument`):
   * se busca por documento y, si no existe, se crea con su propio código.
   *
   * Todo o nada: si una fila está mal, no se crea ninguna y el mensaje dice cuál
   * es, para corregirla y volver a enviar. Una carga a medias deja a coordinación
   * sin saber qué quedó adentro. Los documentos repetidos, dentro de la lista o
   * contra los ya registrados, se rechazan por la misma razón.
   */
  app.post('/community/students/import', admin, async (request, reply) => {
    const parsed = z
      .object({ students: z.array(z.unknown()).min(1).max(MAX_IMPORT) })
      .strict()
      .safeParse(request.body);
    if (!parsed.success) {
      throw errors.invalidInput(`Envía entre 1 y ${MAX_IMPORT} estudiantes por vez.`);
    }

    const rows = parsed.data.students.map((raw, index) => {
      const row = importRowSchema.safeParse(raw);
      if (!row.success) {
        const guardianIssue = row.error.issues.find((issue) => issue.message === 'guardian');
        throw errors.invalidInput(
          guardianIssue
            ? `Fila ${index + 1}: el acudiente necesita nombre y documento.`
            : `Fila ${index + 1}: ${badInput(row.error).message}`,
        );
      }
      return row.data;
    });

    const seen = new Set<string>();
    rows.forEach((row, index) => {
      if (!row.document) return;
      if (seen.has(row.document)) {
        throw errors.invalidInput(
          `Fila ${index + 1}: el documento ${row.document} está repetido en la lista.`,
        );
      }
      seen.add(row.document);
    });

    const created: Array<{
      personId: string;
      fullName: string;
      role: string;
      grade: string;
      code: string;
    }> = [];

    await db.transaction(async (db) => {
      const insert = db.prepare(
        `INSERT INTO people (id, full_name, role, document, grade, shift, classroom, meeting_point)
         VALUES (?, ?, 'estudiante', ?, ?, ?, ?, ?)`,
      );
      const defaultPoint = await resolveMeetingPoint(db, undefined);

      for (const [index, row] of rows.entries()) {
        const id = randomUUID();
        if (row.document) {
          try {
            await assertDocumentFree(db, row.document, id);
          } catch {
            throw errors.invalidInput(
              `Fila ${index + 1}: el documento ${row.document} ya está registrado.`,
            );
          }
        }
        const classroom = row.classroom ?? (await inheritedClassroom(db, row.grade, id));
        await insert.run(
          id,
          row.fullName,
          row.document ?? null,
          row.grade,
          row.shift,
          classroom,
          row.meetingPoint ?? defaultPoint,
        );
        created.push({
          personId: id,
          fullName: row.fullName,
          role: 'estudiante',
          grade: row.grade,
          code: (await issueCode(db, id, schoolCode, secret)),
        });

        if (!row.guardianDocument || !row.guardianName) continue;

        // El acudiente se busca por documento: si ya existe (otro hijo suyo, de
        // esta lista o de antes) se vincula; si no, se crea con su código.
        const known = await db
          .prepare('SELECT id, role FROM people WHERE document = ?')
          .get(row.guardianDocument) as { id: string; role: string } | undefined;

        let guardianId: string;
        if (known) {
          if (known.role !== 'acudiente') {
            throw errors.invalidInput(
              `Fila ${index + 1}: el documento ${row.guardianDocument} ya es de otra persona que no es acudiente.`,
            );
          }
          guardianId = known.id;
        } else {
          guardianId = randomUUID();
          await db.prepare(
            `INSERT INTO people (id, full_name, role, document) VALUES (?, ?, 'acudiente', ?)`,
          ).run(guardianId, row.guardianName, row.guardianDocument);
          created.push({
            personId: guardianId,
            fullName: row.guardianName,
            role: 'acudiente',
            grade: row.grade,
            code: (await issueCode(db, guardianId, schoolCode, secret)),
          });
        }

        await db.prepare(
          `INSERT INTO guardianships (guardian_id, student_id, relationship)
           VALUES (?, ?, 'Acudiente')
           ON CONFLICT DO NOTHING`,
        ).run(guardianId, id);
      }

      await syncHomeroomNames(db, rows.map((row) => row.grade));
    })

    audit(request, 'estudiantes_importados', 'lote', [`${created.length}`]);
    reply.code(201);
    return { created };
  });

  /**
   * Da de alta a un acudiente, con los estudiantes a su cargo.
   *
   * Es el vínculo que decide quién recibe el aviso «tu hijo necesita ayuda»: un
   * acudiente enlazado al estudiante equivocado recibiría la alerta de un menor
   * que no es suyo. Por eso cada vínculo se comprueba contra la matrícula.
   */
  app.post('/community/guardians', admin, async (request, reply) => {
    const parsed = newGuardianSchema.safeParse(request.body);
    if (!parsed.success) {
      throw badInput(parsed.error);
    }
    const data = parsed.data;
    const id = randomUUID();
    let code = '';

    await db.transaction(async (db) => {
      if (data.document) await assertDocumentFree(db, data.document, id);
      await db.prepare(
        `INSERT INTO people (id, full_name, role, document, phone)
         VALUES (?, ?, 'acudiente', ?, ?)`,
      ).run(id, data.fullName, data.document ?? null, data.phone ?? null);

      await replaceChildren(db, id, data.children);
      code = await issueCode(db, id, schoolCode, secret);
    })

    audit(request, 'acudiente_creado', id, []);
    reply.code(201);
    return { person: (await describe(db, (await requirePerson(db, { id })), secret)), code };
  });

  /**
   * Elimina a una persona de la comunidad.
   *
   * Se borra lo suyo —código, celulares, vínculos— y, de un estudiante, también
   * sus respuestas a alertas pasadas. Quien emitió o atendió alertas **no** se
   * puede eliminar: lo que hizo tiene que seguir pudiéndose consultar, y la base
   * de datos lo impide con una llave foránea. A él se le da de baja.
   */
  app.delete('/community/:id', admin, async (request) => {
    const person = await requireEditable(db, request.params);

    try {
      await db.transaction(async (db) => {
        await db.prepare('DELETE FROM people WHERE id = ?').run(person.id);
        await syncHomeroomNames(db, [person.homeroom_group]);
      });
    } catch (error) {
      // 23503: llave foránea (PostgreSQL).
      if ((error as { code?: string }).code === '23503') {
        throw errors.conflict(
          'Tiene historial de alertas o reportes y debe conservarse. Dale de baja '
            + 'en vez de eliminarlo.',
        );
      }
      throw error;
    }

    audit(request, 'persona_eliminada', person.id, [person.role]);
    return { ok: true };
  });

  /**
   * Crea una cuenta de docente.
   *
   * Es la única forma de que un docente nuevo entre: no tiene código. La
   * contraseña la elige el servidor y se devuelve una sola vez.
   */
  app.post('/community/teachers', admin, async (request, reply) => {
    const parsed = newTeacherSchema.safeParse(request.body);
    if (!parsed.success) {
      throw badInput(parsed.error);
    }
    const { fullName, subject, homeroomGroup = null, groups } = parsed.data;
    const email = normalizeEmail(parsed.data.email);

    if (!homeroomGroup && groups.length === 0) {
      throw errors.invalidInput('Elige al menos un grupo para el docente.');
    }

    const temporaryPassword = generateTemporaryPassword();
    // Antes de la transacción: ver la regla 3 de arriba.
    const passwordHash = await hashPassword(temporaryPassword);

    const id = randomUUID();
    let replaced: { id: string; fullName: string; group: string } | undefined;

    await db.transaction(async (db) => {
      await assertEmailFree(db, email, id);
      await db.prepare(
        `INSERT INTO people (id, full_name, role, email, password_hash, subject)
         VALUES (?, ?, 'docente', ?, ?, ?)`,
      ).run(id, fullName, email, passwordHash, subject);

      replaced = await assignTeacher(db, id, { homeroom: homeroomGroup, groups });
      await syncHomeroomNames(db, [homeroomGroup]);
    })

    audit(request, 'docente_creado', id, []);
    reply.code(201);
    return {
      person: (await describe(db, (await requirePerson(db, { id })), secret)),
      temporaryPassword,
      ...(replaced ? { replacedDirector: replaced } : {}),
    };
  });

  /**
   * Restablece la contraseña de un docente.
   *
   * Sirve para quien la olvidó y para quien vuelve después de una baja. Las
   * sesiones abiertas se cierran, y los fallos acumulados se borran: un docente
   * bloqueado por intentos no tiene por qué esperar un cuarto de hora si
   * coordinación acaba de darle una nueva.
   */
  app.post('/community/:id/password', admin, async (request) => {
    const person = await requireEditable(db, request.params);
    if (person.role !== 'docente' || !person.email) {
      throw errors.conflict('Solo los docentes entran con contraseña.');
    }
    if (!person.homeroom_group && (await teachingGroups(db, person.id)).length === 0) {
      throw errors.conflict('Asígnale al menos un grupo antes de darle acceso.');
    }

    const temporaryPassword = generateTemporaryPassword();
    const passwordHash = await hashPassword(temporaryPassword);

    await db.transaction(async (db) => {
      await db.prepare(
        `UPDATE people
            SET password_hash = ?, session_version = session_version + 1
          WHERE id = ?`,
      ).run(passwordHash, person.id);
      await dropDevices(db, person.id);
      await db.prepare('DELETE FROM login_attempts WHERE email_hash = ?').run(
        emailFingerprint(person.email as string),
      );
    })

    audit(request, 'contrasena_restablecida', person.id, []);
    return { temporaryPassword };
  });

  /**
   * Da de baja a un docente: ya no entra, y deja de figurar en los grupos.
   *
   * No se borra la persona: lo que reportó e hizo en alertas anteriores tiene
   * que seguir pudiéndose consultar. Para que vuelva basta con asignarle grupos y
   * restablecerle la contraseña.
   */
  app.post('/community/:id/deactivate', admin, async (request) => {
    const person = await requireEditable(db, request.params);
    if (person.role !== 'docente') {
      throw errors.conflict('Solo se da de baja a docentes. A un estudiante o acudiente se le revoca el código.');
    }

    await db.transaction(async (db) => {
      await db.prepare(
        `UPDATE people
            SET password_hash = NULL, homeroom_group = NULL,
                session_version = session_version + 1
          WHERE id = ?`,
      ).run(person.id);
      await db.prepare('DELETE FROM teaching_assignments WHERE teacher_id = ?').run(person.id);
      await dropDevices(db, person.id);
      await syncHomeroomNames(db, [person.homeroom_group]);
    })

    audit(request, 'docente_dado_de_baja', person.id, []);
    return { person: (await describe(db, (await requirePerson(db, { id: person.id })), secret)) };
  });

  /**
   * Entrega un código nuevo a un estudiante o acudiente.
   *
   * Es para quien no alcanzó a usar el suyo y para quien dejó de usar la app: revoca los códigos
   * anteriores, cierra su sesión y borra su celular registrado, de modo que el
   * teléfono perdido deja de recibir avisos con el nombre de un menor. El código
   * se devuelve una sola vez, para imprimirlo.
   */
  app.post('/community/:id/code', admin, async (request) => {
    const person = await requireEditable(db, request.params);
    if (person.role !== 'estudiante' && person.role !== 'acudiente') {
      throw errors.conflict('Los docentes entran con contraseña, no con código.');
    }

    let code = '';

    await db.transaction(async (db) => {
      await db.prepare(
        `UPDATE registration_codes SET status = 'revocado'
          WHERE person_id = ? AND status <> 'revocado'`,
      ).run(person.id);
      code = await issueCode(db, person.id, schoolCode, secret);
      await db.prepare('UPDATE people SET session_version = session_version + 1 WHERE id = ?').run(
        person.id,
      );
      await dropDevices(db, person.id);
    })

    audit(request, 'codigo_renovado', person.id, []);
    return { code };
  });

  /** Cierra todas las sesiones de una persona, sin cambiarle la credencial. */
  app.post('/community/:id/sign-out', admin, async (request) => {
    const person = await requireEditable(db, request.params);

    await db.transaction(async (db) => {
      await db.prepare('UPDATE people SET session_version = session_version + 1 WHERE id = ?').run(
        person.id,
      );
      await dropDevices(db, person.id);
    })

    audit(request, 'sesiones_cerradas', person.id, []);
    return { ok: true };
  });
}

/* -------------------------------------------------------------------------- */

async function requirePerson(db: Database, params: unknown): Promise<PersonRow> {
  const parsed = z.object({ id: idSchema }).safeParse(params);
  if (!parsed.success) {
    throw errors.invalidInput('Identificador inválido.');
  }
  const row = await db
    .prepare(`SELECT ${PERSON_COLUMNS} FROM people WHERE id = ?`)
    .get(parsed.data.id) as PersonRow | undefined;
  if (!row) {
    throw errors.notFound('a esa persona');
  }
  return row;
}

/** Igual, pero rechaza las cuentas de coordinación: no se tocan desde el panel. */
async function requireEditable(db: Database, params: unknown): Promise<PersonRow> {
  const person = await requirePerson(db, params);
  if (person.role === 'administrador') {
    throw errors.forbidden('Las cuentas de coordinación no se administran desde aquí.');
  }
  return person;
}

async function assertEmailFree(db: Database, email: string, exceptId: string): Promise<void> {
  const taken = await db
    .prepare('SELECT 1 AS taken FROM people WHERE email = ? AND id <> ?')
    .get(email, exceptId);
  if (taken) {
    throw errors.conflict('Ese correo ya lo usa otra cuenta.');
  }
}

async function assertDocumentFree(db: Database, document: string, exceptId: string): Promise<void> {
  const taken = await db
    .prepare('SELECT 1 AS taken FROM people WHERE document = ? AND id <> ?')
    .get(document, exceptId);
  if (taken) {
    throw errors.conflict('Ese documento ya está registrado en otra persona.');
  }
}

/** El punto que se pidió (si existe) o el principal del colegio. */
async function resolveMeetingPoint(db: Database, requested: string | undefined): Promise<string | null> {
  if (requested) {
    const known = await db.prepare('SELECT 1 AS found FROM meeting_points WHERE code = ?').get(requested);
    if (!known) {
      throw errors.invalidInput('Ese punto de encuentro no existe.');
    }
    return requested;
  }
  const main = await db
    .prepare(`SELECT code FROM meeting_points WHERE only_for_hazard IS NULL ORDER BY code LIMIT 1`)
    .get() as { code: string } | undefined;
  return main?.code ?? null;
}

/** El salón del grupo, si alguien ya lo tiene: nunca el de otro grupo. */
async function inheritedClassroom(db: Database, grade: string, exceptId: string): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT MIN(classroom) AS classroom FROM people
        WHERE role = 'estudiante' AND grade = ? AND id <> ? AND classroom IS NOT NULL`,
    )
    .get(grade, exceptId) as { classroom: string | null };
  return row.classroom;
}

/**
 * Emite un código de registro nuevo y lo devuelve en claro. Solo queda el hash.
 * Quien llama decide si antes revoca los anteriores y abre la transacción.
 */
async function issueCode(db: Database, personId: string, schoolCode: string, secret: string): Promise<string> {
  const issued = await issueUniqueCode(db, schoolCode, secret);
  await db.prepare(
    `INSERT INTO registration_codes (id, person_id, code_hash, code_hint, code_enc, status)
     VALUES (?, ?, ?, ?, ?, 'pendiente')`,
  ).run(randomUUID(), personId, issued.hash, issued.hint, issued.sealed);
  return issued.code;
}

/**
 * Deja a un acudiente vinculado exactamente a estos estudiantes.
 *
 * Cada vínculo se comprueba contra la matrícula: tiene que ser un **estudiante**
 * que exista. Un acudiente enlazado al equivocado recibiría los avisos de un menor
 * que no es suyo.
 */
async function replaceChildren(
  db: Database,
  guardianId: string,
  children: Array<{ studentId: string; relationship: string }>,
): Promise<void> {
  const unique = new Map(children.map((child) => [child.studentId, child.relationship]));
  const exists = db.prepare(`SELECT 1 AS found FROM people WHERE id = ? AND role = 'estudiante'`);

  for (const studentId of unique.keys()) {
    if (!(await exists.get(studentId))) {
      throw errors.invalidInput('Uno de los estudiantes vinculados no existe.');
    }
  }

  await db.prepare('DELETE FROM guardianships WHERE guardian_id = ?').run(guardianId);
  const insert = db.prepare(
    'INSERT INTO guardianships (guardian_id, student_id, relationship) VALUES (?, ?, ?)',
  );
  for (const [studentId, relationship] of unique) {
    await insert.run(guardianId, studentId, relationship);
  }
}

async function applyGuardianChanges(
  db: Database,
  guardian: PersonRow,
  data: Record<string, unknown>,
): Promise<void> {
  if (typeof data.phone === 'string') {
    await db.prepare('UPDATE people SET phone = ? WHERE id = ?').run(data.phone, guardian.id);
  }
  if (typeof data.document === 'string') {
    await assertDocumentFree(db, data.document, guardian.id);
    await db.prepare('UPDATE people SET document = ? WHERE id = ?').run(data.document, guardian.id);
  }
  if (Array.isArray(data.children)) {
    await replaceChildren(
      db,
      guardian.id,
      data.children as Array<{ studentId: string; relationship: string }>,
    );
  }
}

async function teachingGroups(db: Database, teacherId: string): Promise<string[]> {
  return sortGroups(
    (
      await db
        .prepare('SELECT grade FROM teaching_assignments WHERE teacher_id = ?')
        .all(teacherId) as unknown as Array<{ grade: string }>
    ).map((row) => row.grade),
  );
}

/**
 * Deja a un docente con el grupo que dirige y los que dicta.
 *
 * - Un grupo tiene **un solo director**. Si el docente toma uno que ya dirigía
 *   otra persona, esa deja de dirigirlo y se devuelve quién era, para que el
 *   panel lo diga. Rechazarlo obligaría a quitárselo primero a la otra persona,
 *   y por un momento el grupo se quedaría sin nadie que responda por él.
 * - El director **siempre dicta en su grupo**: si no está en la lista, se agrega.
 */
async function assignTeacher(
  db: Database,
  teacherId: string,
  next: { homeroom: string | null; groups: string[] },
): Promise<{ id: string; fullName: string; group: string } | undefined> {
  let replaced: { id: string; fullName: string; group: string } | undefined;

  if (next.homeroom) {
    const previous = await db
      .prepare(
        `SELECT id, full_name FROM people
          WHERE role = 'docente' AND homeroom_group = ? AND id <> ?`,
      )
      .get(next.homeroom, teacherId) as { id: string; full_name: string } | undefined;
    if (previous) {
      await db.prepare('UPDATE people SET homeroom_group = NULL WHERE id = ?').run(previous.id);
      replaced = { id: previous.id, fullName: previous.full_name, group: next.homeroom };
    }
  }

  await db.prepare('UPDATE people SET homeroom_group = ? WHERE id = ?').run(next.homeroom, teacherId);

  const groups = new Set(next.groups);
  if (next.homeroom) {
    groups.add(next.homeroom);
  }
  await db.prepare('DELETE FROM teaching_assignments WHERE teacher_id = ?').run(teacherId);
  const insert = db.prepare('INSERT INTO teaching_assignments (teacher_id, grade) VALUES (?, ?)');
  for (const grade of groups) {
    await insert.run(teacherId, grade);
  }

  return replaced;
}

async function applyStudentChanges(
  db: Database,
  student: PersonRow,
  data: Record<string, unknown>,
): Promise<void> {
  if (typeof data.shift === 'string') {
    await db.prepare('UPDATE people SET shift = ? WHERE id = ?').run(data.shift, student.id);
  }
  if (typeof data.document === 'string') {
    await assertDocumentFree(db, data.document, student.id);
    await db.prepare('UPDATE people SET document = ? WHERE id = ?').run(data.document, student.id);
  }
  if (typeof data.meetingPoint === 'string') {
    await db.prepare('UPDATE people SET meeting_point = ? WHERE id = ?').run(
      (await resolveMeetingPoint(db, data.meetingPoint)),
      student.id,
    );
  }

  if (typeof data.grade === 'string' && data.grade !== student.grade) {
    await db.prepare('UPDATE people SET grade = ? WHERE id = ?').run(data.grade, student.id);

    // Si no le dieron salón, hereda el del grupo al que llega. Conservar el del
    // grupo anterior sería mandarlo, en una evacuación, a un salón que ya no es
    // el suyo.
    if (typeof data.classroom !== 'string') {
      const inherited = await db
        .prepare(
          `SELECT MIN(classroom) AS classroom FROM people
            WHERE role = 'estudiante' AND grade = ? AND id <> ? AND classroom IS NOT NULL`,
        )
        .get(data.grade, student.id) as { classroom: string | null };
      await db.prepare('UPDATE people SET classroom = ? WHERE id = ?').run(
        inherited.classroom,
        student.id,
      );
    }
  }

  if (typeof data.classroom === 'string') {
    await db.prepare('UPDATE people SET classroom = ? WHERE id = ?').run(data.classroom, student.id);
  }
}

/**
 * Pone al día el «director de grupo» que ven los estudiantes de esos grupos.
 *
 * Es un texto guardado en cada estudiante. La fuente de verdad es el docente que
 * tiene `homeroom_group`; esto lo copia para que la app no tenga que cruzar
 * tablas, y se llama siempre que algo pueda haberlo cambiado.
 */
async function syncHomeroomNames(db: Database, groups: Iterable<string | null | undefined>): Promise<void> {
  const director = db.prepare(
    `SELECT full_name FROM people WHERE role = 'docente' AND homeroom_group = ?`,
  );
  const update = db.prepare(
    `UPDATE people SET homeroom_teacher = ? WHERE role = 'estudiante' AND grade = ?`,
  );

  for (const group of new Set(groups)) {
    if (!group) continue;
    const row = await director.get(group) as { full_name: string } | undefined;
    await update.run(row ? shortName(row.full_name) : null, group);
  }
}

/** Un celular perdido no debe seguir recibiendo avisos con el nombre de un menor. */
async function dropDevices(db: Database, personId: string): Promise<void> {
  await db.prepare('DELETE FROM device_tokens WHERE person_id = ?').run(personId);
}

/**
 * Queda registro de quién hizo qué, **sin datos personales**: identificadores y
 * nombres de campos, nunca nombres, correos ni credenciales.
 */
function audit(request: FastifyRequest, action: string, targetId: string, fields: string[]): void {
  request.log.warn({ actor: request.session!.sub, target: targetId, fields }, action);
}

/* -------------------------------------------------------------------------- */

export async function describe(db: Database, person: PersonRow, secret: string) {
  const code = await db
    .prepare(
      `SELECT code_hint, code_enc,
              CASE WHEN status IN ('pendiente', 'entregado')
                    AND created_at < alertic_now('-${CODE_TTL_MINUTES} minutes')
                   THEN 'vencido' ELSE status END AS status
         FROM registration_codes
        WHERE person_id = ? ORDER BY seq DESC LIMIT 1`,
    )
    .get(person.id) as { code_hint: string; code_enc: string | null; status: string } | undefined;

  const usesPassword = person.role === 'docente' || person.role === 'administrador';

  return {
    id: person.id,
    fullName: person.full_name,
    role: person.role,
    ...(person.email ? { email: person.email } : {}),
    ...(person.grade ? { grade: person.grade } : {}),
    ...(person.shift ? { shift: person.shift } : {}),
    ...(person.classroom ? { classroom: person.classroom } : {}),
    ...(person.subject ? { subject: person.subject } : {}),
    ...(person.homeroom_group ? { homeroomGroup: person.homeroom_group } : {}),
    ...(person.role === 'docente' ? { groups: (await teachingGroups(db, person.id)) } : {}),
    ...(person.phone ? { phone: person.phone } : {}),
    ...(person.document ? { document: person.document } : {}),
    ...(person.meeting_point ? { meetingPoint: person.meeting_point } : {}),
    ...(person.role === 'acudiente' ? { children: (await linkedStudents(db, person.id)) } : {}),
    ...(person.role === 'estudiante' ? { guardians: (await linkedGuardians(db, person.id)) } : {}),
    // Con contraseña entra quien tiene `has_password`; con código, el estado del
    // último. Nunca sale la contraseña.
    access: usesPassword
      ? person.has_password
        ? 'con_cuenta'
        : 'sin_acceso'
      : (code?.status ?? 'sin_generar'),
    ...(code ? { codeHint: code.code_hint } : {}),
    // El código completo solo mientras está vigente.
    ...(code && (code.status === 'pendiente' || code.status === 'entregado')
      ? { code: openCode(code.code_enc, secret) ?? undefined }
      : {}),
  };
}

async function linkedStudents(db: Database, guardianId: string) {
  return (
    await db
      .prepare(
        `SELECT p.id, p.full_name, p.grade, g.relationship
           FROM guardianships g JOIN people p ON p.id = g.student_id
          WHERE g.guardian_id = ? ORDER BY p.full_name`,
      )
      .all(guardianId) as unknown as Array<{
      id: string;
      full_name: string;
      grade: string | null;
      relationship: string;
    }>
  ).map((row) => ({
    id: row.id,
    fullName: row.full_name,
    ...(row.grade ? { grade: row.grade } : {}),
    relationship: row.relationship,
  }));
}

async function linkedGuardians(db: Database, studentId: string) {
  return (
    await db
      .prepare(
        `SELECT p.id, p.full_name, g.relationship
           FROM guardianships g JOIN people p ON p.id = g.guardian_id
          WHERE g.student_id = ? ORDER BY p.full_name`,
      )
      .all(studentId) as unknown as Array<{ id: string; full_name: string; relationship: string }>
  ).map((row) => ({ id: row.id, fullName: row.full_name, relationship: row.relationship }));
}

async function listGroups(db: Database) {
  const names = await db
    .prepare(
      `SELECT grade FROM people WHERE role = 'estudiante' AND grade IS NOT NULL
       UNION SELECT grade FROM teaching_assignments
       UNION SELECT homeroom_group FROM people WHERE homeroom_group IS NOT NULL`,
    )
    .all() as unknown as Array<{ grade: string }>;

  const students = new Map(
    (
      await db
        .prepare(
          `SELECT grade, COUNT(*) AS enrolled, MIN(classroom) AS classroom
             FROM people WHERE role = 'estudiante' AND grade IS NOT NULL GROUP BY grade`,
        )
        .all() as unknown as Array<{ grade: string; enrolled: number; classroom: string | null }>
    ).map((row) => [row.grade, row]),
  );

  const directors = new Map(
    (
      await db
        .prepare(
          `SELECT id, full_name, homeroom_group FROM people
            WHERE role = 'docente' AND homeroom_group IS NOT NULL`,
        )
        .all() as unknown as Array<{ id: string; full_name: string; homeroom_group: string }>
    ).map((row) => [row.homeroom_group, row]),
  );

  return names
    .map((row) => row.grade)
    .sort(compareGroups)
    .map((grade) => {
      const director = directors.get(grade);
      return {
        grade,
        enrolled: students.get(grade)?.enrolled ?? 0,
        classroom: students.get(grade)?.classroom ?? null,
        director: director ? { id: director.id, fullName: director.full_name } : null,
      };
    });
}
