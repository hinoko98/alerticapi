import type { AddressInfo } from 'node:net';
import { buildApp, type BuiltApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { seed } from './seed.ts';

/**
 * Un servidor de verdad, en memoria, para las pruebas.
 *
 * Levanta la aplicación completa —seguridad, rutas, canal en vivo— con una base
 * de datos en memoria y la matrícula de prueba, en un puerto libre. Así lo que
 * se prueba es lo que corre en producción, no una versión simplificada, y
 * ninguna prueba toca los datos de nadie.
 *
 * Cada archivo de pruebas levanta el suyo: los códigos de registro son de un
 * solo uso, y una prueba que los quemara dejaría sin código a la siguiente.
 */
export interface TestServer {
  url: string;
  built: BuiltApp;
  close: () => Promise<void>;
}

export async function startServer(options: { seed?: boolean; env?: Record<string, string> } = {}): Promise<TestServer> {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_DIR: 'memory://',
    JWT_SECRET: 'una-llave-de-pruebas-que-tiene-mas-de-32-caracteres',
    // Sin consultar a USGS ni a Open-Meteo en cada prueba.
    HAZARD_WATCH_ENABLED: 'false',
    ...options.env,
  });

  const built = await buildApp(config);
  // Sin matrícula de prueba, el servidor queda como el de verdad el primer día:
  // vacío. Lo que se carga entonces lo carga coordinación desde el panel.
  if (options.seed ?? true) {
    await seed(built.db);
  }
  await built.app.listen({ port: 0, host: '127.0.0.1' });

  const { port } = built.app.server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    built,
    close: () => built.app.close(),
  };
}

export interface Reply<T = any> {
  status: number;
  body: T;
}

/** Llama a la API. Solo manda `content-type` cuando hay cuerpo. */
export function api(server: TestServer) {
  return async function call<T = any>(
    method: string,
    path: string,
    body?: unknown,
    token?: string,
  ): Promise<Reply<T>> {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';

    const response = await fetch(server.url + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      // Respuesta sin cuerpo.
    }
    return { status: response.status, body: parsed as T };
  };
}

export type Call = ReturnType<typeof api>;

/** Las cuentas y códigos de la matrícula de prueba. */
export const ACCOUNTS = {
  admin: { email: 'coordinacion@iic.edu.co', password: 'Barbosa2026Riesgo' },
  carlos: { email: 'carlos.jaimes@iic.edu.co', password: 'Contabilidad2026' }, // 10° B
  nubia: { email: 'nubia.silva@iic.edu.co', password: 'Matematicas2026' }, // 6° A y 7° B
} as const;

export const CODES = {
  laura: 'IICB-7K4P', // estudiante, 10° B
  sofia: 'IICB-8JK3', // estudiante, 10° B
  andres: 'IICB-9RT2', // estudiante, 6° A
  martha: 'IICB-3HW8', // acudiente de Laura y Andrés
  jorge: 'IICB-5BN6', // acudiente de Laura y Andrés
} as const;

export async function loginAs(
  call: Call,
  who: keyof typeof ACCOUNTS,
): Promise<{ token: string; profile: any }> {
  const { body } = await call('POST', '/auth/login', ACCOUNTS[who]);
  return { token: body.token, profile: body.profile };
}

export async function redeem(call: Call, who: keyof typeof CODES): Promise<string> {
  const { body } = await call('POST', '/auth/code/redeem', { code: CODES[who] });
  return body.token;
}

/** Una conexión abierta al canal en vivo, que junta lo que llegue. */
export interface LiveStream {
  events: any[];
  headers: Headers;
  status: number;
  close: () => void;
}

export async function openStream(
  server: TestServer,
  token: string,
  origin?: string,
): Promise<LiveStream> {
  const controller = new AbortController();
  const response = await fetch(`${server.url}/alerts/stream`, {
    headers: { authorization: `Bearer ${token}`, ...(origin ? { origin } : {}) },
    signal: controller.signal,
  });

  const events: any[] = [];
  void (async () => {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const chunk = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (chunk.startsWith('data:')) events.push(JSON.parse(chunk.slice(5).trim()));
        }
      }
    } catch {
      // Se cerró la conexión: es lo esperado al terminar la prueba.
    }
  })();

  return {
    events,
    headers: response.headers,
    status: response.status,
    close: () => controller.abort(),
  };
}

export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
