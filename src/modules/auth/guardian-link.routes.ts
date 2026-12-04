import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../../config.ts';
import type { Database } from '../../db/index.ts';
import { AppError, errors } from '../../lib/errors.ts';
import { buildProfile, findPersonById } from '../people/people.repo.ts';
import { strictLimit } from '../../plugins/security.ts';
import { guardAttempts, recordFailure } from './auth.routes.ts';

/**
 * Registro del acudiente buscando a su hijo por documento.
 *
 * El documento del estudiante y el del acudiente **no son secretos**: los saben
 * los familiares, el colegio y media papelería. Por eso aquí un documento nunca
 * abre una sesión por sí solo (a diferencia del código del carné, que es de un
 * solo uso). El recorrido es:
 *
 * 1. `lookup`: con el código del colegio y el documento se ve al estudiante con
 *    el apellido tapado, para que el acudiente confirme que es su hijo.
 * 2. `request`: el acudiente deja sus datos y un secreto que genera su celular.
 *    Queda una solicitud pendiente; solo se guarda el hash del secreto.
 * 3. Coordinación la aprueba en el panel (o se aprueba sola si el documento ya
 *    figuraba en la matrícula y `GUARDIAN_AUTO_APPROVE` está encendido).
 * 4. `claim`: el celular que conoce el secreto reclama la sesión. Una sola vez.
 */

export const RELATIONSHIPS = ['Madre', 'Padre', 'Abuelo o abuela', 'Otro acudiente'] as const;

const lookupSchema = z
  .object({
    schoolCode: z.string().trim().min(1).max(12),
    document: z.string().trim().min(4).max(24),
  })
  .strict();

const requestSchema = z
  .object({
    schoolCode: z.string().trim().min(1).max(12),
    studentDocument: z.string().trim().min(4).max(24),
    relationship: z.enum(RELATIONSHIPS),
    fullName: z.string().trim().min(5).max(120),
    documentType: z.enum(['CC', 'CE', 'PA']),
    document: z.string().trim().min(4).max(24),
    phone: z.string().trim().regex(/^[0-9+() -]{7,20}$/),
    email: z.string().trim().email().max(160).optional().or(z.literal('')),
    // Lo genera el celular: 32 bytes en base64url o más.
    claimSecret: z.string().min(32).max(200),
  })
  .strict();

const claimSchema = z
  .object({
    requestId: z.string().uuid(),
    claimSecret: z.string().min(32).max(200),
  })
  .strict();

/** Deja solo letras y números, en mayúscula: `1095 812.334` → `1095812334`. */
function normalizeDocument(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

const hashSecret = (secret: string) => createHash('sha256').update(secret).digest('hex');

/** `Valentina Rojas Gómez` → `Valentina R••••• G•••••`: el nombre y las iniciales. */
export function maskName(fullName: string): string {
  const [first, ...rest] = fullName.split(' ').filter(Boolean);
  return [first ?? '', ...rest.map((word) => `${word[0]}•••••`)].join(' ');
}

export const maskDocument = (document: string) => `•••${document.slice(-4)}`;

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

interface RequestRow {
  id: string;
  student_id: string;
  relationship: string;
  full_name: string;
  document_type: string;
  document: string;
  phone: string;
  email: string | null;
  matched_guardian_id: string | null;
  claim_hash: string;
  status: 'pendiente' | 'aprobada' | 'rechazada' | 'reclamada';
  guardian_id: string | null;
}

export async function guardianLinkRoutes(
  app: FastifyInstance,
  db: Database,
  config: Config,
): Promise<void> {
  const checkSchool = async (typed: string, ip: string) => {
    if (normalizeDocument(typed) !== config.SCHOOL_CODE) {
      await recordFailure(db, ip);
      throw new AppError(
        404,
        'colegio_no_encontrado',
        'Ese código de colegio no existe. Son los cuatro primeros caracteres de tu carné.',
      );
    }
  };

  const findStudent = async (document: string): Promise<StudentRow | undefined> =>
    await db
      .prepare(
        `SELECT id, full_name, grade, shift, document FROM people
          WHERE role = 'estudiante' AND document = ?`,
      )
      .get(document) as StudentRow | undefined;

  /** Ver al estudiante con datos parciales. No abre nada. */
  app.post('/auth/guardian/lookup', strictLimit, async (request) => {
    const body = lookupSchema.parse(request.body);
    await guardAttempts(db, request.ip);
    await checkSchool(body.schoolCode, request.ip);

    const student = await findStudent(normalizeDocument(body.document));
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

  /** Deja la solicitud. Nunca devuelve sesión. */
  app.post('/auth/guardian/request', strictLimit, async (request) => {
    const body = requestSchema.parse(request.body);
    await guardAttempts(db, request.ip);
    await checkSchool(body.schoolCode, request.ip);

    const student = await findStudent(normalizeDocument(body.studentDocument));
    if (!student) {
      await recordFailure(db, request.ip);
      throw notFound();
    }

    const document = normalizeDocument(body.document);
    const matched = await db
      .prepare(
        `SELECT p.id FROM guardianships g JOIN people p ON p.id = g.guardian_id
          WHERE g.student_id = ? AND p.document = ?`,
      )
      .get(student.id, document) as { id: string } | undefined;

    const autoApprove = Boolean(matched) && config.GUARDIAN_AUTO_APPROVE;
    const id = randomUUID();

    await db.transaction(async (db) => {
      // Una persona con dos solicitudes abiertas para el mismo estudiante deja
      // la última: la anterior tenía un secreto que ya no se va a reclamar.
      await db.prepare(
        `DELETE FROM guardian_link_requests
          WHERE student_id = ? AND document = ? AND status = 'pendiente'`,
      ).run(student.id, document);
      await db.prepare(
        `INSERT INTO guardian_link_requests
           (id, student_id, relationship, full_name, document_type, document, phone,
            email, matched_guardian_id, claim_hash, status, guardian_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        student.id,
        body.relationship,
        body.fullName,
        body.documentType,
        document,
        body.phone,
        body.email || null,
        matched?.id ?? null,
        hashSecret(body.claimSecret),
        autoApprove ? 'aprobada' : 'pendiente',
        autoApprove ? matched!.id : null,
      );
    })

    request.log.info({ status: autoApprove ? 'aprobada' : 'pendiente' }, 'solicitud de acudiente');
    return {
      requestId: id,
      status: autoApprove ? 'aprobada' : 'pendiente',
      student: { maskedName: maskName(student.full_name), grade: student.grade ?? '' },
    };
  });

  /** El celular pregunta si ya lo aprobaron; si sí, recibe la sesión (una vez). */
  app.post('/auth/guardian/claim', strictLimit, async (request) => {
    const body = claimSchema.parse(request.body);
    await guardAttempts(db, request.ip);

    const row = await db
      .prepare('SELECT * FROM guardian_link_requests WHERE id = ?')
      .get(body.requestId) as RequestRow | undefined;

    const given = Buffer.from(hashSecret(body.claimSecret));
    const stored = Buffer.from(row?.claim_hash ?? '0'.repeat(64));
    if (!row || given.length !== stored.length || !timingSafeEqual(given, stored)) {
      await recordFailure(db, request.ip);
      throw new AppError(404, 'solicitud_invalida', 'Esa solicitud no existe o ya no vale.');
    }

    if (row.status === 'pendiente') return { status: 'pendiente' };
    if (row.status === 'rechazada') return { status: 'rechazada' };
    if (row.status === 'reclamada' || !row.guardian_id) {
      throw new AppError(409, 'solicitud_usada', 'Esa solicitud ya se usó en un celular.');
    }

    // Se quema antes de abrir la sesión, como el código del carné.
    const burned = await db
      .prepare(
        `UPDATE guardian_link_requests SET status = 'reclamada'
          WHERE id = ? AND status = 'aprobada'`,
      )
      .run(row.id);
    if (burned.changes !== 1) {
      throw new AppError(409, 'solicitud_usada', 'Esa solicitud ya se usó en un celular.');
    }

    // Sube la versión: cualquier sesión anterior de este acudiente deja de valer.
    await db.prepare('UPDATE people SET session_version = session_version + 1 WHERE id = ?').run(
      row.guardian_id,
    );
    const person = await findPersonById(db, row.guardian_id);
    if (!person) throw errors.unauthorized();

    return {
      status: 'aprobada',
      token: await app.signSession(person.id, person.role),
      profile: (await buildProfile(db, person)),
    };
  });

  const admin = { onRequest: [app.requireRole('administrador')] };

  /** Solicitudes que esperan al colegio, con quién ya figuraba en la matrícula. */
  app.get('/community/guardian-requests', admin, async () => {
    const rows = await db
      .prepare(
        `SELECT r.id, r.relationship, r.full_name, r.document_type, r.document, r.phone,
                r.email, r.created_at, r.matched_guardian_id,
                s.full_name AS student_name, s.grade
           FROM guardian_link_requests r JOIN people s ON s.id = r.student_id
          WHERE r.status = 'pendiente' ORDER BY r.created_at`,
      )
      .all() as unknown as Array<Record<string, string | null>>;
    return {
      requests: rows.map((r) => ({
        id: r.id,
        fullName: r.full_name,
        relationship: r.relationship,
        documentType: r.document_type,
        document: r.document,
        phone: r.phone,
        email: r.email,
        studentName: r.student_name,
        grade: r.grade,
        // Si el documento ya figuraba como acudiente de ese estudiante.
        matchesRoster: r.matched_guardian_id !== null,
        createdAt: r.created_at,
      })),
    };
  });

  app.post('/community/guardian-requests/:id/approve', admin, async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const row = await db
      .prepare(`SELECT * FROM guardian_link_requests WHERE id = ? AND status = 'pendiente'`)
      .get(id) as RequestRow | undefined;
    if (!row) throw errors.notFound('esa solicitud');

    await db.transaction(async (db) => {
      let guardianId = row.matched_guardian_id;
      if (!guardianId) {
        const existing = await db
          .prepare('SELECT id, role FROM people WHERE document = ?')
          .get(row.document) as { id: string; role: string } | undefined;
        if (existing && existing.role !== 'acudiente') {
          throw errors.conflict('Ese documento ya pertenece a otra persona del colegio.');
        }
        guardianId = existing?.id ?? randomUUID();
        if (!existing) {
          await db.prepare(
            `INSERT INTO people (id, full_name, role, document, phone)
             VALUES (?, ?, 'acudiente', ?, ?)`,
          ).run(guardianId, row.full_name, row.document, row.phone);
        }
      }
      await db.prepare(
        `INSERT INTO guardianships (guardian_id, student_id, relationship)
         VALUES (?, ?, ?)
         ON CONFLICT (guardian_id, student_id) DO UPDATE SET relationship = excluded.relationship`,
      ).run(guardianId, row.student_id, row.relationship);
      await db.prepare(
        `UPDATE guardian_link_requests
            SET status = 'aprobada', guardian_id = ?, decided_by = ?, decided_at = alertic_now()
          WHERE id = ?`,
      ).run(guardianId, request.session!.sub, row.id);
    })
    return { ok: true };
  });

  app.post('/community/guardian-requests/:id/reject', admin, async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const result = await db
      .prepare(
        `UPDATE guardian_link_requests
            SET status = 'rechazada', decided_by = ?, decided_at = alertic_now()
          WHERE id = ? AND status = 'pendiente'`,
      )
      .run(request.session!.sub, id);
    if (result.changes !== 1) throw errors.notFound('esa solicitud');
    return { ok: true };
  });
}
