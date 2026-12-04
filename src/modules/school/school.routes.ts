import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../../config.ts';
import { AppError } from '../../lib/errors.ts';
import { strictLimit } from '../../plugins/security.ts';

/**
 * Datos públicos del colegio.
 *
 * Existe para que la app no tenga que escribir en su código lo que es del
 * colegio: el nombre que se muestra al registrarse y el teléfono de coordinación
 * que ve un acudiente durante una emergencia. Si el colegio lo cambia, cambia en
 * el servidor, no en una versión nueva que 1.248 personas tendrían que instalar.
 */
export async function schoolRoutes(app: FastifyInstance, config: Config): Promise<void> {
  /** Para quien ya tiene sesión. */
  app.get('/school', { onRequest: [app.requireSession] }, async () => ({
    name: config.SCHOOL_NAME,
    city: config.SCHOOL_CITY,
    // `null` si no está configurado: la app lo dice, no inventa un número.
    phone: config.SCHOOL_PHONE ?? null,
  }));

  /**
   * ¿Este código de colegio existe? Es lo primero que escribe quien se registra:
   * son los cuatro primeros caracteres de su carné. Si coincide, la app muestra
   * el nombre del colegio para que la persona confirme que es el suyo antes de
   * escribir su código personal.
   *
   * Es público porque se usa antes de tener sesión. No revela nada que no esté
   * impreso en cada carné.
   */
  app.post('/school/check', strictLimit, async (request) => {
    const parsed = z
      .object({ code: z.string().trim().min(1).max(12) })
      .strict()
      .safeParse(request.body);

    const typed = parsed.success ? parsed.data.code.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
    if (typed !== config.SCHOOL_CODE) {
      throw new AppError(
        404,
        'colegio_no_encontrado',
        'Ese código de colegio no existe. Son los cuatro primeros caracteres de tu carné.',
      );
    }
    return { school: { name: config.SCHOOL_NAME, city: config.SCHOOL_CITY } };
  });
}
