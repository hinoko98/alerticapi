/**
 * Cómo se escriben los datos personales en los logs.
 *
 * El mismo criterio que usa la app en `core/security/redaction.dart`. Los logs
 * del servidor de un colegio terminan en consolas de despliegue y capturas de
 * pantalla: ahí no puede quedar el nombre completo de un menor, su código ni su
 * celular.
 */
import { firstSurname } from './names.ts';

const MASK = '••••';

export function redactCode(value: string | null | undefined): string {
  if (!value) return MASK;
  const parts = value.split('-');
  if (parts.length < 3) return MASK;
  return `${parts[0]}-${parts[1]}-${MASK}`;
}

export function redactName(fullName: string | null | undefined): string {
  if (!fullName) return MASK;
  const parts = fullName.split(' ').filter(Boolean);
  if (parts.length === 0) return MASK;
  if (parts.length === 1) return `${parts[0]![0]!.toUpperCase()}.`;
  const surname = firstSurname(parts);
  return `${parts[0]![0]!.toUpperCase()}. ${surname[0]!.toUpperCase()}.`;
}

export function redactPhone(value: string | null | undefined): string {
  if (!value) return MASK;
  const digits = value.replace(/\D/g, '');
  if (digits.length < 7) return MASK;
  return `${digits.slice(0, 3)} ${MASK} ${digits.slice(-4)}`;
}

/**
 * Campos que nunca deben aparecer en un log, con el nombre que tienen en los
 * cuerpos de las peticiones. Lo usa el logger de Fastify.
 */
export const REDACTED_PATHS = [
  'req.body.code',
  'req.body.codigo',
  // Token del celular en Firebase. No es una credencial de la persona, pero con
  // él se le puede mandar una notificación: no tiene por qué quedar en un log.
  'req.body.token',
  '*.registration_tokens',
  '*.assertion',
  '*.access_token',
  '*.private_key',
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.token',
  '*.code_hash',
  '*.latitude',
  '*.longitude',
];
