import type { Database } from '../../db/index.ts';
import type { AlertLevel, Hazard } from '../../domain/constants.ts';

/**
 * Lectura y escritura de alertas.
 *
 * Las instrucciones se guardan como JSON en una columna de texto: son una lista
 * corta que siempre se lee completa y nunca se consulta por separado, así que
 * una tabla aparte solo agregaría trabajo.
 */

export interface AlertRow {
  id: string;
  level: AlertLevel;
  hazard: Hazard;
  title: string;
  scope: string;
  meeting_point: string | null;
  instructions: string;
  coordinator_note: string | null;
  issued_by: string;
  issued_at: string;
  ended_at: string | null;
  source: string;
  is_drill: number;
}

export interface AlertDto {
  id: string;
  level: AlertLevel;
  hazard: Hazard;
  title: string;
  scope: string;
  meetingPoint: string | null;
  instructions: string[];
  coordinatorNote: string | null;
  issuedBy: string | null;
  issuedAt: string;
  endedAt: string | null;
  /** Es un simulacro, no una emergencia. */
  isDrill: boolean;
}

/** Convierte la fila a lo que entiende la app. */
export async function toDto(db: Database, row: AlertRow): Promise<AlertDto> {
  const issuer = await db
    .prepare('SELECT full_name FROM people WHERE id = ?')
    .get(row.issued_by) as { full_name: string } | undefined;

  return {
    id: row.id,
    level: row.level,
    hazard: row.hazard,
    title: row.title,
    scope: row.scope,
    meetingPoint: row.meeting_point,
    instructions: JSON.parse(row.instructions) as string[],
    coordinatorNote: row.coordinator_note,
    issuedBy: issuer?.full_name ?? null,
    issuedAt: toIso(row.issued_at),
    endedAt: row.ended_at ? toIso(row.ended_at) : null,
    isDrill: row.is_drill === 1,
  };
}

/** La base guarda `YYYY-MM-DD HH:MM:SS` en UTC; la app espera ISO-8601. */
function toIso(value: string): string {
  return `${value.replace(' ', 'T')}Z`;
}

export async function findActiveAlert(db: Database): Promise<AlertRow | null> {
  const row = await db
    .prepare(
      `SELECT * FROM alerts WHERE ended_at IS NULL
        ORDER BY issued_at DESC LIMIT 1`,
    )
    .get() as AlertRow | undefined;
  return row ?? null;
}

export async function findAlertById(db: Database, id: string): Promise<AlertRow | null> {
  const row = await db.prepare('SELECT * FROM alerts WHERE id = ?').get(id) as
    | AlertRow
    | undefined;
  return row ?? null;
}

export async function listHistory(db: Database, limit: number): Promise<AlertRow[]> {
  return await db
    .prepare('SELECT * FROM alerts ORDER BY issued_at DESC LIMIT ?')
    .all(limit) as unknown as AlertRow[];
}

/** Conteos que alimentan el tablero del colegio. */
export interface AlertBoard {
  safe: number;
  needHelp: number;
  noResponse: number;
  total: number;
  byGrade: Array<{
    grade: string;
    safe: number;
    needHelp: number;
    noResponse: number;
    total: number;
  }>;
  needHelpList: Array<{
    personId: string;
    fullName: string;
    grade: string | null;
    location: string;
    reportedAt: string;
    /** `herido`, `atrapado`, `otra_persona`, `otra_cosa`, o null si no dijo. */
    helpKind: string | null;
    helpDetails: string | null;
    /** Solo para coordinación: lo que la persona anotó para un brigadista. */
    medicalInfo?: string | null;
  }>;
  byMeetingPoint: Array<{ code: string; count: number }>;
}

export async function buildBoard(
  db: Database,
  alertId: string,
  options: { includeMedical?: boolean } = {},
): Promise<AlertBoard> {
  const totals = await db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN r.status = 'a_salvo' THEN 1 ELSE 0 END) AS safe,
         SUM(CASE WHEN r.status = 'necesita_ayuda' THEN 1 ELSE 0 END) AS need_help
       FROM people p
       LEFT JOIN safety_reports r
         ON r.person_id = p.id AND r.alert_id = ?
      WHERE p.role IN ('estudiante', 'docente')`,
    )
    .get(alertId) as { total: number; safe: number | null; need_help: number | null };

  const safe = totals.safe ?? 0;
  const needHelp = totals.need_help ?? 0;

  const byGrade = await db
    .prepare(
      `SELECT
         COALESCE(p.grade, 'Docentes') AS grade,
         COUNT(*) AS total,
         SUM(CASE WHEN r.status = 'a_salvo' THEN 1 ELSE 0 END) AS safe,
         SUM(CASE WHEN r.status = 'necesita_ayuda' THEN 1 ELSE 0 END) AS need_help
       FROM people p
       LEFT JOIN safety_reports r
         ON r.person_id = p.id AND r.alert_id = ?
      WHERE p.role IN ('estudiante', 'docente')
      GROUP BY COALESCE(p.grade, 'Docentes')
      ORDER BY grade`,
    )
    .all(alertId) as unknown as Array<{
    grade: string;
    total: number;
    safe: number | null;
    need_help: number | null;
  }>;

  const needHelpList = await db
    .prepare(
      `SELECT p.id AS person_id, p.full_name, p.grade, r.location, r.reported_at,
              r.help_kind, r.help_details, s.medical_info
         FROM safety_reports r
         JOIN people p ON p.id = r.person_id
         LEFT JOIN person_settings s ON s.person_id = p.id
        WHERE r.alert_id = ? AND r.status = 'necesita_ayuda'
        ORDER BY r.reported_at`,
    )
    .all(alertId) as unknown as Array<{
    person_id: string;
    full_name: string;
    grade: string | null;
    location: string;
    reported_at: string;
    help_kind: string | null;
    help_details: string | null;
    medical_info: string | null;
  }>;

  const byMeetingPoint = await db
    .prepare(
      `SELECT COALESCE(p.meeting_point, 'sin asignar') AS code, COUNT(*) AS count
         FROM safety_reports r
         JOIN people p ON p.id = r.person_id
        WHERE r.alert_id = ? AND r.location = 'punto_encuentro'
        GROUP BY COALESCE(p.meeting_point, 'sin asignar')
        ORDER BY count DESC`,
    )
    .all(alertId) as unknown as Array<{ code: string; count: number }>;

  return {
    safe,
    needHelp,
    noResponse: totals.total - safe - needHelp,
    total: totals.total,
    byGrade: byGrade.map((row) => ({
      grade: row.grade,
      total: row.total,
      safe: row.safe ?? 0,
      needHelp: row.need_help ?? 0,
      noResponse: row.total - (row.safe ?? 0) - (row.need_help ?? 0),
    })),
    needHelpList: needHelpList.map((row) => ({
      personId: row.person_id,
      fullName: row.full_name,
      grade: row.grade,
      location: row.location,
      reportedAt: toIso(row.reported_at),
      helpKind: row.help_kind,
      helpDetails: row.help_details,
      ...(options.includeMedical ? { medicalInfo: row.medical_info } : {}),
    })),
    byMeetingPoint,
  };
}

/** Lista de un grupo durante una alerta: lo que ve el docente. */
export async function buildRoster(
  db: Database,
  alertId: string,
  grade: string,
): Promise<Array<{
  personId: string;
  fullName: string;
  status: string | null;
  location: string | null;
  reportedAt: string | null;
  markedByTeacher: boolean;
}>> {
  const rows = await db
    .prepare(
      `SELECT p.id AS person_id, p.full_name, r.status, r.location, r.reported_at,
              r.reported_by
         FROM people p
         LEFT JOIN safety_reports r
           ON r.person_id = p.id AND r.alert_id = ?
        WHERE p.role = 'estudiante' AND p.grade = ?
        ORDER BY p.full_name`,
    )
    .all(alertId, grade) as unknown as Array<{
    person_id: string;
    full_name: string;
    status: string | null;
    location: string | null;
    reported_at: string | null;
    reported_by: string | null;
  }>;

  return rows.map((row) => ({
    personId: row.person_id,
    fullName: row.full_name,
    status: row.status,
    location: row.location,
    reportedAt: row.reported_at ? toIso(row.reported_at) : null,
    // `reported_by` solo se llena cuando no fue la propia persona.
    markedByTeacher: row.reported_by !== null,
  }));
}
