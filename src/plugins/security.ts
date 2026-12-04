import type { FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import type { Config } from '../config.ts';

/**
 * Capa de seguridad que aplica a toda la API.
 *
 * Nada de esto es opcional: la API la va a llamar la app de 1.248 personas y un
 * panel web abierto en un computador del colegio.
 */
export async function registerSecurity(
  app: FastifyInstance,
  config: Config,
): Promise<void> {
  // Cabeceras defensivas. La API solo devuelve JSON, así que se puede ser
  // estricto: nada de scripts, nada de iframes, nada incrustable.
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginResourcePolicy: { policy: 'same-site' },
  });

  // Solo el panel del colegio manda `Origin`. La app móvil no, y por eso se
  // permiten peticiones sin origen; lo que no se permite es cualquier sitio web
  // llamando a la API desde el navegador de un tercero.
  await app.register(cors, {
    origin(origin, callback) {
      if (!origin || config.CORS_ORIGINS.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(new Error('Origen no permitido'), false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  });

  /*
   * Límite de peticiones (rate limiting).
   *
   * Este es el límite general. Las rutas de registro tienen el suyo, mucho más
   * estricto, porque ahí es donde alguien intentaría adivinar códigos.
   *
   * El límite se salta para las respuestas durante una alerta: si 1.100
   * estudiantes marcan «estoy bien» en el mismo minuto, eso no es un ataque, es
   * exactamente para lo que existe el sistema.
   */
  await app.register(rateLimit, {
    global: true,
    max: 120,
    timeWindow: '1 minute',
    allowList: (request) => request.url.startsWith('/alerts/') &&
      request.url.endsWith('/reports'),
    keyGenerator: (request) => request.ip,
    // El `statusCode` va dentro a propósito: el plugin lanza este objeto tal
    // cual, y sin él el manejador de errores no sabría que es un 429.
    errorResponseBuilder: () => ({
      statusCode: 429,
      error: 'demasiadas_solicitudes',
      message: 'Demasiadas solicitudes. Espera un momento. Si es una '
        + 'emergencia, avísale a un docente.',
    }),
  });
}

/**
 * Límite para las rutas donde se prueba un código.
 *
 * El número parece alto a propósito. En el colegio **todos salen por la misma
 * IP pública**: un salón de 35 estudiantes registrándose el mismo día es una
 * ráfaga legítima desde una sola dirección. Un límite de ocho intentos los
 * dejaría a todos por fuera.
 *
 * Contra la fuerza bruta protege otra cosa: de los 8 caracteres del código, los
 * 4 del colegio son públicos y los 4 de la persona (alfabeto de 27, unas 531 mil
 * combinaciones) son lo que hay que adivinar. Por eso lo que cuenta es que sea
 * de un solo uso y que los intentos **fallidos** se cuenten aparte en la base de
 * datos (ver `guardAttempts`). Este límite solo frena la ráfaga.
 */
export const strictLimit = {
  config: {
    rateLimit: {
      max: 40,
      timeWindow: '10 minutes',
    },
  },
};
