import { z } from 'zod';

/**
 * Configuración del servidor, leída del entorno y validada al arrancar.
 *
 * Si algo falta o viene mal, el proceso no levanta. Es preferible que el
 * servidor no arranque a que arranque con un secreto por defecto y el colegio
 * crea que está protegido.
 */
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('0.0.0.0'),

  /**
   * Conexión a PostgreSQL (la cadena de Supabase: Project Settings → Database →
   * Connection string). Sin ella el servidor usa PGlite, un PostgreSQL embebido
   * en la carpeta `DATABASE_DIR`: sirve para desarrollar sin instalar nada, no
   * para producción.
   */
  DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, 'DATABASE_URL debe empezar por postgresql://')
    .optional(),

  /** Carpeta de PGlite cuando no hay `DATABASE_URL`. `memory://` en pruebas. */
  DATABASE_DIR: z.string().default('./data/pglite'),

  /**
   * Secreto para firmar los tokens. Mínimo 32 caracteres: un secreto corto se
   * rompe por fuerza bruta y con él se falsifica cualquier sesión, incluida la
   * de un docente que puede evacuar el colegio.
   */
  JWT_SECRET: z
    .string()
    .min(32, 'JWT_SECRET debe tener al menos 32 caracteres'),

  /** Duración de la sesión. Corta a propósito. */
  JWT_EXPIRES_IN: z.string().default('12h'),

  /**
   * Orígenes que pueden llamar a la API, separados por coma. El panel del
   * colegio es uno de ellos. La app móvil no manda `Origin`, así que no
   * necesita estar aquí.
   */
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((value) => value.split(',').map((origin) => origin.trim())),

  /**
   * Teléfono de coordinación, que ve el acudiente durante una emergencia.
   *
   * Opcional a propósito y **sin valor por omisión**: un número inventado en
   * pantalla, con un acudiente preocupado, es peor que ninguno. Sin él, la app
   * dice que el colegio no publicó uno.
   */
  SCHOOL_PHONE: z.string().trim().max(30).optional(),

  /**
   * Los cuatro primeros caracteres de todos los códigos de registro: `IICB` en
   * `IICB-7K4P`. Cambiarlo invalida los carnés ya impresos.
   */
  SCHOOL_CODE: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{4}$/, 'SCHOOL_CODE son 4 letras o números')
    .default('IICB'),

  /**
   * Aprobar sola la vinculación de un acudiente cuyo documento ya figura en la
   * matrícula como acudiente de ese estudiante. Apagado por omisión: el documento
   * no es un secreto, y con esto encendido quien lo conozca entra como acudiente
   * y ve dónde está el estudiante. Con esto apagado, coordinación aprueba cada
   * solicitud en el panel.
   */
  GUARDIAN_AUTO_APPROVE: z
    .string()
    .default('false')
    .transform((value) => value === 'true'),

  /** Nombre y ciudad del colegio, que la app muestra al validar su código. */
  SCHOOL_NAME: z.string().trim().min(3).max(80).default('Instituto Integrado de Comercio'),
  SCHOOL_CITY: z.string().trim().min(2).max(80).default('Barbosa, Santander'),

  /** Coordenadas del colegio, para medir qué tan cerca ocurre una amenaza. */
  SCHOOL_LATITUDE: z.coerce.number().default(5.9337),
  SCHOOL_LONGITUDE: z.coerce.number().default(-73.6216),

  /** Radio en kilómetros dentro del cual un sismo se considera relevante. */
  HAZARD_RADIUS_KM: z.coerce.number().positive().default(300),

  /** Cada cuánto se consultan las fuentes externas, en minutos. */
  HAZARD_POLL_MINUTES: z.coerce.number().positive().default(5),

  /** Apagar la consulta a fuentes externas (útil en pruebas y sin internet). */
  HAZARD_WATCH_ENABLED: z
    .string()
    .default('true')
    .transform((value) => value !== 'false'),

  /*
   * Credenciales de Firebase Cloud Messaging.
   *
   * Van opcionales a propósito: sin ellas el servidor arranca igual y las
   * alertas siguen llegando por el canal SSE, que es el que usa la app cuando
   * está abierta. Lo único que falta es la notificación con el celular guardado
   * en el bolsillo. Así se puede desarrollar y probar todo el sistema sin
   * cuenta de Firebase, y el colegio la conecta cuando la tenga.
   *
   * Las tres salen del archivo JSON de la cuenta de servicio que da la consola
   * de Firebase. Ese archivo NO va al repositorio.
   */
  FCM_PROJECT_ID: z.string().min(1).optional(),
  FCM_CLIENT_EMAIL: z.string().email().optional(),

  /**
   * Llave privada RSA de la cuenta de servicio.
   *
   * En un `.env` los saltos de línea se escriben `\n`; aquí se devuelven a
   * saltos reales, porque `crypto` no firma con una llave de una sola línea.
   */
  FCM_PRIVATE_KEY: z
    .string()
    .min(1)
    .optional()
    .transform((value) => value?.replace(/\\n/g, '\n')),
});

export type Config = Omit<z.infer<typeof schema>, 'CORS_ORIGINS'> & {
  CORS_ORIGINS: string[];
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);

  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Configuración inválida:\n${detail}`);
  }

  return parsed.data;
}
