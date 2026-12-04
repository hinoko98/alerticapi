import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import type { Config } from './config.ts';
import { openDatabase, type Database } from './db/index.ts';
import { AppError } from './lib/errors.ts';
import { REDACTED_PATHS } from './lib/redact.ts';
import { registerAuth } from './plugins/auth.ts';
import { registerSecurity } from './plugins/security.ts';
import { alertRoutes } from './modules/alerts/alerts.routes.ts';
import { authRoutes } from './modules/auth/auth.routes.ts';
import { guardianLinkRoutes } from './modules/auth/guardian-link.routes.ts';
import { communityRoutes } from './modules/community/community.routes.ts';
import { coordinationRoutes } from './modules/coordination/coordination.routes.ts';
import { drillRoutes } from './modules/drills/drills.routes.ts';
import { meRoutes } from './modules/me/me.routes.ts';
import { groupRoutes } from './modules/groups/groups.routes.ts';
import { childrenRequestRoutes } from './modules/me/children-requests.routes.ts';
import { evacuationSupportRoutes } from './modules/me/evacuation-support.routes.ts';
import { riskRoutes } from './modules/risks/risks.routes.ts';
import { supportRoutes } from './modules/support/support.routes.ts';
import { directoryRoutes } from './modules/community/directory.routes.ts';
import { hazardRoutes } from './modules/hazards/hazards.routes.ts';
import { incidentRoutes } from './modules/incidents/incidents.routes.ts';
import { HazardWatcher } from './modules/hazards/hazards.watcher.ts';
import { protocolRoutes } from './modules/protocols/protocols.routes.ts';
import { schoolRoutes } from './modules/school/school.routes.ts';
import { pushRoutes } from './modules/push/push.routes.ts';
import { PushService } from './modules/push/push.service.ts';

export interface BuiltApp {
  app: FastifyInstance;
  db: Database;
  watcher: HazardWatcher;
  push: PushService;
}

export async function buildApp(config: Config): Promise<BuiltApp> {
  const app = Fastify({
    logger: {
      level: config.NODE_ENV === 'test' ? 'silent' : 'info',
      // Nada personal en los logs: ni códigos, ni tokens, ni coordenadas.
      redact: { paths: REDACTED_PATHS, censor: '••••' },
    },
    // Un cuerpo de 64 KB es de sobra para cualquier petición de esta API.
    // Limitarlo evita que alguien ocupe memoria del servidor mandando basura.
    bodyLimit: 64 * 1024,
    // Confía en el proxy solo si hay uno delante; sin esto `request.ip` sería
    // el del proxy y el límite de peticiones dejaría de distinguir clientes.
    trustProxy: config.NODE_ENV === 'production',
    disableRequestLogging: false,
  });

  const db = await openDatabase(config.DATABASE_URL ?? config.DATABASE_DIR);

  /*
   * Un POST sin cuerpo con `content-type: application/json` es válido.
   *
   * Fastify lo rechaza por defecto con un 400 («el cuerpo no puede estar
   * vacío»), y varias rutas de esta API no llevan cuerpo: finalizar una alerta,
   * dar acuse de lectura, descartar un aviso. Cualquier cliente que ponga la
   * cabecera siempre —un panel web, curl, una librería— no podría finalizar una
   * alerta, y una evacuación que no se puede terminar es un problema serio.
   *
   * Un JSON mal formado sigue siendo un 400: solo se tolera la ausencia.
   */
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (_request, body, done) => {
      const text = typeof body === 'string' ? body : body.toString('utf8');
      if (text.trim() === '') {
        done(null, undefined);
        return;
      }
      try {
        done(null, JSON.parse(text));
      } catch (error) {
        (error as { statusCode?: number }).statusCode = 400;
        done(error as Error, undefined);
      }
    },
  );

  await registerSecurity(app, config);
  await registerAuth(app, config, db);

  /**
   * Traductor de errores.
   *
   * Lo que no sea un error previsto sale como un 500 sin detalles: un mensaje
   * de PostgreSQL o una ruta de archivo le dice a un atacante cómo está hecho el
   * sistema. El detalle completo queda en el log del servidor.
   */
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      reply.code(error.statusCode);
      return { error: error.code, message: error.message };
    }

    if (error instanceof ZodError) {
      reply.code(400);
      return {
        error: 'entrada_invalida',
        message: 'Revisa los datos que enviaste.',
      };
    }

    // El limitador de peticiones lanza un objeto plano con su propia respuesta
    // ya armada. Se devuelve tal cual.
    if (isPlainApiError(error)) {
      reply.code(error.statusCode);
      return { error: error.error, message: error.message };
    }

    const statusCode =
      typeof error === 'object' && error !== null && 'statusCode' in error
        ? Number((error as { statusCode: unknown }).statusCode)
        : 0;

    if (statusCode === 429) {
      reply.code(429);
      return {
        error: 'demasiadas_solicitudes',
        message: 'Demasiadas solicitudes. Espera un momento.',
      };
    }

    // Un cuerpo malformado o un JSON roto son culpa de quien llama, no del
    // servidor: responden 4xx. Se registra el detalle pero no se devuelve, para
    // no describir por dentro cómo está hecha la API.
    if (statusCode >= 400 && statusCode < 500) {
      request.log.warn({ err: error }, 'petición mal formada');
      reply.code(statusCode);
      return {
        error: 'entrada_invalida',
        message: 'La solicitud viene mal formada.',
      };
    }

    request.log.error({ err: error }, 'error no controlado');
    reply.code(500);
    return {
      error: 'error_interno',
      message: 'Algo falló de nuestro lado. Intenta otra vez.',
    };
  });

  /** ¿Es un objeto de error ya armado, como el del limitador de peticiones? */
  function isPlainApiError(
    value: unknown,
  ): value is { statusCode: number; error: string; message: string } {
    return (
      typeof value === 'object' &&
      value !== null &&
      typeof (value as Record<string, unknown>).statusCode === 'number' &&
      typeof (value as Record<string, unknown>).error === 'string' &&
      typeof (value as Record<string, unknown>).message === 'string' &&
      !(value instanceof Error)
    );
  }

  app.setNotFoundHandler((_request, reply) => {
    reply.code(404);
    return { error: 'no_encontrado', message: 'Esa ruta no existe.' };
  });

  const watcher = new HazardWatcher(db, config, app.log);
  const push = new PushService(db, config, app.log);
  // Cada aviso automático nuevo llega al celular de docentes y coordinación.
  watcher.onNewSignal = (signalId) => {
    void push.notifyHazardSignal(signalId).catch((error: unknown) => {
      app.log.error({ err: error }, 'no se pudo notificar el aviso de amenaza');
    });
  };

  app.get('/health', async () => ({ ok: true, service: 'alerticapi' }));

  await authRoutes(app, db, config.SCHOOL_CODE);
  await guardianLinkRoutes(app, db, config);
  await alertRoutes(app, db, push);
  await coordinationRoutes(app, db, push);
  await pushRoutes(app, push);
  await incidentRoutes(app, db, push);
  await schoolRoutes(app, config);
  await protocolRoutes(app, db);
  await communityRoutes(app, db, config.SCHOOL_CODE, config.JWT_SECRET);
  await directoryRoutes(app, db, config.SCHOOL_CODE, config.JWT_SECRET);
  await hazardRoutes(app, db, watcher, config, push);
  await supportRoutes(app, db, push);
  await meRoutes(app, db);
  await evacuationSupportRoutes(app, db);
  await childrenRequestRoutes(app, db);
  await groupRoutes(app, db);
  await drillRoutes(app, db);
  await riskRoutes(app, db);

  app.addHook('onClose', async () => {
    watcher.stop();
    await db.close();
  });

  return { app, db, watcher, push };
}
