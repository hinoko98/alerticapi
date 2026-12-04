import type { Database } from '../../db/index.ts';
import type { Role } from '../../domain/constants.ts';
import { compareGroups, sortGroups } from '../../lib/groups.ts';

/**
 * Lee el perfil de una persona tal como lo necesita la app.
 *
 * El perfil **no incluye el código**: la persona acaba de escribirlo y ya lo
 * tiene. Devolverlo sería mandar una credencial de vuelta por la red sin
 * ninguna necesidad.
 */

interface PersonRow {
  id: string;
  full_name: string;
  role: Role;
  grade: string | null;
  shift: string | null;
  classroom: string | null;
  homeroom_teacher: string | null;
  meeting_point: string | null;
  phone: string | null;
  subject: string | null;
  homeroom_group: string | null;
  email: string | null;
}

export interface Profile {
  id: string;
  fullName: string;
  role: Role;
  grade?: string;
  shift?: string;
  classroom?: string;
  homeroomTeacher?: string;
  meetingPoint?: MeetingPoint;
  guardians?: Array<{ fullName: string; relationship: string }>;
  maskedPhone?: string;
  children?: Array<{ fullName: string; grade: string; shift: string }>;
  subject?: string;
  groups?: string[];
  homeroomGroup?: string;

  /** Correo con el que entra. Solo docentes y administradores tienen. */
  email?: string;

  /** Lo que le toca en una emergencia, si coordinación se lo asignó. */
  emergencyTask?: { title: string; detail: string | null };

  /** Cuántos estudiantes tiene cada grupo del docente, y en qué salón. */
  groupSummaries?: Array<{ grade: string; enrolled: number; classroom: string | null }>;

  /** Qué puede hacer un administrador. Se muestra en su perfil. */
  scope?: string;
}

export interface MeetingPoint {
  code: string;
  name: string;
  routeHint: string;
  distanceMeters: number;
  walkMinutes: number;
  onlyFor?: string;
  latitude?: number;
  longitude?: number;
}

export async function findPersonById(db: Database, id: string): Promise<PersonRow | null> {
  const row = await db
    .prepare('SELECT * FROM people WHERE id = ?')
    .get(id) as PersonRow | undefined;
  return row ?? null;
}

export async function loadMeetingPoint(
  db: Database,
  code: string | null,
): Promise<MeetingPoint | undefined> {
  if (!code) return undefined;

  const row = await db.prepare('SELECT * FROM meeting_points WHERE code = ?').get(code) as
    | {
        code: string;
        name: string;
        route_hint: string;
        distance_meters: number;
        walk_minutes: number;
        only_for_hazard: string | null;
        latitude: number | null;
        longitude: number | null;
      }
    | undefined;

  if (!row) return undefined;

  return {
    code: row.code,
    name: row.name,
    routeHint: row.route_hint,
    distanceMeters: row.distance_meters,
    walkMinutes: row.walk_minutes,
    ...(row.only_for_hazard ? { onlyFor: row.only_for_hazard } : {}),
    ...(row.latitude !== null && row.longitude !== null
      ? { latitude: row.latitude, longitude: row.longitude }
      : {}),
  };
}

/** Oculta los dígitos del medio: `310 ••• 4521`. */
function maskPhone(phone: string | null): string | undefined {
  if (!phone) return undefined;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 7) return undefined;
  return `${digits.slice(0, 3)} ••• ${digits.slice(-4)}`;
}

export async function buildProfile(db: Database, person: PersonRow): Promise<Profile> {
  const base = {
    id: person.id,
    fullName: person.full_name,
    role: person.role,
  };

  if (person.role === 'estudiante') {
    const guardians = await db
      .prepare(
        `SELECT p.full_name AS full_name, g.relationship AS relationship
           FROM guardianships g
           JOIN people p ON p.id = g.guardian_id
          WHERE g.student_id = ?
          ORDER BY g.relationship`,
      )
      .all(person.id) as unknown as Array<{ full_name: string; relationship: string }>;

    return {
      ...base,
      grade: person.grade ?? '',
      shift: person.shift ?? '',
      classroom: person.classroom ?? '',
      homeroomTeacher: person.homeroom_teacher ?? '',
      meetingPoint: (await loadMeetingPoint(db, person.meeting_point)),
      guardians: guardians.map((row) => ({
        fullName: row.full_name,
        relationship: row.relationship,
      })),
    };
  }

  if (person.role === 'acudiente') {
    const children = await db
      .prepare(
        `SELECT p.full_name AS full_name, p.grade AS grade, p.shift AS shift
           FROM guardianships g
           JOIN people p ON p.id = g.student_id
          WHERE g.guardian_id = ?
          ORDER BY p.grade DESC`,
      )
      .all(person.id) as unknown as Array<{
      full_name: string;
      grade: string | null;
      shift: string | null;
    }>;

    return {
      ...base,
      maskedPhone: maskPhone(person.phone),
      children: children.map((row) => ({
        fullName: row.full_name,
        grade: row.grade ?? '',
        shift: row.shift ?? '',
      })),
    };
  }

  if (person.role === 'administrador') {
    // Un administrador no tiene grupos ni asignatura: su alcance es el colegio
    // entero. Se devuelve dicho con palabras porque es lo que ve en su perfil,
    // y porque un campo vacío no explica nada.
    return {
      ...base,
      scope: 'Todo el instituto',
      ...(person.email ? { email: person.email } : {}),
    };
  }

  const groups = (
    await db
      .prepare('SELECT grade FROM teaching_assignments WHERE teacher_id = ?')
      .all(person.id) as unknown as Array<{ grade: string }>
  ).sort((a, b) => compareGroups(a.grade, b.grade));

  // Los números reales de cada grupo, en vez de dejarle a la app escribirlos. Se
  // piden los grupos que dicta y el que dirige, que pueden no coincidir.
  const grades = sortGroups(new Set([...groups.map((row) => row.grade), ...(person.homeroom_group ? [person.homeroom_group] : [])]));
  const summaries =
    grades.length === 0
      ? []
      : (await db
          .prepare(
            `SELECT grade, COUNT(*) AS enrolled, MIN(classroom) AS classroom
               FROM people
              WHERE role = 'estudiante' AND grade IN (${grades.map(() => '?').join(',')})
              GROUP BY grade`,
          )
          .all(...grades) as unknown as Array<{
          grade: string;
          enrolled: number;
          classroom: string | null;
        }>);

  const task = await db
    .prepare('SELECT title, detail FROM emergency_tasks WHERE person_id = ?')
    .get(person.id) as { title: string; detail: string | null } | undefined;

  return {
    ...base,
    ...(task ? { emergencyTask: { title: task.title, detail: task.detail } } : {}),
    subject: person.subject ?? '',
    groups: groups.map((row) => row.grade),
    ...(person.homeroom_group ? { homeroomGroup: person.homeroom_group } : {}),
    ...(person.email ? { email: person.email } : {}),
    groupSummaries: grades.map((grade) => {
      const found = summaries.find((row) => row.grade === grade);
      return { grade, enrolled: found?.enrolled ?? 0, classroom: found?.classroom ?? null };
    }),
  };
}
