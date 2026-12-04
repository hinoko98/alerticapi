import {
  createHash,
  randomBytes,
  randomInt,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';

/**
 * Contraseñas de docentes y administradores.
 *
 * ## Por qué no se reusa `hashCode`
 *
 * Un código de registro tiene ocho caracteres al azar de un alfabeto de 27: unas
 * 300 mil millones de combinaciones, y de un solo uso. Una contraseña la elige
 * una persona, y va a ser el nombre del colegio con un año detrás. Adivinarla no
 * cuesta lo mismo, así que el hash tiene que costar más: aquí se sube el
 * parámetro de coste de scrypt muy por encima del de los códigos.
 *
 * Cada verificación tarda unos cuatrocientos milisegundos. Es mucho a propósito:
 * quien se lleve la base de datos no puede probar millones de contraseñas por
 * segundo.
 *
 * Por eso mismo se usa la versión **asíncrona** de scrypt y no `scryptSync`. La
 * síncrona bloquea el bucle de eventos de Node: diez docentes entrando a la vez
 * dejarían el servidor congelado casi medio segundo cada uno, sin responder a
 * nadie más. En una app de emergencias eso significa que los «estoy bien» de un
 * salón entero se quedan esperando porque alguien está iniciando sesión. La
 * asíncrona hace el trabajo en el grupo de hilos y el servidor sigue atendiendo.
 */

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

/**
 * Coste de scrypt. `N` es el que manda: duplicarlo duplica tiempo y memoria.
 *
 * 2^16 con r=8 pide unos 64 MB por verificación. En un colegio hay decenas de
 * inicios de sesión al día, no miles por segundo, así que sobra el margen.
 */
const SCRYPT_N = 1 << 16;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;

/**
 * Tope de memoria que se le permite a scrypt.
 *
 * El consumo teórico es `128 * N * r` —unos 64 MB con estos parámetros—, pero
 * OpenSSL reserva algo más y rechaza el trabajo si el tope es exactamente esa
 * cuenta. Va al doble, que sigue siendo poco y deja margen.
 */
function maxMemoryFor(n: number, r: number): number {
  return 128 * n * r * 2;
}

/** Mínimo de caracteres. Corto frena poco; largo hace que la apunten en un papel. */
export const MIN_PASSWORD_LENGTH = 10;

/** Sin 0/O ni 1/I/L: una contraseña que se lee de un papel no puede confundirse. */
const TEMPORARY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * Contraseña temporal para una cuenta nueva o restablecida.
 *
 * La elige el servidor y no coordinación: una persona que inventa la contraseña
 * de otra termina escribiendo el nombre del colegio y el año. Doce caracteres de
 * un alfabeto de 31 son unos 59 bits, que con el coste de scrypt de arriba no se
 * adivinan. Se agrupan de a cuatro para que se pueda dictar por teléfono.
 *
 * Se entrega **una sola vez**, en la respuesta que la crea; después solo existe
 * el hash. Quien la recibe debe cambiarla desde su perfil.
 */
export function generateTemporaryPassword(): string {
  const chars: string[] = [];
  for (let i = 0; i < 12; i++) {
    chars.push(TEMPORARY_ALPHABET[randomInt(TEMPORARY_ALPHABET.length)]!);
  }
  return [chars.slice(0, 4), chars.slice(4, 8), chars.slice(8, 12)]
    .map((group) => group.join(''))
    .join('-');
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: maxMemoryFor(SCRYPT_N, SCRYPT_R),
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Compara en tiempo constante.
 *
 * Los parámetros de coste se leen del propio hash, no de las constantes de
 * arriba: así, el día que haya que subirlos, las contraseñas viejas se siguen
 * pudiendo verificar mientras se rehashean poco a poco.
 */
export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }

  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) {
    return false;
  }

  const salt = Buffer.from(parts[4]!, 'hex');
  const expected = Buffer.from(parts[5]!, 'hex');

  let actual: Buffer;
  try {
    actual = await scryptAsync(password, salt, expected.length, {
      N: n,
      r,
      p,
      maxmem: maxMemoryFor(n, r),
    });
  } catch {
    // Parámetros absurdos en un hash corrupto: no se verifica, no se revienta.
    return false;
  }

  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Normaliza un correo antes de compararlo o guardarlo.
 *
 * Sin esto, `Carlos@iic.edu.co` y `carlos@iic.edu.co` serían dos cuentas
 * distintas, y quien escribiera su correo con mayúscula al inicio —que es lo que
 * hace el teclado del celular— no podría entrar.
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Huella del correo para la tabla de intentos fallidos.
 *
 * Se guarda el hash y no el correo para que esa tabla no se convierta en un
 * directorio de las cuentas del colegio. No lleva sal a propósito: hay que poder
 * buscar por igualdad, y aquí no se protege un secreto sino un dato que ya se
 * conoce cuando se consulta.
 */
export function emailFingerprint(email: string): string {
  return createHash('sha256').update(normalizeEmail(email)).digest('hex');
}
