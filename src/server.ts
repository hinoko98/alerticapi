import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';

/** Arranque del servidor. */
async function main(): Promise<void> {
  const config = loadConfig();
  const { app, watcher } = await buildApp(config);

  watcher.start();

  // Cierre ordenado: termina las conexiones abiertas (incluidos los flujos SSE)
  // antes de salir, en vez de cortarlas de golpe.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      app.log.info('cerrando servidor');
      void app.close().then(() => process.exit(0));
    });
  }

  await app.listen({ port: config.PORT, host: config.HOST });
}

main().catch((error: unknown) => {
  console.error('No se pudo arrancar ALERTIC API:');
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
