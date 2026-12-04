/**
 * Orden natural de los grupos: `6° A` antes que `10° A`.
 *
 * Ordenar el texto pondría `10°` antes que `6°`, que es como los ve un docente en
 * su perfil y coordinación en el panel. Se compara el número y, a igual número,
 * la letra.
 */
export function compareGroups(a: string, b: string): number {
  const parse = (value: string) => {
    const match = /^(\d+)° (.+)$/.exec(value);
    return match ? ([Number(match[1]), match[2]!] as const) : ([Infinity, value] as const);
  };
  const [numberA, letterA] = parse(a);
  const [numberB, letterB] = parse(b);
  return numberA - numberB || letterA.localeCompare(letterB);
}

export function sortGroups(groups: Iterable<string>): string[] {
  return [...groups].sort(compareGroups);
}
