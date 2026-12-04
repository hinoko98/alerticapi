import type { FastifyBaseLogger } from 'fastify';
import type { Config } from '../../config.ts';
import type { Database } from '../../db/index.ts';
import { alertBus } from '../alerts/alerts.events.ts';
import {
  fetchEarthquakes,
  fetchFlashFloodRisk,
  fetchHeavyRain,
  type HazardSignal,
} from './hazards.sources.ts';
import { loadHazardSettings } from './hazards.settings.ts';

/** Las fuentes automáticas, con el nombre que ve coordinación. */
export const HAZARD_SOURCES = [
  { key: 'sismos', label: 'Sismos (USGS)' },
  { key: 'lluvia', label: 'Lluvia fuerte (Open-Meteo)' },
  { key: 'creciente', label: 'Creciente súbita o avalancha (Open-Meteo)' },
] as const;

export type HazardSourceKey = (typeof HAZARD_SOURCES)[number]['key'];

/**
 * Consulta las fuentes externas cada pocos minutos y guarda lo que encuentra.
 *
 * **Un aviso externo nunca emite una alerta por su cuenta.** Queda como
 * sugerencia en el panel del colegio, y una persona de coordinación o un docente
 * decide si se convierte en alerta. Un sismo M4.0 a 200 km se siente pero no
 * obliga a evacuar; evacuar un colegio con 1.248 personas tiene sus propios
 * riesgos y es una decisión humana, no de una API.
 *
 * Los umbrales y las fuentes activas los edita coordinación desde el panel; se
 * leen en cada ciclo, así que un cambio vale desde la siguiente consulta.
 */
export class HazardWatcher {
  private timer: NodeJS.Timeout | null = null;
  private controller: AbortController | null = null;
  private stopped = false;

  /** Se llama con cada aviso nuevo: lo usa el servidor para el push. */
  onNewSignal: ((signalId: string) => void) | null = null;

  private readonly db: Database;
  private readonly config: Config;
  private readonly log: FastifyBaseLogger;

  constructor(db: Database, config: Config, log: FastifyBaseLogger) {
    this.db = db;
    this.config = config;
    this.log = log;
  }

  start(): void {
    if (!this.config.HAZARD_WATCH_ENABLED) {
      this.log.info('vigilancia de amenazas externas desactivada');
      return;
    }
    this.stopped = false;
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.controller?.abort();
  }

  /**
   * Consulta y vuelve a programarse con el intervalo vigente: si coordinación
   * lo cambia, vale en el siguiente ciclo sin reiniciar nada.
   */
  private async loop(): Promise<void> {
    if (this.stopped) return;
    let minutes = this.config.HAZARD_POLL_MINUTES;
    try {
      await this.poll();
      minutes = (await loadHazardSettings(this.db, this.config)).general.pollMinutes;
    } catch (error) {
      this.log.warn({ err: error }, 'falló un ciclo de vigilancia');
    }
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.loop(), minutes * 60_000);
    // `unref` deja que el proceso termine aunque el temporizador siga vivo.
    this.timer.unref();
  }

  /** Una pasada por todas las fuentes activas. */
  async poll(): Promise<void> {
    this.controller?.abort();
    this.controller = new AbortController();
    const signal = this.controller.signal;

    const settings = await loadHazardSettings(this.db, this.config);
    const school = {
      latitude: this.config.SCHOOL_LATITUDE,
      longitude: this.config.SCHOOL_LONGITUDE,
    };

    // Las fuentes se consultan en paralelo y por separado: que el USGS esté
    // caído no puede dejar al colegio sin el pronóstico de lluvia.
    const jobs: Array<{ key: HazardSourceKey; run: () => Promise<HazardSignal[]> }> = [];
    if (settings.sismos.enabled) {
      jobs.push({
        key: 'sismos',
        run: () =>
          fetchEarthquakes(
            school,
            { radiusKm: settings.sismos.radiusKm, minMagnitude: settings.sismos.minMagnitude },
            signal,
          ),
      });
    }
    if (settings.lluvia.enabled) {
      jobs.push({ key: 'lluvia', run: () => fetchHeavyRain(school, settings.lluvia.mmNext6h, signal) });
    }
    if (settings.creciente.enabled) {
      jobs.push({
        key: 'creciente',
        run: () =>
          fetchFlashFloodRisk(
            school,
            { rainMm: settings.creciente.rainMm, dischargeRatio: settings.creciente.dischargeRatio },
            signal,
          ),
      });
    }

    const results = await Promise.allSettled(jobs.map((job) => job.run()));

    for (const [index, result] of results.entries()) {
      const key = jobs[index]!.key;
      if (result.status === 'rejected') {
        const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
        this.log.warn({ err: result.reason }, `no se pudo consultar la fuente ${key}`);
        await this.recordRun(key, null, message);
        continue;
      }
      let created = 0;
      for (const found of result.value) {
        if (await this.save(found)) created += 1;
      }
      await this.recordRun(key, result.value.length, null);
      if (created > 0) this.log.info({ source: key, created }, 'avisos nuevos');
    }
  }

  /** Deja dicho cómo le fue a una fuente, para mostrarlo en el panel. */
  private async recordRun(key: HazardSourceKey, count: number | null, error: string | null): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO hazard_source_runs (source, last_run_at, last_ok_at, last_error, last_count)
         VALUES (?, alertic_now(), ?, ?, ?)
         ON CONFLICT (source) DO UPDATE
            SET last_run_at = excluded.last_run_at,
                last_ok_at = COALESCE(excluded.last_ok_at, hazard_source_runs.last_ok_at),
                last_error = excluded.last_error,
                last_count = COALESCE(?, hazard_source_runs.last_count)`,
      )
      .run(
        key,
        error === null ? new Date().toISOString() : null,
        error,
        count ?? 0,
        count,
      );
  }

  /** Guarda un aviso. Devuelve `false` si ya existía. */
  private async save(found: HazardSignal): Promise<boolean> {
    // El id de la fuente es la clave: si el mismo sismo aparece en dos ciclos,
    // no se duplica el aviso ni se molesta dos veces a coordinación.
    const existing = await this.db
      .prepare('SELECT id FROM hazard_signals WHERE id = ?')
      .get(found.externalId);

    if (existing) {
      return false;
    }

    await this.db
      .prepare(
        `INSERT INTO hazard_signals
           (id, source, hazard, headline, detail, magnitude, distance_km, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        found.externalId,
        found.source,
        found.hazard,
        found.headline,
        found.detail,
        found.magnitude ?? null,
        found.distanceKm ?? null,
        found.occurredAt,
      );

    await this.db
      .prepare(
        `INSERT INTO hazard_signal_reviews (signal_id, suggested_level, needs_approval)
         VALUES (?, ?, 0)`,
      )
      .run(found.externalId, found.suggestedLevel ?? null);

    this.log.warn(
      { source: found.source, hazard: found.hazard },
      `aviso externo: ${found.headline}`,
    );
    alertBus.emitEvent({ type: 'aviso_externo', signalId: found.externalId });
    this.onNewSignal?.(found.externalId);
    return true;
  }
}
