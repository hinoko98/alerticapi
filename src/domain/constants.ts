import { z } from 'zod';

/**
 * Vocabulario compartido con la app.
 *
 * Los valores son exactamente los mismos que usa el front (`wire` en los enums
 * de Dart). Si aquí se agrega un nivel o una amenaza, hay que agregarlo allá:
 * la app rechaza a propósito lo que no reconoce, en vez de mostrar una alerta a
 * medias.
 */
export const ROLES = ['estudiante', 'docente', 'acudiente', 'administrador'] as const;
export const ALERT_LEVELS = ['amarilla', 'naranja', 'roja'] as const;
export const HAZARDS = ['lluvia', 'inundacion', 'sismo', 'incendio'] as const;
export const SAFETY_STATUSES = ['a_salvo', 'necesita_ayuda'] as const;
export const REPORTED_LOCATIONS = ['punto_encuentro', 'salon', 'fuera'] as const;

export type Role = (typeof ROLES)[number];
export type AlertLevel = (typeof ALERT_LEVELS)[number];
export type Hazard = (typeof HAZARDS)[number];

export const roleSchema = z.enum(ROLES);
export const alertLevelSchema = z.enum(ALERT_LEVELS);
export const hazardSchema = z.enum(HAZARDS);
export const safetyStatusSchema = z.enum(SAFETY_STATUSES);
export const reportedLocationSchema = z.enum(REPORTED_LOCATIONS);

/** Gravedad relativa. Se compara, no se muestra. */
export const LEVEL_SEVERITY: Record<AlertLevel, number> = {
  amarilla: 1,
  naranja: 2,
  roja: 3,
};

/** Solo la roja exige que cada persona responda. */
export function requiresResponse(level: AlertLevel): boolean {
  return level === 'roja';
}

/**
 * Quién puede emitir una alerta.
 *
 * Un estudiante o un acudiente jamás: pueden reportar lo que ven, y
 * coordinación decide si eso se convierte en una alerta para 1.248 personas.
 */
export const CAN_ISSUE_ALERTS: readonly Role[] = ['docente', 'administrador'];

/**
 * Quién entra con el código de un solo uso que da secretaría.
 *
 * Solo estudiantes y acudientes. Son mil doscientas personas que hay que
 * registrar en unos pocos días, y pedirles crear una cuenta con correo sería
 * pedirle un correo a un niño de sexto y a una madre que quizá no tiene uno.
 * El código resuelve eso: se imprime en el carné y se usa una vez.
 */
export const CODE_ROLES: readonly Role[] = ['estudiante', 'acudiente'];

/**
 * Quién entra con correo y contraseña.
 *
 * Los que pueden **emitir una alerta para todo el colegio**. Un código impreso
 * es una credencial que se queda sobre un escritorio, se fotografía y no se
 * puede cambiar; una contraseña se cambia y no viaja en papel. Quien tiene el
 * poder de evacuar el instituto no entra con un papelito.
 */
export const PASSWORD_ROLES: readonly Role[] = ['docente', 'administrador'];

/** ¿Esta persona entra por código? */
export function usesCode(role: Role): boolean {
  return CODE_ROLES.includes(role);
}

/** ¿Esta persona entra con correo y contraseña? */
export function usesPassword(role: Role): boolean {
  return PASSWORD_ROLES.includes(role);
}
