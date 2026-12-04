import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Pone las credenciales de Firebase en el `.env` a partir del archivo JSON que
 * da la consola.
 *
 *   npm run fcm:set -- ruta/al/cuenta-de-servicio.json [ruta/a/google-services.json]
 *
 * Existe porque copiar la llave a mano es donde más se falla: viene en varias
 * líneas, hay que escribirla entre comillas con los saltos como `\n`, y una
 * comilla o un salto de más da un error de OpenSSL que no dice qué pasó. Esta
 * herramienta lee el archivo y escribe las tres variables bien.
 *
 * **Nunca imprime la llave.** Muestra el proyecto y el correo de la cuenta, que
 * no son secretos, y el largo de la llave para que se vea que no llegó vacía.
 */

const ENV_FILE = resolve(process.cwd(), '.env');
const KEYS = ['FCM_PROJECT_ID', 'FCM_CLIENT_EMAIL', 'FCM_PRIVATE_KEY'] as const;
const COMMENT = '# Firebase Cloud Messaging · escrito por `npm run fcm:set`';

/**
 * Corta la ejecución con un mensaje.
 *
 * Lanza en vez de llamar a `process.exit()`: en Windows, salir de golpe con
 * salida todavía pendiente de escribirse tumba Node con un «Assertion failed» de
 * libuv, que es un error feo para quien solo se equivocó de archivo.
 */
class Stop extends Error {}

function fail(message: string): never {
  throw new Stop(message);
}

function main(): void {
  const [serviceAccountPath, googleServicesPath] = process.argv.slice(2);
  if (!serviceAccountPath) {
    fail(
      'Falta la ruta del archivo de la cuenta de servicio.\n'
        + '  Uso: npm run fcm:set -- ruta/al/archivo.json [ruta/a/google-services.json]',
    );
  }
  if (!existsSync(serviceAccountPath)) {
    fail(`No existe el archivo: ${serviceAccountPath}`);
  }

  let account: Record<string, unknown>;
  try {
    account = JSON.parse(readFileSync(serviceAccountPath, 'utf8')) as Record<string, unknown>;
  } catch {
    return fail('Ese archivo no es un JSON válido. ¿Descargaste el correcto?');
  }

  // El otro archivo que da Firebase, `google-services.json`, se parece y se
  // confunde: tiene `project_info` y no `private_key`. Se dice claro.
  if ('project_info' in account && !('private_key' in account)) {
    fail(
      'Ese es el google-services.json (el de la app), no la clave de la cuenta de '
        + 'servicio.\n  La de la cuenta de servicio se genera en: Configuración del '
        + 'proyecto → Cuentas de servicio → Generar nueva clave privada.',
    );
  }

  const projectId = account.project_id;
  const clientEmail = account.client_email;
  const privateKey = account.private_key;

  if (account.type !== 'service_account') {
    fail('El archivo no es de una cuenta de servicio (falta "type": "service_account").');
  }
  if (
    typeof projectId !== 'string'
    || typeof clientEmail !== 'string'
    || typeof privateKey !== 'string'
  ) {
    fail('Al archivo le faltan project_id, client_email o private_key.');
  }
  if (!privateKey.includes('BEGIN PRIVATE KEY')) {
    fail('La private_key no tiene el formato esperado.');
  }

  // Que el proyecto de la app y el del servidor sean el mismo. Es el error
  // clásico: la app se registra en un proyecto y la llave del servidor se
  // descarga de otro, y todo parece bien hasta que ninguna notificación llega.
  if (googleServicesPath) {
    if (!existsSync(googleServicesPath)) {
      fail(`No existe el archivo: ${googleServicesPath}`);
    }
    let services: { project_info?: { project_id?: string } };
    try {
      services = JSON.parse(readFileSync(googleServicesPath, 'utf8')) as typeof services;
    } catch {
      return fail('google-services.json no es un JSON válido.');
    }
    const appProject = services.project_info?.project_id;
    if (appProject && appProject !== projectId) {
      fail(
        `El proyecto no coincide:\n  la app (google-services.json) es de «${appProject}»\n`
          + `  la llave del servidor es de   «${projectId}»\n`
          + '  Tienen que ser del mismo proyecto de Firebase.',
      );
    }
    console.log(`✓ La app y el servidor son del mismo proyecto (${projectId}).`);
  }

  // La llave en una sola línea, con los saltos escritos como \n y entre
  // comillas: es como la lee `config.ts`.
  const escapedKey = privateKey.replace(/\r?\n/g, '\\n');
  const block = [
    COMMENT,
    `FCM_PROJECT_ID=${projectId}`,
    `FCM_CLIENT_EMAIL=${clientEmail}`,
    `FCM_PRIVATE_KEY="${escapedKey}"`,
    '',
  ].join('\n');

  const current = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf8') : '';

  // Se quitan las líneas anteriores de FCM —y el comentario que las encabeza—
  // para que correrlo dos veces no deje variables duplicadas, donde gana la
  // última sin que nadie lo note.
  const kept = current
    .split(/\r?\n/)
    .filter((line) => !KEYS.some((key) => line.startsWith(`${key}=`)))
    .filter((line) => line !== COMMENT);

  writeFileSync(ENV_FILE, `${kept.join('\n').replace(/\n+$/, '')}\n\n${block}`, 'utf8');

  console.log('\n✓ Credenciales de Firebase guardadas en .env');
  console.log(`    proyecto : ${projectId}`);
  console.log(`    cuenta   : ${clientEmail}`);
  console.log(`    llave    : ${privateKey.length} caracteres (no se muestra)`);
  console.log('\nSiguiente paso:');
  console.log('  1. Borra el archivo que descargaste: esa llave puede mandarle una');
  console.log('     notificación a todos los celulares del colegio.');
  console.log('  2. Comprueba la conexión:  npm run fcm:check\n');
}

try {
  main();
} catch (error) {
  if (error instanceof Stop) {
    console.error(`\n✗ ${error.message}\n`);
    process.exitCode = 1;
  } else {
    throw error;
  }
}
