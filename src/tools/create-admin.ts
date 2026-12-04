import { randomUUID } from 'node:crypto';
import { openDatabase } from '../db/index.ts';
import { generateTemporaryPassword, hashPassword, normalizeEmail } from '../lib/passwords.ts';

/**
 * Crea (o restablece) la cuenta de un administrador.
 *
 *   npm run admin:create -- coordinacion@iic.edu.co "Nombre Apellido Apellido"
 *
 * Es la **única** forma de tener un primer administrador: el sistema arranca sin
 * nadie, y las demás cuentas las crea coordinación desde el panel. Por eso no hay
 * una contraseña de fábrica que alguien pueda conocer: la elige esta herramienta,
 * al azar, y se imprime **una sola vez**. En la base de datos solo queda el hash.
 *
 * Si el correo ya es de un administrador, le **restablece la contraseña** y cierra
 * sus sesiones: sirve para quien se quedó sin acceso. Si es de otra persona, se
 * niega: convertir a un docente en administrador no se hace con un script.
 *
 * Usa `DATABASE_URL` (o `DATABASE_DIR` con PGlite) del entorno o de `.env`, igual que el servidor.
 */
class Stop extends Error {}

function fail(message: string): never {
  throw new Stop(message);
}

async function main(): Promise<void> {
  const [rawEmail, rawName] = process.argv.slice(2);
  if (!rawEmail || !rawName) {
    fail(
      'Uso: npm run admin:create -- correo@colegio.edu.co "Nombre Apellido Apellido"',
    );
  }

  const email = normalizeEmail(rawEmail);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
    fail('Ese correo no parece un correo.');
  }
  const fullName = rawName.trim().replace(/\s+/g, ' ');
  if (fullName.split(' ').length < 2 || fullName.length > 120) {
    fail('Escribe el nombre y al menos un apellido, entre comillas.');
  }

  const file = process.env.DATABASE_URL ?? process.env.DATABASE_DIR ?? './data/pglite';
  const db = await openDatabase(file);

  try {
    const password = generateTemporaryPassword();
    const hash = await hashPassword(password);

    const existing = await db
      .prepare('SELECT id, role FROM people WHERE email = ?')
      .get(email) as { id: string; role: string } | undefined;

    if (existing && existing.role !== 'administrador') {
      fail(`Ese correo ya es de una cuenta de ${existing.role}. Usa otro.`);
    }

    if (existing) {
      await db.prepare(
        `UPDATE people SET password_hash = ?, full_name = ?,
                           session_version = session_version + 1
          WHERE id = ?`,
      ).run(hash, fullName, existing.id);
      await db.prepare('DELETE FROM login_attempts').run();
    } else {
      await db.prepare(
        `INSERT INTO people (id, full_name, role, email, password_hash)
         VALUES (?, ?, 'administrador', ?, ?)`,
      ).run(randomUUID(), fullName, email, hash);
    }

    console.log(existing ? 'Contraseña restablecida.' : 'Administrador creado.');
    console.log('');
    console.log(`  Base de datos  ${file}`);
    console.log(`  Nombre         ${fullName}`);
    console.log(`  Correo         ${email}`);
    console.log(`  Contraseña     ${password}`);
    console.log('');
    console.log('Guárdala ahora: no se vuelve a mostrar. Cámbiala al entrar, desde');
    console.log('Cuenta → Cambiar contraseña.');
  } finally {
    await db.close();
  }
}

main().catch((error: unknown) => {
  // `exitCode` y no `process.exit()`: en Windows, salir de golpe con salida
  // pendiente tumba Node con un «Assertion failed» de libuv.
  console.error(error instanceof Stop ? error.message : error);
  process.exitCode = 1;
});
