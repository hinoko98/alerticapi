/**
 * Errores que la API sabe explicar.
 *
 * Cada uno lleva el mensaje que verá la persona, en español y diciendo qué
 * hacer. Lo que no está aquí sale como un 500 genérico: un error inesperado no
 * debe filtrar nombres de tablas, rutas de archivos ni pilas de llamadas.
 */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const errors = {
  /**
   * Un código que no existe y uno que está mal escrito responden lo mismo, a
   * propósito: distinguirlos permitiría averiguar qué códigos existen probando.
   */
  invalidCode: () =>
    new AppError(
      401,
      'codigo_invalido',
      'Ese código no aparece en la matrícula. Revisa el carné o pídelo en secretaría.',
    ),

  codeAlreadyUsed: () =>
    new AppError(
      409,
      'codigo_usado',
      'Ese código ya se usó en otro celular. Pide uno nuevo en secretaría.',
    ),

  codeExpired: () =>
    new AppError(
      401,
      'codigo_vencido',
      'Ese código venció. Pide uno nuevo en secretaría.',
    ),

  tooManyAttempts: () =>
    new AppError(
      429,
      'demasiados_intentos',
      'Demasiados intentos. Espera unos minutos e inténtalo de nuevo.',
    ),

  unauthorized: () =>
    new AppError(401, 'sin_sesion', 'Tu sesión no vale. Vuelve a registrarte.'),

  /**
   * Correo o contraseña incorrectos.
   *
   * El mensaje no distingue cuál de los dos falló, a propósito: decir «ese
   * correo no existe» le confirma a quien prueba cuáles cuentas son reales.
   */
  invalidCredentials: () =>
    new AppError(
      401,
      'credenciales_invalidas',
      'Correo o contraseña incorrectos.',
    ),

  /**
   * El código apunta a alguien que no entra por código.
   *
   * Pasa si queda un código viejo de un docente en la base de datos. Se dice
   * claro qué hacer, porque quien lo escribe es una persona del colegio que no
   * tiene por qué saber que cambió la forma de entrar.
   */
  wrongAuthMethod: () =>
    new AppError(
      409,
      'metodo_incorrecto',
      'Los docentes y administradores entran con correo y contraseña, no con '
        + 'código. Usa «Ya tengo cuenta» en la pantalla de inicio.',
    ),

  tooManyLogins: () =>
    new AppError(
      429,
      'demasiados_intentos',
      'Demasiados intentos fallidos. Espera unos minutos e inténtalo de nuevo.',
    ),

  /**
   * La contraseña actual que escribió la persona al cambiarla no coincide.
   *
   * No es un 401 a propósito: el cliente interpreta un 401 como «tu sesión ya no
   * vale» y saca a la persona de la app, y aquí la sesión está bien: se equivocó
   * al escribir.
   */
  wrongCurrentPassword: () =>
    new AppError(400, 'contrasena_actual_incorrecta', 'La contraseña actual no es correcta.'),

  forbidden: (detail ='No tienes permiso para hacer eso.') =>
    new AppError(403, 'sin_permiso', detail),

  notFound: (what: string) =>
    new AppError(404, 'no_encontrado', `No encontramos ${what}.`),

  invalidInput: (detail: string) =>
    new AppError(400, 'entrada_invalida', detail),

  conflict: (detail: string) => new AppError(409, 'conflicto', detail),
};
