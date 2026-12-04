import { z } from 'zod';
import type { Config } from '../../config.ts';
import type { Database } from '../../db/index.ts';

/**
 * Ajustes de la vigilancia de amenazas.
 *
 * Los valores por omisión salen de la configuración del servidor (`.env`); lo
 * que coordinación cambie desde el panel se guarda en la base y manda sobre
 * ellos. Así el colegio afina los umbrales sin pedirle a nadie que reinicie el
 * servidor ni que toque un archivo.
 *
 * Es una zona sísmica y de ríos de montaña (Barbosa, sobre el río Suárez): los
 * valores de partida son conservadores a propósito. Un aviso de más cuesta un
 * clic de coordinación; un aviso de menos puede costar una evacuación tardía.
 */
export const hazardSettingsSchema = z.object({
  general: z.object({
    /** Cada cuántos minutos se consultan las fuentes. */
    pollMinutes: z.number().int().min(1).max(60),
  }),
  sismos: z.object({
    enabled: z.boolean(),
    /** Magnitud mínima que se considera aviso. */
    minMagnitude: z.number().min(2).max(8),
    /** Distancia máxima al colegio, en kilómetros. */
    radiusKm: z.number().int().min(10).max(1000),
  }),
  lluvia: z.object({
    enabled: z.boolean(),
    /** Milímetros esperados en las próximas 6 horas. */
    mmNext6h: z.number().min(5).max(300),
  }),
  creciente: z.object({
    enabled: z.boolean(),
    /** Lluvia acumulada (24 h pasadas + 6 h próximas) que activa la vigilancia. */
    rainMm: z.number().min(10).max(500),
    /** Cuántas veces el caudal normal del río se considera creciente súbita. */
    dischargeRatio: z.number().min(1.2).max(10),
  }),
});

export type HazardSettings = z.infer<typeof hazardSettingsSchema>;

/** Lo que se puede cambiar: cualquier parte de cualquier grupo. */
export const hazardSettingsPatchSchema = z
  .object({
    general: hazardSettingsSchema.shape.general.partial(),
    sismos: hazardSettingsSchema.shape.sismos.partial(),
    lluvia: hazardSettingsSchema.shape.lluvia.partial(),
    creciente: hazardSettingsSchema.shape.creciente.partial(),
  })
  .partial();

export type HazardSettingsPatch = z.infer<typeof hazardSettingsPatchSchema>;

export function defaultHazardSettings(config: Config): HazardSettings {
  return {
    general: { pollMinutes: Math.max(1, Math.round(config.HAZARD_POLL_MINUTES)) },
    sismos: {
      enabled: true,
      minMagnitude: 3.5,
      radiusKm: Math.min(1000, Math.max(10, Math.round(config.HAZARD_RADIUS_KM))),
    },
    lluvia: { enabled: true, mmNext6h: 15 },
    creciente: { enabled: true, rainMm: 60, dischargeRatio: 2 },
  };
}

const GROUPS = ['general', 'sismos', 'lluvia', 'creciente'] as const;

/** Los ajustes vigentes: los de la base sobre los valores por omisión. */
export async function loadHazardSettings(db: Database, config: Config): Promise<HazardSettings> {
  const settings = defaultHazardSettings(config);
  const rows = (await db
    .prepare('SELECT key, value FROM hazard_settings')
    .all()) as unknown as Array<{ key: string; value: string }>;

  for (const row of rows) {
    if (!(GROUPS as readonly string[]).includes(row.key)) continue;
    try {
      const stored = JSON.parse(row.value) as Record<string, unknown>;
      const group = row.key as (typeof GROUPS)[number];
      // Se mezcla campo por campo y se vuelve a validar: un valor viejo o
      // dañado en la base no puede tumbar la vigilancia, se ignora.
      const merged = { ...settings[group], ...stored };
      const parsed = hazardSettingsSchema.shape[group].safeParse(merged);
      if (parsed.success) {
        (settings as Record<string, unknown>)[group] = parsed.data;
      }
    } catch {
      // JSON dañado: se queda el valor por omisión.
    }
  }
  return settings;
}

/** Guarda los cambios y devuelve cómo quedaron los ajustes. */
export async function saveHazardSettings(
  db: Database,
  config: Config,
  patch: HazardSettingsPatch,
  personId: string,
): Promise<HazardSettings> {
  const current = await loadHazardSettings(db, config);

  for (const group of GROUPS) {
    const changes = patch[group];
    if (!changes || Object.keys(changes).length === 0) continue;
    const next = { ...current[group], ...changes };
    // Después de mezclar se valida completo: por ejemplo, que el radio siga
    // dentro de lo permitido.
    const parsed = hazardSettingsSchema.shape[group].parse(next);
    await db
      .prepare(
        `INSERT INTO hazard_settings (key, value, updated_by, updated_at)
         VALUES (?, ?, ?, alertic_now())
         ON CONFLICT (key) DO UPDATE
            SET value = excluded.value,
                updated_by = excluded.updated_by,
                updated_at = excluded.updated_at`,
      )
      .run(group, JSON.stringify(parsed), personId);
  }

  return loadHazardSettings(db, config);
}
