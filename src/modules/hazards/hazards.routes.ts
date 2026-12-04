import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Config } from '../../config.ts';
import type { Database } from '../../db/index.ts';
import { hazardSchema } from '../../domain/constants.ts';
import { AppError, errors } from '../../lib/errors.ts';
import { alertBus } from '../alerts/alerts.events.ts';
import {
  hazardSettingsPatchSchema,
  loadHazardSettings,
  saveHazardSettings,
} from './hazards.settings.ts';
import type { PushService } from '../push/push.service.ts';
import { HAZARD_SOURCES, type HazardWatcher } from './hazards.watcher.ts';

/** Cuántos avisos manuales tolera el sistema de una misma persona. */
const MAX_MANUAL_PER_WINDOW = 3;
const WINDOW_MINUTES = 10;

const manualSchema = z.object({
  hazard: hazardSchema,
  headline: z.string().trim().min(3).max(80).optional(),
  detail: z.string().trim().min(3).max(240),
  suggestedLevel: z.enum(['amarilla', 'naranja', 'roja']).optional(),
});

const idParam = z.object({ id: z.string().min(1).max(128) });

const DEFAULT_HEADLINE: Record<string, string> = {
  incendio: 'Posible incendio reportado',
  sismo: 'Sismo sentido en el colegio',
  inundacion: 'Posible creciente o inundación',
  lluvia: 'Lluvia fuerte en la zona',
};

interface SignalRow {
  id: string;
  source: string;
  hazard: string;
  headline: string;
  detail: string;
  magnitude: number | null;
  distance_km: number | null;
  occurred_at: string;
  detected_at: string;
  status: string;
  alert_id: string | null;
  suggested_level: string | null;
  needs_approval: number | null;
  reported_by: string | null;
  approved_by: string | null;
  approved_at: string | null;
  note: string | null;
  reporter_name: string | null;
  approver_name: string | null;
}

/**
 * Avisos de amenazas, con la supervisión humana que piden.
 *
 * Hay dos clases:
 *
 * - **Automáticos** (sismos, lluvia, creciente súbita): los trae el servidor de
 *   fuentes externas. Cualquier docente o coordinación puede revisarlos y
 *   decidir si se convierten en alerta o se descartan.
 * - **Escritos por una persona** (un incendio, que ninguna API detecta): llevan
 *   una segunda llave. Quien los escribe no puede aprobarlos; tiene que hacerlo
 *   **otra** persona, docente o coordinación, antes de que se pueda emitir la
 *   alerta. Un error o una broma de un solo teclado no evacúa el colegio.
 *
 * En ningún caso hay una alerta sin una persona que la emita.
 */
export async function hazardRoutes(
  app: FastifyInstance,
  db: Database,
  watcher: HazardWatcher,
  config: Config,
  push: PushService,
): Promise<void> {
  const reviewers = { onRequest: [app.requireRole('docente', 'administrador')] };
  const admin = { onRequest: [app.requireRole('administrador')] };

  const select = `
    SELECT s.id, s.source, s.hazard, s.headline, s.detail, s.magnitude, s.distance_km,
           s.occurred_at, s.detected_at, s.status, s.alert_id,
           r.suggested_level, r.needs_approval, r.reported_by, r.approved_by,
           r.approved_at, r.note,
           rp.full_name AS reporter_name, ap.full_name AS approver_name
      FROM hazard_signals s
      LEFT JOIN hazard_signal_reviews r ON r.signal_id = s.id
      LEFT JOIN people rp ON rp.id = r.reported_by
      LEFT JOIN people ap ON ap.id = r.approved_by`;

  const toDto = (row: SignalRow) => {
    const needsApproval = row.needs_approval === 1;
    return {
      id: row.id,
      source: row.source,
      hazard: row.hazard,
      headline: row.headline,
      detail: row.detail,
      magnitude: row.magnitude,
      distanceKm: row.distance_km,
      occurredAt: row.occurred_at,
      detectedAt: row.detected_at,
      status: row.status,
      alertId: row.alert_id,
      suggestedLevel: row.suggested_level,
      needsApproval,
      reportedBy: row.reporter_name,
      reportedById: row.reported_by,
      approvedBy: row.approver_name,
      approvedAt: row.approved_at,
      // Se puede convertir en alerta si no pide segunda llave o ya la tiene.
      canEmit: row.status === 'nueva' && (!needsApproval || row.approved_by !== null),
    };
  };

  const find = async (id: string): Promise<SignalRow> => {
    const row = (await db.prepare(`${select} WHERE s.id = ?`).get(id)) as SignalRow | undefined;
    if (!row) throw errors.notFound('ese aviso');
    return row;
  };

  app.get('/hazards/signals', reviewers, async (request) => {
    const status = z
      .enum(['nueva', 'atendida', 'descartada'])
      .catch('nueva')
      .parse((request.query as Record<string, unknown>)?.status);

    const rows = (await db
      .prepare(`${select} WHERE s.status = ? ORDER BY s.occurred_at DESC LIMIT 50`)
      .all(status)) as unknown as SignalRow[];

    return { signals: rows.map(toDto) };
  });

  /**
   * Un aviso escrito por una persona (un incendio, sobre todo).
   *
   * Nace pendiente de una segunda aprobación: ver el comentario del módulo.
   */
  app.post('/hazards/signals', reviewers, async (request, reply) => {
    const parsed = manualSchema.safeParse(request.body);
    if (!parsed.success) {
      throw errors.invalidInput(parsed.error.issues[0]?.message ?? 'El aviso viene incompleto.');
    }
    const input = parsed.data;
    const me = request.session!.sub;

    // Un freno por persona: un teclado que repite no puede llenar la bandeja de
    // quien tiene que decidir.
    const recent = (await db
      .prepare(
        `SELECT COUNT(*) AS total
           FROM hazard_signal_reviews r JOIN hazard_signals s ON s.id = r.signal_id
          WHERE r.reported_by = ? AND s.detected_at >= alertic_now('-${WINDOW_MINUTES} minutes')`,
      )
      .get(me)) as { total: number | string } | undefined;
    if (Number(recent?.total ?? 0) >= MAX_MANUAL_PER_WINDOW) {
      throw new AppError(
        429,
        'demasiados_avisos',
        'Ya enviaste varios avisos seguidos y están en revisión. Si es urgente, avisa en persona.',
      );
    }

    const id = randomUUID();
    const who = (await db.prepare('SELECT full_name FROM people WHERE id = ?').get(me)) as
      | { full_name: string }
      | undefined;

    await db
      .prepare(
        `INSERT INTO hazard_signals (id, source, hazard, headline, detail, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        'Reporte manual',
        input.hazard,
        input.headline ?? DEFAULT_HEADLINE[input.hazard] ?? 'Aviso manual',
        input.detail,
        new Date().toISOString(),
      );
    await db
      .prepare(
        `INSERT INTO hazard_signal_reviews (signal_id, suggested_level, reported_by, needs_approval)
         VALUES (?, ?, ?, 1)`,
      )
      .run(id, input.suggestedLevel ?? (input.hazard === 'incendio' ? 'roja' : 'naranja'), me);

    request.log.warn({ hazard: input.hazard, by: who?.full_name }, 'aviso manual pendiente de aprobación');
    alertBus.emitEvent({ type: 'aviso_externo', signalId: id });
    void push.notifyHazardSignal(id).catch((error: unknown) => {
      request.log.error({ err: error }, 'no se pudo notificar el aviso manual');
    });

    reply.code(201);
    return { signal: toDto(await find(id)) };
  });

  /**
   * La segunda llave: otra persona confirma que el aviso es real.
   *
   * No sirve para un aviso automático (ahí la persona que emite la alerta ya es
   * la supervisión) y nunca la puede dar quien lo escribió.
   */
  app.post('/hazards/signals/:id/approve', reviewers, async (request) => {
    const parsed = idParam.safeParse(request.params);
    if (!parsed.success) throw errors.invalidInput('Identificador inválido.');
    const note = z
      .object({ note: z.string().trim().max(160).optional() })
      .safeParse(request.body ?? {});
    const me = request.session!.sub;

    const row = await find(parsed.data.id);
    if (row.status !== 'nueva') {
      throw errors.conflict('Ese aviso ya se atendió o se descartó.');
    }
    if (row.needs_approval !== 1) {
      throw errors.conflict('Ese aviso viene de una fuente automática y no necesita aprobación.');
    }
    if (row.reported_by === me) {
      throw errors.forbidden('No puedes aprobar tu propio aviso: tiene que hacerlo otra persona.');
    }
    if (row.approved_by) {
      return { signal: toDto(row) };
    }

    await db
      .prepare(
        `UPDATE hazard_signal_reviews
            SET approved_by = ?, approved_at = alertic_now(), note = ?
          WHERE signal_id = ?`,
      )
      .run(me, note.success ? (note.data.note ?? null) : null, row.id);

    alertBus.emitEvent({ type: 'aviso_externo', signalId: row.id });
    return { signal: toDto(await find(row.id)) };
  });

  /** Se descarta un aviso que no amerita alerta; también quien lo escribió puede retirarlo. */
  app.post('/hazards/signals/:id/dismiss', reviewers, async (request) => {
    const parsed = idParam.safeParse(request.params);
    if (!parsed.success) {
      throw errors.invalidInput('Identificador inválido.');
    }

    const result = await db
      .prepare(
        `UPDATE hazard_signals SET status = 'descartada'
          WHERE id = ? AND status = 'nueva'`,
      )
      .run(parsed.data.id);

    if (result.changes === 0) {
      throw errors.notFound('ese aviso');
    }
    alertBus.emitEvent({ type: 'aviso_externo', signalId: parsed.data.id });
    return { ok: true };
  });

  /**
   * Convierte un aviso en alerta.
   *
   * Pasa por el mismo `POST /alerts` que cualquier alerta (validaciones, canal en
   * vivo y notificaciones push) en vez de repetir esa lógica: dos caminos para
   * emitir una alerta acaban comportándose distinto. Ahí se comprueba además que
   * el aviso tenga su segunda aprobación.
   */
  app.post('/hazards/signals/:id/alert', reviewers, async (request, reply) => {
    const parsed = idParam.safeParse(request.params);
    if (!parsed.success) throw errors.invalidInput('Identificador inválido.');
    const body = (request.body ?? {}) as Record<string, unknown>;

    const response = await app.inject({
      method: 'POST',
      url: '/alerts',
      headers: {
        authorization: request.headers.authorization ?? '',
        'content-type': 'application/json',
      },
      payload: { ...body, signalId: parsed.data.id },
    });

    reply.code(response.statusCode);
    return response.json();
  });

  /** Fuerza una consulta a las fuentes. Útil para probar y para un simulacro. */
  app.post('/hazards/poll', admin, async () => {
    await watcher.poll();
    return { ok: true };
  });

  /** Ajustes vigentes, estado de cada fuente y ubicación que se vigila. */
  app.get('/hazards/settings', reviewers, async () => {
    const settings = await loadHazardSettings(db, config);
    const runs = (await db
      .prepare('SELECT source, last_run_at, last_ok_at, last_error, last_count FROM hazard_source_runs')
      .all()) as unknown as Array<{
      source: string;
      last_run_at: string;
      last_ok_at: string | null;
      last_error: string | null;
      last_count: number;
    }>;

    return {
      settings,
      watching: config.HAZARD_WATCH_ENABLED,
      location: {
        name: config.SCHOOL_NAME,
        city: config.SCHOOL_CITY,
        latitude: config.SCHOOL_LATITUDE,
        longitude: config.SCHOOL_LONGITUDE,
      },
      sources: HAZARD_SOURCES.map((source) => {
        const run = runs.find((r) => r.source === source.key);
        const group = settings[source.key];
        return {
          key: source.key,
          label: source.label,
          enabled: group.enabled,
          lastRunAt: run?.last_run_at ?? null,
          lastOkAt: run?.last_ok_at ?? null,
          lastError: run?.last_error ?? null,
          lastCount: run?.last_count ?? 0,
        };
      }),
    };
  });

  /** Coordinación afina las fuentes y sus umbrales. */
  app.patch('/hazards/settings', admin, async (request) => {
    const parsed = hazardSettingsPatchSchema.safeParse(request.body);
    if (!parsed.success) {
      throw errors.invalidInput(parsed.error.issues[0]?.message ?? 'Los ajustes no son válidos.');
    }
    const settings = await saveHazardSettings(db, config, parsed.data, request.session!.sub);
    request.log.warn({ by: request.session!.sub }, 'ajustes de vigilancia cambiados');
    return { settings };
  });
}
