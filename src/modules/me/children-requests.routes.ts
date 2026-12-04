import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Database } from '../../db/index.ts';
import { AppError, errors } from '../../lib/errors.ts';
import { strictLimit } from '../../plugins/security.ts';
import { guardAttempts, recordFailure } from '../auth/auth.routes.ts';
import { maskDocument, maskName, RELATIONSHIPS } from '../auth/guardian-link.routes.ts';

/**
 * Un acudiente que ya tiene sesión agrega otro hijo.
 *
 * No abre ninguna sesión (ya tiene una), pero **tampoco vincula solo**: deja una
 * solicitud pendiente que coordinación aprueba en el panel, igual que el primer
 * registro. El documento de un estudiante no es un secreto; con solo conocerlo
 * nadie debe poder verlo en su cuenta.
 */

const lookupSchema = z.object({ document: z.string().trim().min(4).max(24) }).strict();
const requestSchema = z
  .object({
    studentDocument: z.string().trim().min(4).max(24),
    relationship: z.enum(RELATIONSHIPS),
  })
  .strict();

const normalize = (raw: string) => raw.toUpperCase().replace(/[^A-Z0-9]/g, '');

const notFound = () =>
  new AppError(
    404,
    'estudiante_no_encontrado',
    'No encontramos un estudiante con esos datos. Revisa el documento o pide ayuda en secretaría.',
  );

interface StudentRow {
  id: string;
  full_name: string;
  grade: string | null;
  shift: string | null;
  document: string;
}

export async function childrenRequestRoutes(app: FastifyInstance, db: Database): Promise<void> {
  const guardian = { onRequest: [app.requireRole('acudiente')], ...strictLimit };

  const findStudent = async (document: string): Promise<StudentRow | undefined> =>
    await db
      .prepare(
        `SELECT id, full_name, grade, shift, document FROM people
          WHERE role = 'estudiante' AND document = ?`,
      )
      .get(document) as StudentRow | undefined;

  app.post('/me/children/lookup', guardian, async (request) => {
    const body = lookupSchema.parse(request.body);
    await guardAttempts(db, request.ip);
    const student = await findStudent(normalize(body.document));
    if (!student) {
      await recordFailure(db, request.ip);
      throw notFound();
    }
    return {
      student: {
        maskedName: maskName(student.full_name),
        grade: student.grade ?? '',
        shift: student.shift ?? '',
        maskedDocument: maskDocument(student.document),
      },
    };
  });

  app.post('/me/children/requests', guardian, async (request) => {
    const body = requestSchema.parse(request.body);
    await guardAttempts(db, request.ip);
    const student = await findStudent(normalize(body.studentDocument));
    if (!student) {
      await recordFailure(db, request.ip);
      throw notFound();
    }

    const me = await db
      .prepare('SELECT id, full_name, document, phone FROM people WHERE id = ?')
      .get(request.session!.sub) as
      | { id: string; full_name: string; document: string | null; phone: string | null }
      | undefined;
    if (!me) throw errors.unauthorized();

    const linked = await db
      .prepare('SELECT 1 AS found FROM guardianships WHERE guardian_id = ? AND student_id = ?')
      .get(me.id, student.id);
    if (linked) throw errors.conflict('Ya estás vinculado con ese estudiante.');

    // Una sola solicitud abierta por hijo: pedirla otra vez no duplica nada.
    const open = await db
      .prepare(
        `SELECT id FROM guardian_link_requests
          WHERE student_id = ? AND matched_guardian_id = ? AND status = 'pendiente'`,
      )
      .get(student.id, me.id);
    if (!open) {
      await db.prepare(
        `INSERT INTO guardian_link_requests
           (id, student_id, relationship, full_name, document_type, document, phone,
            matched_guardian_id, claim_hash, status)
         VALUES (?, ?, ?, ?, 'CC', ?, ?, ?, ?, 'pendiente')`,
      ).run(
        randomUUID(),
        student.id,
        body.relationship,
        me.full_name,
        me.document ?? '',
        me.phone ?? '',
        me.id,
        // Nadie la reclama: el acudiente ya tiene sesión. Se guarda un valor al
        // azar para no dejar un secreto conocido en la tabla.
        createHash('sha256').update(randomBytes(32)).digest('hex'),
      );
    }

    return {
      status: 'pendiente',
      student: { maskedName: maskName(student.full_name), grade: student.grade ?? '' },
    };
  });
}
