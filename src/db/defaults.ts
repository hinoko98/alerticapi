import type { Database } from './index.ts';

/**
 * La configuración mínima para que el sistema funcione en una base vacía.
 *
 * **No son datos de prueba ni datos del colegio**: no hay personas, ni alertas, ni
 * nombres de lugares inventados. Es lo que cualquier colegio necesita para que la
 * app no se rompa el primer día —un punto de encuentro al que mandar a un
 * estudiante y un protocolo por amenaza— y que coordinación reemplaza desde el
 * panel con lo suyo.
 *
 * Se instala **solo lo que falta** (`ON CONFLICT DO NOTHING`): lo que coordinación ya
 * editó no se pisa al reiniciar el servidor.
 */
const PROTOCOLS: Record<string, { before: string[]; during: string[]; after: string[] }> = {
  sismo: {
    before: ['Ubica la salida más cercana a tu salón', 'Aprende dónde queda tu punto de encuentro'],
    during: [
      'Cúbrete bajo el pupitre hasta que pare',
      'Aléjate de ventanas y estantes',
      'No corras ni uses las escaleras mientras tiembla',
    ],
    after: ['Sal en fila con tu grupo', 'Ve a tu punto de encuentro y marca que estás bien'],
  },
  inundacion: {
    before: ['No cruces la quebrada cuando llueva fuerte'],
    during: ['Dirígete a la zona alta que indique tu docente', 'No intentes recuperar tus cosas'],
    after: ['Espera la autorización para volver a los salones'],
  },
  incendio: {
    before: ['Ubica los extintores de tu bloque'],
    during: ['Sal agachado si hay humo', 'No uses el ascensor ni vuelvas por nada'],
    after: ['Repórtate en el punto de encuentro'],
  },
  lluvia: {
    before: ['Revisa la alerta antes de salir del colegio'],
    during: ['Quédate bajo techo', 'No cruces el patio ni la quebrada'],
    after: ['Sigue las indicaciones de tu docente'],
  },
};

export async function installDefaults(db: Database): Promise<void> {
  await db.prepare(
    `INSERT INTO meeting_points
       (code, name, route_hint, distance_meters, walk_minutes, only_for_hazard)
     VALUES ('P1', 'Punto de encuentro principal',
             'Sigue las indicaciones de tu docente hasta el punto de encuentro.', 0, 0, NULL)
     ON CONFLICT DO NOTHING`,
  ).run();

  const insert = db.prepare(
    `INSERT INTO protocols (hazard, before_steps, during_steps, after_steps)
     VALUES (?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
  );
  for (const [hazard, steps] of Object.entries(PROTOCOLS)) {
    await insert.run(
      hazard,
      JSON.stringify(steps.before),
      JSON.stringify(steps.during),
      JSON.stringify(steps.after),
    );
  }
}
