import { loadConfig } from '../config.ts';
import { FcmClient, FcmError } from '../modules/push/fcm.client.ts';

/**
 * Comprueba la conexión con Firebase, sin enviar nada a nadie.
 *
 *   npm run fcm:check
 *
 * Responde la pregunta que importa antes de tener un solo celular registrado:
 * «¿las credenciales del servidor sirven?». Y cuando no, dice **qué** pasó y qué
 * hacer, en vez de dejar el error crudo de Google.
 *
 * Termina con `process.exitCode` y no con `process.exit()`: en Windows salir de
 * golpe con salida pendiente tumba Node con un «Assertion failed» de libuv.
 */

async function main(): Promise<void> {
  const config = loadConfig();

  if (!config.FCM_PROJECT_ID || !config.FCM_CLIENT_EMAIL || !config.FCM_PRIVATE_KEY) {
    console.error('\n✗ Faltan credenciales de Firebase en el .env.');
    console.error('  Descarga la clave de la cuenta de servicio y corre:');
    console.error('    npm run fcm:set -- ruta/al/archivo.json\n');
    process.exitCode = 1;
    return;
  }

  console.log(`\nProbando Firebase con el proyecto «${config.FCM_PROJECT_ID}»…`);

  const client = new FcmClient({
    projectId: config.FCM_PROJECT_ID,
    clientEmail: config.FCM_CLIENT_EMAIL,
    privateKey: config.FCM_PRIVATE_KEY,
  });

  try {
    await client.verify();
    console.log('\n✓ Firebase respondió: las credenciales sirven.');
    console.log('  Las notificaciones ya pueden salir. Falta que un celular se registre');
    console.log('  (la app lo hace sola en el paso de permisos).\n');
  } catch (error) {
    console.error(`\n✗ ${explain(error)}\n`);
    process.exitCode = 1;
  }
}

/** Traduce el error de Google a lo que hay que hacer. */
function explain(error: unknown): string {
  if (!(error instanceof FcmError)) {
    // Sin respuesta de Google: casi siempre es la red de este equipo.
    return 'No se pudo hablar con Google. Revisa la conexión a internet de este '
      + `equipo.\n  Detalle: ${error instanceof Error ? error.message : String(error)}`;
  }

  const detail = error.message;

  if (/invalid_grant|Invalid JWT|invalid_scope|invalid_client/i.test(detail)) {
    return 'Google rechazó la llave. Pasa si la llave es vieja, se revocó o se '
      + 'copió mal.\n  Genera una nueva (Configuración del proyecto → Cuentas de '
      + 'servicio → Generar nueva clave privada)\n  y vuelve a correr `npm run fcm:set`.\n'
      + `  Detalle: ${detail}`;
  }
  if (
    error.statusCode === 403
    || /has not been used|SERVICE_DISABLED|PERMISSION_DENIED/i.test(detail)
  ) {
    return 'Firebase Cloud Messaging no está activado para este proyecto, o la '
      + 'cuenta de servicio no tiene permiso.\n  En la consola de Google Cloud, '
      + 'activa «Firebase Cloud Messaging API» (la V1).\n'
      + `  Detalle: ${detail}`;
  }
  if (error.statusCode === 404) {
    return 'Firebase no encontró el proyecto. Revisa que FCM_PROJECT_ID sea el '
      + 'identificador del proyecto (no el nombre).\n'
      + `  Detalle: ${detail}`;
  }
  return detail;
}

await main();
