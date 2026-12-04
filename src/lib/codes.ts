import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import type { Database } from '../db/index.ts';

/**
 * Códigos de registro del colegio: `IICB-7K4P`.
 *
 * Son ocho caracteres en dos grupos de cuatro:
 *
 * - **Los cuatro primeros son del colegio** (`SCHOOL_CODE`): iguales para todos.
 *   Sirven para que un código de otro colegio, o uno mal copiado, se rechace
 *   antes de gastar tiempo en verificarlo.
 * - **Los cuatro últimos son de la persona**: aleatorios, únicos en el colegio.
 *
 * Se guardan hasheados, nunca en claro. Si alguien copia la base de datos no se
 * lleva credenciales utilizables: no puede registrarse haciéndose pasar por un
 * estudiante. Secretaría ve el código una sola vez, cuando lo genera.
 *
 * Ojo con lo que esto cuesta: la parte de la persona son 27⁴ ≈ 531 mil
 * combinaciones. Contra quien adivina en línea protegen el límite de intentos y
 * que el código sea de un solo uso; contra quien robara la base y probara
 * combinaciones sin conexión, el hash ya casi no protege. Por eso los códigos
 * deben revocarse una vez usados y la base debe tratarse como secreta.
 */

export const DEFAULT_SCHOOL_CODE = 'IICB';

/**
 * Cuánto vale un código sin usar. Pasada la hora, el código vence y coordinación
 * puede generar otro para esa persona.
 */
export const CODE_TTL_MINUTES = 60;

/** Fragmento de SQL: el código (alias `c`) sigue sin usar pero ya venció. */
export const CODE_EXPIRED_SQL = `(c.status IN ('pendiente', 'entregado')
    AND c.created_at < alertic_now('-${CODE_TTL_MINUTES} minutes'))`;
export const SCHOOL_CODE_LENGTH = 4;
const PERSON_LENGTH = 4;
const CODE_LENGTH = SCHOOL_CODE_LENGTH + PERSON_LENGTH;

/**
 * Alfabeto sin caracteres que se confunden al leerlos de un carné impreso: sin
 * 0/O, 1/I/L, 5/S, 8/B. Un código mal transcrito es una persona que no se
 * registra.
 */
const ALPHABET = '234679ACDEFGHJKMNPQRTUVWXYZ';

/** Genera el código de una persona, en claro. Solo se muestra una vez. */
export function generateCode(school: string): string {
  const bytes = randomBytes(PERSON_LENGTH);
  const person = Array.from(bytes, (byte) => ALPHABET[byte % ALPHABET.length]).join('');
  return `${school}-${person}`;
}

/**
 * Normaliza lo que escribió la persona.
 *
 * Acepta minúsculas, espacios y guiones, porque el código se copia de un carné
 * impreso y la gente lo escribe como puede. Devuelve los ocho caracteres, o
 * `null` si no tiene la forma correcta **o no empieza por el código del colegio**.
 */
export function normalizeCode(input: string, school: string): string | null {
  const cleaned = input.toUpperCase().replace(/[^A-Z0-9]/g, '');

  if (cleaned.length !== CODE_LENGTH || !cleaned.startsWith(school)) {
    return null;
  }
  return cleaned;
}

/** `IICB-7K4P` a partir de los ocho caracteres. */
export function formatCode(digits: string): string {
  return `${digits.slice(0, SCHOOL_CODE_LENGTH)}-${digits.slice(SCHOOL_CODE_LENGTH)}`;
}

/**
 * Hashea el código con scrypt.
 *
 * scrypt viene en Node, no necesita compilar nada, y está diseñado para ser
 * lento a propósito: aunque alguien se lleve la base de datos, probar códigos
 * por fuerza bruta le cuesta tiempo y memoria.
 */
export function hashCode(digits: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(digits, salt, 32);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Compara en tiempo constante.
 *
 * Una comparación normal se rinde en el primer carácter distinto, y medir esa
 * diferencia permite adivinar el código carácter por carácter.
 */
export function verifyCode(digits: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }

  const salt = Buffer.from(parts[1]!, 'hex');
  const expected = Buffer.from(parts[2]!, 'hex');
  const actual = scryptSync(digits, salt, expected.length);

  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Pista para ubicar un código sin recorrer toda la tabla: el colegio y los dos
 * primeros caracteres de la persona (`IICB-7K`). Secretaría la ve en la lista como
 * `IICB-7K••`; no alcanza para reconstruir el código.
 */
export function codeHint(digits: string): string {
  return `${digits.slice(0, SCHOOL_CODE_LENGTH)}-${digits.slice(SCHOOL_CODE_LENGTH, SCHOOL_CODE_LENGTH + 2)}`;
}

/**
 * Un código listo para guardar: el claro, su hash, su pista y su copia cifrada.
 *
 * La copia cifrada (`sealed`) existe para que coordinación pueda **ver** el código
 * mientras está vigente. Se cifra con una llave sacada de `JWT_SECRET`: quien se
 * lleve solo la base de datos no la puede abrir, pero quien tenga también el
 * secreto sí. Cambiar `JWT_SECRET` deja de mostrar los códigos pendientes (y se
 * generan otros); no afecta a los ya usados.
 */
export interface IssuedCode {
  code: string;
  hash: string;
  hint: string;
  sealed: string;
}

function vaultKey(secret: string): Buffer {
  return createHash('sha256').update(`alertic-codigos-v1:${secret}`).digest();
}

/** Cifra el código con AES-256-GCM: `v1$iv$tag$texto`, todo en hexadecimal. */
export function sealCode(code: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', vaultKey(secret), iv);
  const body = Buffer.concat([cipher.update(code, 'utf8'), cipher.final()]);
  return `v1$${iv.toString('hex')}$${cipher.getAuthTag().toString('hex')}$${body.toString('hex')}`;
}

/** Abre un código cifrado, o `null` si no se puede (otra llave, dato dañado). */
export function openCode(sealed: string | null | undefined, secret: string): string | null {
  if (!sealed) return null;
  const parts = sealed.split('$');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;

  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      vaultKey(secret),
      Buffer.from(parts[1]!, 'hex'),
    );
    decipher.setAuthTag(Buffer.from(parts[2]!, 'hex'));
    return Buffer.concat([
      decipher.update(Buffer.from(parts[3]!, 'hex')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Genera un código que no se parece a ninguno ya emitido.
 *
 * Con cuatro caracteres por persona los choques son posibles (cientos de personas
 * y 531 mil combinaciones). Dos personas con el mismo código completo se
 * registrarían con la cuenta de la otra, así que se compara contra los del mismo
 * grupo de pista y se reintenta. El hash lleva sal, de modo que no se puede
 * buscar por igualdad: se verifica contra los pocos candidatos del grupo.
 */
export async function issueUniqueCode(db: Database, school: string, secret: string): Promise<IssuedCode> {
  const sameHint = db.prepare('SELECT code_hash FROM registration_codes WHERE code_hint = ?');

  for (let attempt = 0; attempt < 50; attempt += 1) {
    const code = generateCode(school);
    const digits = normalizeCode(code, school)!;
    const hint = codeHint(digits);

    const taken = (await sameHint.all(hint) as unknown as Array<{ code_hash: string }>).some((row) =>
      verifyCode(digits, row.code_hash),
    );
    if (!taken) {
      return { code, hash: hashCode(digits), hint, sealed: sealCode(code, secret) };
    }
  }
  throw new Error('No se pudo generar un código único: el colegio agotó sus combinaciones.');
}
