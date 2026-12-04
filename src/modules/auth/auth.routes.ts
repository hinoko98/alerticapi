import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Database } from '../../db/index.ts';
import { CODE_TTL_MINUTES, codeHint, normalizeCode, verifyCode } from '../../lib/codes.ts';
import {
  emailFingerprint,
  hashPassword,
  MIN_PASSWORD_LENGTH,
  normalizeEmail,
  verifyPassword,
} from '../../lib/passwords.ts';
import {
  PASSWORD_ROLES,
  usesCode,
  usesPassword,
  type Role,
} from '../../domain/constants.ts';
import { errors } from '../../lib/errors.ts';
import { redactCode } from '../../lib/redact.ts';
import { strictLimit } from '../../plugins/security.ts';
import { buildProfile, findPersonById, type Profile } from '../people/people.repo.ts';

/** Lo que manda la app. El código llega tal como lo escribió la persona. */
const codeSchema = z.object({
  code: z
    .string()
    .min(8, 'El código tiene 8 caracteres')
    .max(20, 'El código tiene 8 caracteres'),
});

/**
 * Cuántos intentos **fallidos** se toleran por IP antes de bloquear.
 *
 * Solo cuenta los que fallan: un salón entero registrándose bien no gasta cupo.
 * El número contempla que todo el colegio sale por la misma IP, y que un código
 * mal transcrito del carné es un error común y honesto.
 */
const MAX_FAILED_ATTEMPTS = 15;
const ATTEMPT_WINDOW_MINUTES = 20;

/**
 * Lo que manda la pantalla de «Ya tengo cuenta».
 *
 * El correo se valida de forma y el largo se acota: sin tope, alguien manda una
 * cadena de 60 KB y obliga al servidor a hashearla. La contraseña no se valida
 * de contenido al entrar —eso se hace al crearla—, solo de tamaño.
 */
const loginSchema = z.object({
  email: z.string().trim().min(5).max(160).email(),
  password: z.string().min(1).max(200),
});

/** Lo que manda la pantalla de cambiar contraseña. */
const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(MIN_PASSWORD_LENGTH).max(200),
});

/**
 * Intentos fallidos de contraseña que se toleran.
 *
 * Mucho más bajo que el de los códigos, y por una razón: un código mal
 * transcrito de un carné es un error honesto y frecuente, pero quien falla diez
 * veces su propia contraseña en una hora no la está recordando mal, la está
 * adivinando. Además son unas pocas decenas de docentes, no 1.248 personas.
 */
const MAX_FAILED_LOGINS = 10;
const LOGIN_WINDOW_MINUTES = 15;

interface CodeRow {
  id: string;
  person_id: string;
  code_hash: string;
  /** 1 si sigue sin usar pero ya pasó su hora. */
  expired: number;
  status: string;
}

export async function authRoutes(
  app: FastifyInstance,
  db: Database,
  schoolCode: string,
): Promise<void> {
  /**
   * Busca el código y devuelve a quién apunta, sin abrir sesión.
   *
   * Es la pantalla «¿eres tú?»: la persona confirma que los datos son suyos
   * antes de quemar el código.
   */
  app.post('/auth/code/validate', strictLimit, async (request) => {
    const { code } = parseCode(request.body);
    const record = await lookupCode(db, code, request.ip, schoolCode);

    if (record.status === 'usado') {
      throw errors.codeAlreadyUsed();
    }
    if (record.status === 'revocado') {
      throw errors.invalidCode();
    }
    if (record.expired) {
      throw errors.codeExpired();
    }

    const person = await findPersonById(db, record.person_id);
    if (!person) {
      // El código apunta a alguien que ya no está en la matrícula.
      throw errors.invalidCode();
    }

    // Un docente o un administrador no entra por código, aunque exista uno
    // suyo de antes en la base de datos. La regla vive en un solo sitio
    // (`usesCode`) para que las dos rutas no puedan discrepar.
    if (!usesCode(person.role)) {
      throw errors.wrongAuthMethod();
    }

    request.log.info(
      { code: redactCode(code), role: person.role },
      'código validado',
    );

    return { profile: (await buildProfile(db, person)) satisfies Profile };
  });

  /**
   * Quema el código y abre la sesión.
   *
   * Todo pasa dentro de una transacción: la comprobación de que el código sigue
   * disponible y su marcado como usado son una sola operación. Sin eso, dos
   * celulares que manden el mismo código al mismo tiempo abrirían dos sesiones,
   * y el colegio no sabría cuál de los dos es la persona.
   */
  app.post('/auth/code/redeem', strictLimit, async (request) => {
    const { code } = parseCode(request.body);
    const record = await lookupCode(db, code, request.ip, schoolCode);

    if (record.status === 'pendiente' || record.status === 'entregado') {
      if (record.expired) {
        throw errors.codeExpired();
      }
    }

    const person = await findPersonById(db, record.person_id);
    if (!person) {
      throw errors.invalidCode();
    }

    // Se comprueba **antes** de quemar el código: si se hiciera después, el
    // código quedaría gastado por un intento que nunca iba a funcionar.
    if (!usesCode(person.role)) {
      throw errors.wrongAuthMethod();
    }

    let burned = false;
    await db.transaction(async (db) => {
      const result = await db
        .prepare(
          `UPDATE registration_codes
              SET status = 'usado', redeemed_at = alertic_now()
            WHERE id = ? AND status IN ('pendiente', 'entregado')
              AND created_at >= alertic_now('-${CODE_TTL_MINUTES} minutes')`,
        )
        .run(record.id);
      burned = result.changes === 1;
    })

    if (!burned) {
      throw errors.codeAlreadyUsed();
    }

    // El rol lo pone el servidor a partir de la matrícula. El cliente no tiene
    // forma de pedir un rol distinto.
    const token = await app.signSession(person.id, person.role);

    request.log.info(
      { code: redactCode(code), role: person.role },
      'sesión abierta',
    );

    return {
      token,
      profile: (await buildProfile(db, person)) satisfies Profile,
    };
  });

  /**
   * Inicio de sesión con correo y contraseña.
   *
   * Es la **única** forma de entrar de docentes y administradores. Para ellos no
   * hay código: quien puede emitir una alerta a 1.248 personas no entra con un
   * papel impreso que se queda sobre un escritorio.
   *
   * Cuatro cosas que parecen detalles y no lo son:
   *
   * 1. **Todo falla igual.** Correo inexistente, contraseña mala, cuenta sin
   *    contraseña o rol que no entra por aquí devuelven el mismo 401 con el
   *    mismo texto. Distinguirlos le diría a quien prueba qué correos existen.
   * 2. **Siempre se verifica un hash**, exista la cuenta o no. Si se respondiera
   *    de inmediato ante un correo desconocido, medir la demora revelaría cuáles
   *    son reales: las cuentas verdaderas tardarían cien milisegundos más.
   * 3. **Se cuentan los fallos por correo y por IP.** Por correo, para que nadie
   *    machaque la cuenta del rector desde direcciones distintas; por IP, para
   *    que nadie pruebe un correo nuevo en cada intento y esquive el primero.
   * 4. **El rol sale de la matrícula**, no del cuerpo de la petición.
   */
  app.post('/auth/login', strictLimit, async (request) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      throw errors.invalidCredentials();
    }

    const email = normalizeEmail(parsed.data.email);
    const fingerprint = emailFingerprint(email);
    await guardLogins(db, fingerprint, request.ip);

    const account = await db
      .prepare(
        `SELECT id, role, password_hash FROM people
          WHERE email = ? AND password_hash IS NOT NULL`,
      )
      .get(email) as
      | { id: string; role: Role; password_hash: string }
      | undefined;

    // Ver el punto 2 del comentario de arriba: sin cuenta también se hashea.
    const stored = account?.password_hash ?? (await decoyHash());
    const correct = await verifyPassword(parsed.data.password, stored);

    if (!account || !correct || !usesPassword(account.role)) {
      await recordLoginFailure(db, fingerprint, request.ip);
      request.log.warn({ ip: request.ip }, 'inicio de sesión fallido');
      throw errors.invalidCredentials();
    }

    const person = await findPersonById(db, account.id);
    if (!person) {
      throw errors.invalidCredentials();
    }

    await clearLoginFailures(db, fingerprint);

    const token = await app.signSession(person.id, person.role);
    request.log.info({ role: person.role }, 'sesión abierta con contraseña');

    return { token, profile: (await buildProfile(db, person)) satisfies Profile };
  });

  /**
   * Cambia la contraseña de quien está dentro.
   *
   * Es lo que cierra el círculo de la contraseña temporal: coordinación crea la
   * cuenta con una que elige el servidor, y la persona la cambia por una suya.
   *
   * - **Pide la actual**, aunque haya sesión: un celular prestado y desbloqueado
   *   no basta para quedarse con la cuenta de quien puede evacuar el colegio.
   * - **Se cuentan los fallos** como los de un inicio de sesión: si no, esta ruta
   *   sería otro sitio donde adivinar la contraseña sin freno.
   * - **Las demás sesiones se cierran** y esta recibe un token nuevo. Si alguien
   *   más tenía la contraseña vieja, deja de entrar en el acto.
   */
  app.post(
    '/auth/password',
    { onRequest: [app.requireRole(...PASSWORD_ROLES)], ...strictLimit },
    async (request) => {
      const parsed = changePasswordSchema.safeParse(request.body);
      if (!parsed.success) {
        throw errors.invalidInput(
          `La contraseña nueva debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`,
        );
      }

      const person = await db
        .prepare('SELECT id, role, email, password_hash FROM people WHERE id = ?')
        .get(request.session!.sub) as
        | { id: string; role: Role; email: string | null; password_hash: string | null }
        | undefined;
      if (!person || !person.password_hash || !person.email) {
        throw errors.unauthorized();
      }

      const fingerprint = emailFingerprint(person.email);
      await guardLogins(db, fingerprint, request.ip);

      const { currentPassword, newPassword } = parsed.data;
      if (!(await verifyPassword(currentPassword, person.password_hash))) {
        await recordLoginFailure(db, fingerprint, request.ip);
        throw errors.wrongCurrentPassword();
      }

      if (newPassword === currentPassword) {
        throw errors.invalidInput('La contraseña nueva tiene que ser distinta de la actual.');
      }
      if (normalizeEmail(newPassword) === person.email) {
        throw errors.invalidInput('La contraseña no puede ser tu correo.');
      }

      await db.prepare(
        `UPDATE people
            SET password_hash = ?, session_version = session_version + 1
          WHERE id = ?`,
      ).run(await hashPassword(newPassword), person.id);
      await clearLoginFailures(db, fingerprint);

      request.log.warn({ role: person.role }, 'contraseña cambiada');
      return { token: await app.signSession(person.id, person.role) };
    },
  );

  /** Devuelve el perfil de la sesión actual. Sirve para reabrir la app. */
  app.get(
    '/auth/me',
    { onRequest: [app.requireSession] },
    async (request) => {
      const person = await findPersonById(db, request.session!.sub);
      if (!person) {
        throw errors.unauthorized();
      }
      return { profile: (await buildProfile(db, person)) };
    },
  );
}

function parseCode(body: unknown): { code: string } {
  const parsed = codeSchema.safeParse(body);
  if (!parsed.success) {
    throw errors.invalidInput('Revisa el código: son 8 caracteres del carné, los cuatro primeros del colegio.');
  }
  return parsed.data;
}

/**
 * Encuentra el código probando el hash de cada candidato.
 *
 * Se consultan solo los códigos que empiezan igual (la pista), no la tabla
 * entera: el hash lleva sal, así que no se puede buscar por igualdad directa.
 */
async function lookupCode(db: Database, rawCode: string, ip: string, schoolCode: string): Promise<CodeRow> {
  await guardAttempts(db, ip);

  const digits = normalizeCode(rawCode, schoolCode);
  if (!digits) {
    await recordFailure(db, ip);
    throw errors.invalidCode();
  }

  const hint = codeHint(digits);
  const candidates = await db
    .prepare(
      `SELECT id, person_id, code_hash, status,
              (status IN ('pendiente', 'entregado')
                AND created_at < alertic_now('-${CODE_TTL_MINUTES} minutes')) AS expired
         FROM registration_codes WHERE code_hint = ?`,
    )
    .all(hint) as unknown as CodeRow[];

  for (const candidate of candidates) {
    if (verifyCode(digits, candidate.code_hash)) {
      return candidate;
    }
  }

  await recordFailure(db, ip);
  throw errors.invalidCode();
}

/**
 * Freno de fuerza bruta que sobrevive a un reinicio del servidor.
 *
 * El límite por minuto del plugin frena una ráfaga; este frena a quien prueba
 * despacio durante horas.
 */
export async function guardAttempts(db: Database, ip: string): Promise<void> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS total FROM code_attempts
        WHERE ip = ? AND attempted_at > alertic_now(?)`,
    )
    .get(ip, `-${ATTEMPT_WINDOW_MINUTES} minutes`) as { total: number };

  if (row.total >= MAX_FAILED_ATTEMPTS) {
    throw errors.tooManyAttempts();
  }
}

export async function recordFailure(db: Database, ip: string): Promise<void> {
  await db.prepare('INSERT INTO code_attempts (ip) VALUES (?)').run(ip);
  // Se limpian los viejos para que la tabla no crezca sin fin.
  await db.prepare(
    `DELETE FROM code_attempts WHERE attempted_at < alertic_now('-1 day')`,
  ).run();
}

/**
 * Hash contra el que se compara cuando el correo no existe.
 *
 * Es el de una contraseña aleatoria que nadie conoce; nunca va a coincidir. Está
 * aquí solo para que verificar un correo inexistente cueste lo mismo que
 * verificar uno real, y el tiempo de respuesta no delate cuáles cuentas existen.
 *
 * Se calcula la primera vez que hace falta y se guarda: generarlo al arrancar
 * retrasaría el arranque del servidor medio segundo por algo que quizá nunca se
 * use.
 */
let decoy: Promise<string> | null = null;

function decoyHash(): Promise<string> {
  decoy ??= hashPassword(randomBytes(32).toString('hex'));
  return decoy;
}

/** Frena la fuerza bruta contra una cuenta y desde una dirección. */
async function guardLogins(db: Database, emailHash: string, ip: string): Promise<void> {
  const row = await db
    .prepare(
      `SELECT
         SUM(CASE WHEN email_hash = ? THEN 1 ELSE 0 END) AS por_cuenta,
         SUM(CASE WHEN ip = ? THEN 1 ELSE 0 END) AS por_ip
       FROM login_attempts
       WHERE attempted_at > alertic_now(?)`,
    )
    .get(emailHash, ip, `-${LOGIN_WINDOW_MINUTES} minutes`) as {
    por_cuenta: number | null;
    por_ip: number | null;
  };

  if ((row.por_cuenta ?? 0) >= MAX_FAILED_LOGINS || (row.por_ip ?? 0) >= MAX_FAILED_LOGINS) {
    throw errors.tooManyLogins();
  }
}

async function recordLoginFailure(db: Database, emailHash: string, ip: string): Promise<void> {
  await db.prepare('INSERT INTO login_attempts (email_hash, ip) VALUES (?, ?)').run(
    emailHash,
    ip,
  );
  await db.prepare(
    `DELETE FROM login_attempts WHERE attempted_at < alertic_now('-1 day')`,
  ).run();
}

/**
 * Borra los fallos de una cuenta que acaba de entrar bien.
 *
 * Sin esto, un docente que se equivoca nueve veces y acierta a la décima
 * quedaría a un error de que lo bloqueen el resto del cuarto de hora.
 */
async function clearLoginFailures(db: Database, emailHash: string): Promise<void> {
  await db.prepare('DELETE FROM login_attempts WHERE email_hash = ?').run(emailHash);
}
