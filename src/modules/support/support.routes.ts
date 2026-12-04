import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../../db/index.ts';
import { errors } from '../../lib/errors.ts';
import { alertBus } from '../alerts/alerts.events.ts';
import type { PushService } from '../push/push.service.ts';

/**
 * Chat con el soporte del colegio.
 *
 * Cada estudiante y cada acudiente tiene **una conversación** con el colegio. Del
 * otro lado responde coordinación o el docente al que coordinación se la asignó
 * (a un estudiante se le asigna solo su director de grupo).
 *
 * Quién ve qué:
 *
 * - La persona ve únicamente **su** conversación. No hay forma de pedir la de
 *   otra: la ruta no recibe ningún identificador, sale de la sesión.
 * - Coordinación ve todas.
 * - Un docente ve solo las que tiene asignadas. Un estudiante es un menor: que
 *   cualquier docente pudiera abrir su chat sería lo contrario de un canal de
 *   soporte.
 *
 * Los avisos en vivo y las notificaciones no llevan el texto del mensaje: dicen
 * «hay algo nuevo» y la app lo pide, de modo que el servidor aplica en un solo
 * sitio quién puede leer qué.
 */

const MAX_BODY = 1000;
/** Mensajes que una persona puede mandar en un minuto. Frena un bucle o un abuso. */
const MAX_PER_MINUTE = 20;
const PAGE = 100;

/** Cuánto se espera antes de volver a confirmar «recibimos tu mensaje». */
const ACK_EVERY_MINUTES = 15;
/** Un pedido de ayuda se confirma más seguido: la persona está esperando una respuesta. */
const URGENT_ACK_EVERY_MINUTES = 2;

const MESSAGE_COLUMNS = `m.id, m.sender_id, m.from_staff, m.urgent, m.is_auto,
       p.full_name AS sender_name, m.body, m.created_at`;

const bodySchema = z
  .object({ body: z.string(), urgent: z.boolean().optional() })
  .strict();

interface ThreadRow {
  id: string;
  person_id: string;
  assigned_to: string | null;
  last_message_at: string | null;
  person_read_at: string | null;
  staff_read_at: string | null;
}

interface MessageRow {
  id: string;
  urgent: number;
  is_auto: number;
  sender_id: string | null;
  from_staff: number;
  sender_name: string | null;
  body: string;
  created_at: string;
}

/** Texto de un mensaje, limpio: sin caracteres de control y sin espacios sobrantes. */
function cleanBody(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (text.length === 0) {
    throw errors.invalidInput('Escribe un mensaje.');
  }
  if (text.length > MAX_BODY) {
    throw errors.invalidInput(`El mensaje es muy largo: máximo ${MAX_BODY} caracteres.`);
  }
  return text;
}

/** Marca de tiempo con milisegundos: ordena bien mensajes del mismo segundo. */
const NOW = `alertic_now_iso()`;

export async function supportRoutes(
  app: FastifyInstance,
  db: Database,
  push: PushService,
): Promise<void> {
  const person = { onRequest: [app.requireRole('estudiante', 'acudiente')] };
  const staff = { onRequest: [app.requireRole('docente', 'administrador')] };
  const admin = { onRequest: [app.requireRole('administrador')] };

  /* ------------------------------------------------------------------------ */
  /* La persona                                                               */
  /* ------------------------------------------------------------------------ */

  /** Mi conversación con el colegio. La crea la primera vez. */
  app.get('/support/me', person, async (request) => {
    const thread = await ensureThread(db, request.session!.sub);
    const after = typeof (request.query as Record<string, unknown>)?.after === 'string'
      ? ((request.query as Record<string, string>).after as string)
      : null;

    const messages = await listMessages(db, thread.id, after);
    await markRead(db, thread.id, 'person');

    return { thread: (await describeThread(db, thread, 'person')), messages };
  });

  /** Escribirle al colegio. */
  app.post('/support/me/messages', person, async (request, reply) => {
    const { body, urgent } = parseBody(request.body);
    const thread = await ensureThread(db, request.session!.sub);

    const message = await addMessage(db, thread, request.session!.sub, false, body, urgent);
    // Confirmar que llegó y quién lo va a atender, antes de avisar en vivo para que
    // la app de la persona traiga las dos cosas en una sola carga.
    const ack = await acknowledge(db, thread, urgent);
    alertBus.emitEvent({ type: 'chat', threadId: thread.id, personId: thread.person_id, assignedTo: thread.assigned_to });
    void push.notifyChatMessage(thread.id, false, urgent);
    if (ack) void push.notifyChatMessage(thread.id, true, false, ack.notification);

    reply.code(201);
    return { message };
  });

  /* ------------------------------------------------------------------------ */
  /* El colegio                                                               */
  /* ------------------------------------------------------------------------ */

  /** Conversaciones que le tocan a quien pregunta, la más reciente primero. */
  app.get('/support/threads', staff, async (request) => {
    const session = request.session!;
    const rows = await db
      .prepare(
        `SELECT t.id, t.person_id, t.assigned_to, t.last_message_at,
                t.person_read_at, t.staff_read_at
           FROM support_threads t
          WHERE t.last_message_at IS NOT NULL
            AND (? = 'administrador' OR t.assigned_to = ?)
          ORDER BY t.last_message_at DESC
          LIMIT 200`,
      )
      .all(session.role, session.sub) as unknown as ThreadRow[];

    const threads = await Promise.all(rows.map((row) => describeThread(db, row, 'staff')));
    // Un pedido de ayuda sin leer va primero; el resto, por lo más reciente.
    threads.sort((a, b) => Number(b.urgent) - Number(a.urgent));
    return { threads };
  });

  /** Cuántas conversaciones tienen mensajes sin leer, para la insignia de la pestaña. */
  app.get('/support/unread', { onRequest: [app.requireSession] }, async (request) => {
    const session = request.session!;

    if (session.role === 'estudiante' || session.role === 'acudiente') {
      const row = await db
        .prepare(
          `SELECT COUNT(*) AS total FROM support_messages m
             JOIN support_threads t ON t.id = m.thread_id
            WHERE t.person_id = ? AND m.from_staff = 1
              AND (t.person_read_at IS NULL OR m.created_at > t.person_read_at)`,
        )
        .get(session.sub) as { total: number };
      return { unread: row.total };
    }

    const row = await db
      .prepare(
        `SELECT COUNT(DISTINCT t.id) AS total
           FROM support_threads t
           JOIN support_messages m ON m.thread_id = t.id
          WHERE m.from_staff = 0
            AND (? = 'administrador' OR t.assigned_to = ?)
            AND (t.staff_read_at IS NULL OR m.created_at > t.staff_read_at)`,
      )
      .get(session.role, session.sub) as { total: number };
    return { unread: row.total };
  });

  /** Una conversación completa. Al abrirla se marca como leída. */
  app.get('/support/threads/:id', staff, async (request) => {
    const thread = await requireVisibleThread(db, request);
    const after = typeof (request.query as Record<string, unknown>)?.after === 'string'
      ? ((request.query as Record<string, string>).after as string)
      : null;

    const messages = await listMessages(db, thread.id, after);
    await markRead(db, thread.id, 'staff');

    return { thread: (await describeThread(db, thread, 'staff')), messages };
  });

  /** Responder. */
  app.post('/support/threads/:id/messages', staff, async (request, reply) => {
    const thread = await requireVisibleThread(db, request);
    const { body } = parseBody(request.body);

    // Pedir ayuda es de la persona: lo que escribe el colegio nunca es urgente.
    const message = await addMessage(db, thread, request.session!.sub, true, body, false);
    alertBus.emitEvent({ type: 'chat', threadId: thread.id, personId: thread.person_id, assignedTo: thread.assigned_to });
    void push.notifyChatMessage(thread.id, true);

    reply.code(201);
    return { message };
  });

  /** Asignar la conversación a un docente, o dejarla solo con coordinación. */
  app.patch('/support/threads/:id', admin, async (request) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    const parsed = z
      .object({ assignedTo: z.string().uuid().nullable() })
      .strict()
      .safeParse(request.body);
    if (!params.success || !parsed.success) {
      throw errors.invalidInput('Revisa a quién le asignas la conversación.');
    }

    const thread = await db
      .prepare('SELECT * FROM support_threads WHERE id = ?')
      .get(params.data.id) as unknown as ThreadRow | undefined;
    if (!thread) throw errors.notFound('esa conversación');

    if (parsed.data.assignedTo) {
      const teacher = await db
        .prepare(`SELECT 1 AS found FROM people WHERE id = ? AND role = 'docente'`)
        .get(parsed.data.assignedTo);
      if (!teacher) throw errors.invalidInput('Solo se asigna a un docente.');
    }

    await db.prepare('UPDATE support_threads SET assigned_to = ? WHERE id = ?').run(
      parsed.data.assignedTo,
      thread.id,
    );
    // A la persona se le avisa quién la atiende ahora, si cambió.
    const changed = thread.assigned_to !== parsed.data.assignedTo;
    const notice = changed
      ? (await announceAssignee(db, { ...thread, assigned_to: parsed.data.assignedTo }))
      : null;

    // Se avisa al docente que la tenía y al que la recibe.
    for (const assignedTo of new Set([thread.assigned_to, parsed.data.assignedTo])) {
      alertBus.emitEvent({ type: 'chat', threadId: thread.id, personId: thread.person_id, assignedTo });
    }
    if (notice) void push.notifyChatMessage(thread.id, true, false, notice.notification);

    const updated = await db
      .prepare('SELECT * FROM support_threads WHERE id = ?')
      .get(thread.id) as unknown as ThreadRow;
    return { thread: (await describeThread(db, updated, 'staff')) };
  });

  /** Docentes a quienes se puede asignar una conversación. */
  app.get('/support/assignees', admin, async () => ({
    teachers: (await db
      .prepare(`SELECT id, full_name FROM people WHERE role = 'docente' ORDER BY full_name`)
      .all())
      .map((row) => {
        const teacher = row as { id: string; full_name: string };
        return { id: teacher.id, fullName: teacher.full_name };
      }),
  }));
}

/* -------------------------------------------------------------------------- */

function parseBody(raw: unknown): { body: string; urgent: boolean } {
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    throw errors.invalidInput('Escribe un mensaje.');
  }
  return { body: cleanBody(parsed.data.body), urgent: parsed.data.urgent === true };
}

/**
 * La conversación de una persona. Si no existe, la crea; a un estudiante se la
 * deja asignada a su director de grupo.
 */
async function ensureThread(db: Database, personId: string): Promise<ThreadRow> {
  const existing = await db
    .prepare('SELECT * FROM support_threads WHERE person_id = ?')
    .get(personId) as unknown as ThreadRow | undefined;
  if (existing) return existing;

  const owner = await db
    .prepare('SELECT role, grade FROM people WHERE id = ?')
    .get(personId) as { role: string; grade: string | null } | undefined;
  if (!owner) throw errors.unauthorized();

  const director =
    owner.role === 'estudiante' && owner.grade
      ? (await db
          .prepare(`SELECT id FROM people WHERE role = 'docente' AND homeroom_group = ?`)
          .get(owner.grade) as { id: string } | undefined)
      : undefined;

  const id = randomUUID();
  await db.prepare(
    'INSERT INTO support_threads (id, person_id, assigned_to) VALUES (?, ?, ?)',
  ).run(id, personId, director?.id ?? null);

  return await db.prepare('SELECT * FROM support_threads WHERE id = ?').get(id) as unknown as ThreadRow;
}

async function requireVisibleThread(db: Database, request: import('fastify').FastifyRequest): Promise<ThreadRow> {
  const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
  if (!params.success) throw errors.invalidInput('Identificador inválido.');

  const thread = await db
    .prepare('SELECT * FROM support_threads WHERE id = ?')
    .get(params.data.id) as unknown as ThreadRow | undefined;

  const session = request.session!;
  // Un docente que no tiene la conversación asignada recibe lo mismo que si no
  // existiera: no se le confirma que hay una.
  if (!thread || (session.role !== 'administrador' && thread.assigned_to !== session.sub)) {
    throw errors.notFound('esa conversación');
  }
  return thread;
}

async function listMessages(db: Database, threadId: string, after: string | null) {
  const rows = (
    after
      ? (await db
          .prepare(
            `SELECT ${MESSAGE_COLUMNS}
               FROM support_messages m LEFT JOIN people p ON p.id = m.sender_id
              WHERE m.thread_id = ? AND m.created_at > ?
              ORDER BY m.created_at ASC LIMIT ?`,
          )
          .all(threadId, after, PAGE))
      : (await db
          .prepare(
            `SELECT * FROM (
               SELECT ${MESSAGE_COLUMNS}
                 FROM support_messages m LEFT JOIN people p ON p.id = m.sender_id
                WHERE m.thread_id = ?
                ORDER BY m.created_at DESC LIMIT ?
             ) ORDER BY created_at ASC`,
          )
          .all(threadId, PAGE))
  ) as unknown as MessageRow[];

  return rows.map(describeMessage);
}

function describeMessage(row: MessageRow) {
  return {
    id: row.id,
    fromStaff: row.from_staff === 1,
    urgent: row.urgent === 1,
    // Una respuesta automática la manda ALERTIC, no una persona.
    auto: row.is_auto > 0,
    senderName: row.is_auto > 0 ? 'ALERTIC' : row.from_staff === 1 ? (row.sender_name ?? 'Colegio') : null,
    body: row.body,
    createdAt: row.created_at,
  };
}

async function addMessage(
  db: Database,
  thread: ThreadRow,
  senderId: string,
  fromStaff: boolean,
  body: string,
  urgent: boolean,
) {
  const recent = await db
    .prepare(
      `SELECT COUNT(*) AS total FROM support_messages
        WHERE sender_id = ? AND created_at > alertic_now_iso('-1 minute')`,
    )
    .get(senderId) as { total: number };
  if (recent.total >= MAX_PER_MINUTE) {
    throw errors.tooManyAttempts();
  }

  const id = randomUUID();
  await db.transaction(async (db) => {
    await db.prepare(
      `INSERT INTO support_messages (id, thread_id, sender_id, from_staff, urgent, body, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ${NOW})`,
    ).run(id, thread.id, senderId, fromStaff ? 1 : 0, urgent ? 1 : 0, body);

    // Quien escribe ya leyó hasta aquí.
    await db.prepare(
      `UPDATE support_threads
          SET last_message_at = (SELECT created_at FROM support_messages WHERE id = ?),
              ${fromStaff ? 'staff_read_at' : 'person_read_at'} =
                (SELECT created_at FROM support_messages WHERE id = ?)
        WHERE id = ?`,
    ).run(id, id, thread.id);
  })

  const row = await db
    .prepare(
      `SELECT ${MESSAGE_COLUMNS}
         FROM support_messages m LEFT JOIN people p ON p.id = m.sender_id WHERE m.id = ?`,
    )
    .get(id) as unknown as MessageRow;
  return describeMessage(row);
}

/** Quién atiende una conversación, para decírselo a la persona. */
async function describeAssignee(
  db: Database,
  thread: ThreadRow,
): Promise<{ fullName: string; firstName: string; label: string } | null> {
  if (!thread.assigned_to) return null;

  const teacher = await db
    .prepare('SELECT full_name FROM people WHERE id = ?')
    .get(thread.assigned_to) as { full_name: string } | undefined;
  if (!teacher) return null;

  const owner = await db
    .prepare('SELECT role, grade FROM people WHERE id = ?')
    .get(thread.person_id) as { role: string; grade: string | null } | undefined;
  const isHomeroom =
    owner?.role === 'estudiante' &&
    owner.grade !== null &&
    (await db
      .prepare(`SELECT 1 AS found FROM people WHERE id = ? AND homeroom_group = ?`)
      .get(thread.assigned_to, owner.grade)) !== undefined;

  return {
    fullName: teacher.full_name,
    firstName: teacher.full_name.split(' ')[0] ?? teacher.full_name,
    label: isHomeroom ? 'tu director de grupo' : 'docente',
  };
}

/**
 * Escribe una respuesta automática de ALERTIC en la conversación.
 *
 * Se fecha 5 ms después: si cayera en el mismo milisegundo que el mensaje al que
 * responde, el orden de los dos quedaría al azar y la respuesta podría verse antes.
 */
async function addAutoMessage(db: Database, thread: ThreadRow, kind: 1 | 2 | 3, body: string): Promise<void> {
  const id = randomUUID();
  await db.transaction(async (db) => {
    await db.prepare(
      `INSERT INTO support_messages (id, thread_id, sender_id, from_staff, urgent, is_auto, body, created_at)
       VALUES (?, ?, NULL, 1, 0, ?, ?, alertic_now_iso('+0.005 seconds'))`,
    ).run(id, thread.id, kind, body);
    await db.prepare(
      `UPDATE support_threads
          SET last_message_at = (SELECT created_at FROM support_messages WHERE id = ?)
        WHERE id = ?`,
    ).run(id, thread.id);
  })
}

interface AutoReply {
  /** Lo que dice la notificación: sin el texto completo del mensaje. */
  notification: { title: string; line: string };
}

/**
 * Confirma a la persona que su mensaje llegó y a quién se le asignó.
 *
 * Para no llenar la conversación, una respuesta normal se da una vez cada
 * {@link ACK_EVERY_MINUTES} minutos y solo si el colegio no ha escrito en ese rato
 * (si alguien ya respondió, la persona ya sabe que la leyeron). Un pedido de ayuda
 * se confirma casi siempre.
 */
async function acknowledge(db: Database, thread: ThreadRow, urgent: boolean): Promise<AutoReply | null> {
  const recent = await db
    .prepare(
      urgent
        ? `SELECT COUNT(*) AS total FROM support_messages
            WHERE thread_id = ? AND is_auto = 2
              AND created_at > alertic_now_iso(?)`
        : `SELECT COUNT(*) AS total FROM support_messages
            WHERE thread_id = ? AND from_staff = 1
              AND created_at > alertic_now_iso(?)`,
    )
    .get(
      thread.id,
      `-${urgent ? URGENT_ACK_EVERY_MINUTES : ACK_EVERY_MINUTES} minutes`,
    ) as { total: number };
  if (recent.total > 0) return null;

  const assignee = await describeAssignee(db, thread);
  const who = assignee ? `${assignee.fullName} (${assignee.label})` : 'coordinación';

  const body = urgent
    ? `Recibimos tu pedido de ayuda. Ya avisamos a coordinación${
        assignee ? ` y a ${who}` : ''
      }. Si es grave o hay fuego, llama también a la Línea 123.`
    : assignee
      ? `Recibimos tu mensaje. Se lo asignamos a ${who}, quien te responderá lo antes posible.`
      : 'Recibimos tu mensaje. Lo atenderá coordinación y te responderá lo antes posible.';

  await addAutoMessage(db, thread, urgent ? 2 : 1, body);
  return {
    notification: {
      title: urgent ? 'Recibimos tu pedido de ayuda' : 'Recibimos tu mensaje',
      line: assignee ? `Lo atiende ${assignee.fullName}.` : 'Lo atiende coordinación.',
    },
  };
}

/** Le dice a la persona que ahora la atiende otra persona. */
async function announceAssignee(db: Database, thread: ThreadRow): Promise<AutoReply> {
  const assignee = await describeAssignee(db, thread);
  const body = assignee
    ? `Ahora tu conversación la atiende ${assignee.fullName} (${assignee.label}).`
    : 'Ahora tu conversación la atiende coordinación.';

  await addAutoMessage(db, thread, 3, body);
  return {
    notification: {
      title: 'Cambió quién te atiende',
      line: assignee ? `Ahora te atiende ${assignee.fullName}.` : 'Ahora te atiende coordinación.',
    },
  };
}

async function markRead(db: Database, threadId: string, who: 'person' | 'staff'): Promise<void> {
  const column = who === 'person' ? 'person_read_at' : 'staff_read_at';
  // Nunca antes del último mensaje: una respuesta automática se fecha unos
  // milisegundos adelante y, abierta al instante, no debe quedar «sin leer».
  await db.prepare(
    `UPDATE support_threads
        SET ${column} = GREATEST(
          ${NOW},
          COALESCE((SELECT MAX(created_at) FROM support_messages WHERE thread_id = ?), ${NOW})
        )
      WHERE id = ?`,
  ).run(threadId, threadId);
}

/** La conversación tal como la ve quien la pide. */
async function describeThread(db: Database, thread: ThreadRow, viewer: 'person' | 'staff') {
  const owner = await db
    .prepare('SELECT id, full_name, role, grade FROM people WHERE id = ?')
    .get(thread.person_id) as { id: string; full_name: string; role: string; grade: string | null };

  const assignee = thread.assigned_to
    ? (await db.prepare('SELECT id, full_name FROM people WHERE id = ?').get(thread.assigned_to) as
        | { id: string; full_name: string }
        | undefined)
    : undefined;

  const last = await db
    .prepare(
      `SELECT body, from_staff, created_at FROM support_messages
        WHERE thread_id = ? AND (is_auto = 0 OR ? = 'person')
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(thread.id, viewer) as { body: string; from_staff: number; created_at: string } | undefined;

  const readAt = viewer === 'person' ? thread.person_read_at : thread.staff_read_at;
  const fromOther = viewer === 'person' ? 1 : 0;
  const unread = await db
    .prepare(
      `SELECT COUNT(*) AS total FROM support_messages
        WHERE thread_id = ? AND from_staff = ? AND (?::text IS NULL OR created_at > ?)`,
    )
    .get(thread.id, fromOther, readAt, readAt) as { total: number };

  // ¿Hay un pedido de ayuda sin leer? Pone la conversación arriba de todas.
  const urgent = await db
    .prepare(
      `SELECT COUNT(*) AS total FROM support_messages
        WHERE thread_id = ? AND urgent = 1 AND (?::text IS NULL OR created_at > ?)`,
    )
    .get(thread.id, thread.staff_read_at, thread.staff_read_at) as { total: number };

  return {
    id: thread.id,
    unread: unread.total,
    urgent: viewer === 'staff' && urgent.total > 0,
    assignedTo: assignee ? { id: assignee.id, fullName: assignee.full_name } : null,
    lastMessageAt: thread.last_message_at,
    ...(last
      ? {
          lastMessage: {
            preview: last.body.length > 80 ? `${last.body.slice(0, 80)}…` : last.body,
            fromStaff: last.from_staff === 1,
            createdAt: last.created_at,
          },
        }
      : {}),
    // A la persona no hace falta decirle quién es; al colegio, sí.
    ...(viewer === 'staff'
      ? {
          person: {
            id: owner.id,
            fullName: owner.full_name,
            role: owner.role,
            grade: owner.grade,
          },
        }
      : {}),
  };
}
