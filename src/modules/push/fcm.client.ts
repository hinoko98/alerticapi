import { createSign } from 'node:crypto';

/**
 * Cliente de Firebase Cloud Messaging (HTTP v1).
 *
 * No usa `firebase-admin`. Ese paquete trae más de cuarenta dependencias para
 * hacer dos cosas que aquí se hacen en un archivo: firmar un JWT y llamar a dos
 * URLs. En un proyecto que corre en un computador del colegio, cada dependencia
 * es superficie de ataque y trabajo de mantenimiento; `node:crypto` y `fetch`
 * ya vienen con Node.
 *
 * El flujo es el que documenta Google:
 *  1. Se firma un JWT con la llave privada de la cuenta de servicio.
 *  2. Se cambia ese JWT por un token de acceso de una hora.
 *  3. Con ese token se llama a `messages:send`.
 */

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const IID_URL = 'https://iid.googleapis.com/iid/v1';

export interface FcmCredentials {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

/** Un mensaje, ya armado como lo espera la API v1. */
export interface FcmMessage {
  /** A un dispositivo concreto. Excluyente con `topic`. */
  token?: string;
  /** A todos los suscritos a un tema. Excluyente con `token`. */
  topic?: string;
  /**
   * Carga útil. Solo datos, sin bloque `notification`: la notificación la
   * construye la app, que es la única que sabe si este celular es de un
   * estudiante (hay que taparle la pantalla) o de un acudiente (no).
   */
  data: Record<string, string>;
  android: {
    priority: 'high' | 'normal';
    /** Cuánto vale la pena seguir intentando. Una alerta tardía es ruido. */
    ttl: string;
    collapseKey?: string;
  };
  /**
   * iOS no entrega mensajes solo-datos de forma confiable, así que para iOS sí
   * va un texto visible. Este bloque lo ignora Android por completo.
   */
  apns?: Record<string, unknown>;
}

/** Por qué no se pudo entregar a un dispositivo. */
export type FcmFailure =
  /** El token ya no existe: la app se desinstaló o se reinstaló. Hay que borrarlo. */
  | { kind: 'token_muerto'; token: string }
  /** Falló el envío pero el token puede seguir bueno: red, cuota, Firebase caído. */
  | { kind: 'temporal'; token: string; detail: string };

export class FcmClient {
  private readonly credentials: FcmCredentials;
  private accessToken: string | null = null;
  private accessTokenExpiresAt = 0;
  /** Una sola renovación en vuelo, aunque lleguen veinte envíos a la vez. */
  private pendingToken: Promise<string> | null = null;

  constructor(credentials: FcmCredentials) {
    this.credentials = credentials;
  }

  /**
   * Comprueba que las credenciales sirven, **sin enviar nada a nadie**.
   *
   * Hace dos cosas: pide un token de acceso (eso prueba que la llave privada es
   * buena y pertenece a esa cuenta de servicio) y manda un mensaje con
   * `validate_only`, que Firebase revisa por completo —proyecto, permisos, API
   * activada— pero no entrega. Así se puede verificar la conexión antes de que
   * exista un solo celular registrado.
   */
  async verify(): Promise<void> {
    await this.post(
      `https://fcm.googleapis.com/v1/projects/${this.credentials.projectId}/messages:send`,
      {
        validate_only: true,
        message: { topic: 'alertic-verificacion', data: { tipo: 'verificacion' } },
      },
    );
  }

  /** Envía a un tema. Una petición para miles de celulares. */
  async sendToTopic(topic: string, message: Omit<FcmMessage, 'token' | 'topic'>): Promise<void> {
    await this.post(`https://fcm.googleapis.com/v1/projects/${this.credentials.projectId}/messages:send`, {
      message: { ...message, topic },
    });
  }

  /**
   * Envía a dispositivos concretos.
   *
   * La API v1 quitó el envío múltiple, así que va uno por uno en tandas: sin
   * tanda, quinientos envíos simultáneos agotan los sockets del proceso. Un
   * fallo nunca interrumpe a los demás.
   */
  async sendToTokens(
    tokens: readonly string[],
    message: Omit<FcmMessage, 'token' | 'topic'>,
    batchSize = 20,
  ): Promise<FcmFailure[]> {
    const url = `https://fcm.googleapis.com/v1/projects/${this.credentials.projectId}/messages:send`;
    const failures: FcmFailure[] = [];

    for (let i = 0; i < tokens.length; i += batchSize) {
      const batch = tokens.slice(i, i + batchSize);
      const results = await Promise.allSettled(
        batch.map((token) => this.post(url, { message: { ...message, token } })),
      );

      results.forEach((result, index) => {
        if (result.status === 'fulfilled') return;
        const token = batch[index]!;
        const error = result.reason as unknown;
        failures.push(
          isDeadToken(error)
            ? { kind: 'token_muerto', token }
            : { kind: 'temporal', token, detail: describe(error) },
        );
      });
    }

    return failures;
  }

  /**
   * Suscribe dispositivos a un tema.
   *
   * Lo hace el servidor, no la app. Si la app eligiera su propio tema, alguien
   * con el celular modificado se suscribiría al de docentes. El tema se deriva
   * del rol que tiene la persona en la matrícula, que es lo que decide aquí.
   */
  async subscribe(tokens: readonly string[], topic: string): Promise<void> {
    if (tokens.length === 0) return;
    await this.iid('batchAdd', tokens, topic);
  }

  async unsubscribe(tokens: readonly string[], topic: string): Promise<void> {
    if (tokens.length === 0) return;
    await this.iid('batchRemove', tokens, topic);
  }

  private async iid(
    operation: 'batchAdd' | 'batchRemove',
    tokens: readonly string[],
    topic: string,
  ): Promise<void> {
    const accessToken = await this.getAccessToken();
    const response = await fetch(`${IID_URL}:${operation}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
        access_token_auth: 'true',
      },
      body: JSON.stringify({
        to: `/topics/${topic}`,
        registration_tokens: [...tokens],
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      throw new FcmError(response.status, await safeText(response));
    }
  }

  private async post(url: string, body: unknown): Promise<void> {
    const accessToken = await this.getAccessToken();
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      // En una emergencia, esperar más de diez segundos por una notificación no
      // sirve: para entonces la alerta ya llegó por el canal SSE.
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      throw new FcmError(response.status, await safeText(response));
    }
  }

  /**
   * Token de acceso, renovado antes de vencer.
   *
   * Google lo da por una hora; se renueva a los 55 minutos para no quedarse con
   * uno vencido justo cuando hay que mandar la alerta.
   */
  private async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.accessTokenExpiresAt) {
      return this.accessToken;
    }
    this.pendingToken ??= this.requestAccessToken().finally(() => {
      this.pendingToken = null;
    });
    return this.pendingToken;
  }

  private async requestAccessToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const assertion = signJwt(
      {
        iss: this.credentials.clientEmail,
        scope: SCOPE,
        aud: TOKEN_URL,
        iat: now,
        exp: now + 3600,
      },
      this.credentials.privateKey,
    );

    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      throw new FcmError(response.status, await safeText(response));
    }

    const payload = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
    };

    if (!payload.access_token) {
      throw new FcmError(500, 'Google no devolvió token de acceso');
    }

    this.accessToken = payload.access_token;
    this.accessTokenExpiresAt = Date.now() + (payload.expires_in ?? 3600) * 1000 - 300_000;
    return this.accessToken;
  }
}

/** Error de Firebase. El cuerpo va recortado: no se registra completo. */
export class FcmError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, detail: string) {
    super(`FCM respondió ${statusCode}: ${detail.slice(0, 300)}`);
    this.name = 'FcmError';
    this.statusCode = statusCode;
  }
}

/**
 * Firma un JWT RS256 a mano.
 *
 * Son tres partes en base64url separadas por punto, y la firma es la de las dos
 * primeras. `crypto` hace lo único difícil.
 */
function signJwt(claims: Record<string, unknown>, privateKey: string): string {
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify(claims));
  const signature = createSign('RSA-SHA256')
    .update(`${header}.${payload}`)
    .sign(privateKey, 'base64url');
  return `${header}.${payload}.${signature}`;
}

function base64Url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

/**
 * ¿El token está muerto?
 *
 * Firebase responde 404 `UNREGISTERED` cuando la app se desinstaló, y 400
 * `INVALID_ARGUMENT` cuando el token está mal formado. En los dos casos no vale
 * la pena reintentar: se borra de la tabla.
 */
function isDeadToken(error: unknown): boolean {
  return error instanceof FcmError && (error.statusCode === 404 || error.statusCode === 400);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'error desconocido';
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '(sin cuerpo)';
  }
}
