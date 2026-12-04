import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { errors } from '../../lib/errors.ts';
import type { PushService } from './push.service.ts';

/**
 * Registro de celulares para notificaciones.
 *
 * El token de Firebase identifica al dispositivo, no a la persona: sirve para
 * mandarle un aviso y para nada más. Aun así va con sesión, porque lo que se
 * guarda es *de quién* es ese celular, y eso decide qué notificaciones recibe.
 */

/**
 * Los tokens de Firebase son cadenas largas de caracteres de URL. No se acepta
 * cualquier texto: sin este filtro, alguien podría llenar la tabla con basura de
 * 60 KB por petición.
 */
const deviceSchema = z.object({
  token: z
    .string()
    .trim()
    .min(32, 'El token del dispositivo viene incompleto.')
    .max(1024)
    .regex(/^[A-Za-z0-9_:.~%-]+$/, 'El token del dispositivo no tiene el formato esperado.'),
  platform: z.enum(['android', 'ios']),
});

const removeSchema = deviceSchema.pick({ token: true });

/**
 * Límite propio para estas rutas.
 *
 * Un celular registra su token una vez al abrir sesión y alguna más si Firebase
 * lo renueva. Diez por hora es holgado para eso y corta a quien intente usar la
 * ruta para llenar la base de datos.
 */
const deviceLimit = {
  config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
};

export async function pushRoutes(
  app: FastifyInstance,
  push: PushService,
): Promise<void> {
  /**
   * Registra este celular.
   *
   * Idempotente: mandar el mismo token dos veces no crea dos filas ni manda dos
   * notificaciones. La app lo llama al entrar y cada vez que Firebase le cambia
   * el token, sin llevar la cuenta de si ya lo había mandado.
   */
  app.post(
    '/devices',
    { onRequest: [app.requireSession], ...deviceLimit },
    async (request) => {
      const parsed = deviceSchema.safeParse(request.body);
      if (!parsed.success) {
        throw errors.invalidInput(
          parsed.error.issues[0]?.message ?? 'Los datos del dispositivo vienen mal.',
        );
      }

      const session = request.session!;
      await push.registerDevice(
        session.sub,
        // El rol sale del token firmado por el servidor. Si viniera en el cuerpo,
        // cualquiera se suscribiría al tema de docentes.
        session.role,
        parsed.data.token,
        parsed.data.platform,
      );

      return { ok: true, pushActivo: push.enabled };
    },
  );

  /**
   * Da de baja este celular. Se llama al cerrar sesión.
   *
   * El token va en el cuerpo y no en la URL a propósito: las rutas quedan en los
   * logs de acceso y en los de cualquier proxy del colegio.
   */
  app.delete(
    '/devices',
    { onRequest: [app.requireSession], ...deviceLimit },
    async (request) => {
      const parsed = removeSchema.safeParse(request.body);
      if (!parsed.success) {
        throw errors.invalidInput('Falta el token del dispositivo.');
      }

      // Solo puede borrar un token suyo: la consulta lleva su propio id.
      await push.unregisterDevice(request.session!.sub, parsed.data.token);
      return { ok: true };
    },
  );
}
