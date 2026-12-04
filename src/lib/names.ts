/**
 * El primer apellido de un nombre completo en español.
 *
 * Cuatro palabras o más: el primer apellido es la tercera («Laura Camila Pérez
 * Gómez»). Con tres: la segunda («Carlos Jaimes Duarte»). Es la misma regla que
 * `PersonName` en la app; si una cambia, la otra también.
 */
export function firstSurname(parts: string[]): string {
  return parts.length >= 4 ? parts[2]! : parts[1]!;
}

/**
 * Nombre corto para mostrar: el primer nombre y el primer apellido.
 *
 * Es lo que se le muestra a un estudiante como «director de grupo»:
 * `Carlos Jaimes`, no `Carlos Jaimes Duarte`.
 */
export function shortName(fullName: string): string {
  const parts = fullName.split(' ').filter(Boolean);
  if (parts.length < 2) {
    return parts[0] ?? '';
  }
  return `${parts[0]} ${firstSurname(parts)}`;
}
