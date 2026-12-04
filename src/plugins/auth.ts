import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import jwt from '@fastify/jwt';
import type { Config } from '../config.ts';
import type { Database } from '../db/index.ts';
import type { Role } from '../domain/constants.ts';
import { errors } from '../lib/errors.ts';

/**
 * Lo que va dentro del token. Nada más: ni nombre, ni grado, ni celular.
 *
 * `sv` es la versión de sesión que tenía la persona al abrirla. Los tokens que se
 * firmaron antes de que existiera no lo traen y cuentan como versión 0, que es
 * con la que arranca todo el mundo: siguen valiendo hasta que alguien les cambie
 * la contraseña o el código.
 */
export interface SessionClaims {
  sub: string;
  role: Role;
  sv?: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    session?: SessionClaims;
  }
  interface FastifyInstance {
    requireSession: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<void>;
    requireRole: (
      ...roles: Role[]
    ) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /** Firma el token de una persona con su versión de sesión actual. */
    signSession: (personId: string, role: Role) => Promise<string>;
  }
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: SessionClaims;
    user: SessionClaims;
  }
}

export async function registerAuth(
  app: FastifyInstance,
  config: Config,
  db: Database,
): Promise<void> {
  await app.register(jwt, {
    secret: config.JWT_SECRET,
    sign: {
      expiresIn: config.JWT_EXPIRES_IN,
      iss: 'alertic',
      aud: 'alertic-app',
    },
    verify: {
      allowedIss: 'alertic',
      allowedAud: 'alertic-app',
    },
  });

  const versionOf = db.prepare('SELECT session_version FROM people WHERE id = ?');

  app.decorate('signSession', async (personId: string, role: Role) => {
    const row = await versionOf.get(personId) as { session_version: number } | undefined;
    return app.jwt.sign({ sub: personId, role, sv: row?.session_version ?? 0 });
  });

  /**
   * Exige una sesión válida.
   *
   * Además de la firma, se comprueba contra la base de datos que la persona
   * siga existiendo y que su sesión no se haya cerrado desde coordinación. Es una
   * consulta por clave primaria: cuesta microsegundos, y es lo único que permite
   * que «restablecer la contraseña» de verdad saque a quien la tenía.
   */
  app.decorate('requireSession', async (request: FastifyRequest) => {
    let claims: SessionClaims;
    try {
      claims = await request.jwtVerify<SessionClaims>();
    } catch {
      // No se detalla por qué falló: token vencido, firma mala o ausente dan la
      // misma respuesta.
      throw errors.unauthorized();
    }

    const row = await versionOf.get(claims.sub) as { session_version: number } | undefined;
    if (!row || row.session_version !== (claims.sv ?? 0)) {
      throw errors.unauthorized();
    }
    request.session = claims;
  });

  /**
   * Exige uno de los roles indicados.
   *
   * El rol sale del token que firmó el servidor, nunca de un campo que mande el
   * cliente. Esa es toda la diferencia entre un permiso y una sugerencia.
   */
  app.decorate(
    'requireRole',
    (...roles: Role[]) =>
      async (request: FastifyRequest, reply: FastifyReply) => {
        await app.requireSession(request, reply);
        if (!request.session || !roles.includes(request.session.role)) {
          throw errors.forbidden();
        }
      },
  );
}
