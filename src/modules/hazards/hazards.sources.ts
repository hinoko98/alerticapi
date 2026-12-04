/**
 * Fuentes externas de amenazas.
 *
 * Las dos son gratuitas y no piden llave de API, que es justo lo que necesita
 * un colegio público: nada que renovar, nada que pagar, nada que se caiga
 * cuando se acabe un plan.
 *
 * Quien consulta es **el servidor**, una vez cada pocos minutos. Si consultara
 * cada celular, serían 1.248 peticiones por ciclo, batería gastada y un bloqueo
 * por abuso casi seguro.
 */

export interface HazardSignal {
  /** Identificador estable de la fuente, para no repetir el mismo aviso. */
  externalId: string;
  source: string;
  hazard: 'sismo' | 'lluvia' | 'inundacion' | 'incendio';
  headline: string;
  detail: string;
  magnitude?: number;
  distanceKm?: number;
  /** Nivel que el sistema sugiere. Es solo una sugerencia: decide una persona. */
  suggestedLevel?: SuggestedLevel;
  occurredAt: string;
}

export type SuggestedLevel = 'amarilla' | 'naranja' | 'roja';

export interface SchoolLocation {
  latitude: number;
  longitude: number;
}

/** Distancia en kilómetros entre dos puntos (fórmula del haversine). */
export function distanceKm(
  a: SchoolLocation,
  b: SchoolLocation,
): number {
  const R = 6371;
  const toRad = (deg: number): number => (deg * Math.PI) / 180;

  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);

  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;

  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Qué nivel se sugiere para un sismo, según su magnitud y qué tan cerca ocurrió.
 *
 * Es una regla simple y a propósito conservadora, porque la magnitud sola no
 * dice cuánto se sintió: un M4.5 a 30 km se siente fuerte; el mismo a 250 km,
 * apenas. Se sugiere; una persona decide.
 */
export function classifyEarthquake(magnitude: number, distance: number): SuggestedLevel {
  if ((magnitude >= 5 && distance <= 100) || (magnitude >= 6 && distance <= 250)) {
    return 'roja';
  }
  if ((magnitude >= 4 && distance <= 100) || (magnitude >= 5 && distance <= 200) || magnitude >= 6) {
    return 'naranja';
  }
  return 'amarilla';
}

/** Un sismo más viejo que esto ya no pide una decisión: pasó hace horas. */
const QUAKE_MAX_AGE_MINUTES = 180;

/**
 * Sismos del USGS.
 *
 * Feed público en GeoJSON, actualizado cada minuto. Se usa el del último día
 * (no el de la última hora) para no perder uno si el servidor estuvo caído un
 * rato, y se descartan los de hace más de tres horas para que al arrancar no
 * aparezcan avisos viejos como si fueran nuevos. El id del sismo evita repetirlos.
 *
 * El Servicio Geológico Colombiano (SGC) publica los sismos locales con más
 * detalle, pero su feed es RSS y cambia de formato; el del USGS cubre Colombia
 * y es estable. Vale la pena sumar el del SGC más adelante como segunda fuente.
 */
export async function fetchEarthquakes(
  school: SchoolLocation,
  options: { radiusKm: number; minMagnitude: number },
  signal?: AbortSignal,
): Promise<HazardSignal[]> {
  const url =
    'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson';

  const response = await fetch(url, {
    headers: { accept: 'application/geo+json' },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    throw new Error(`USGS respondió ${response.status}`);
  }

  const body = (await response.json()) as {
    features?: Array<{
      id?: string;
      properties?: { mag?: number; place?: string; time?: number };
      geometry?: { coordinates?: number[] };
    }>;
  };

  const features = body.features ?? [];
  const signals: HazardSignal[] = [];
  const oldest = Date.now() - QUAKE_MAX_AGE_MINUTES * 60_000;

  for (const feature of features) {
    const magnitude = feature.properties?.mag;
    const coordinates = feature.geometry?.coordinates;
    const id = feature.id;
    const time = feature.properties?.time;

    // Se ignora en silencio lo que venga incompleto: una fuente externa no
    // tiene por qué tumbar el servidor del colegio.
    if (
      !id ||
      typeof magnitude !== 'number' ||
      typeof time !== 'number' ||
      !coordinates ||
      coordinates.length < 2
    ) {
      continue;
    }

    const epicentre = {
      longitude: coordinates[0]!,
      latitude: coordinates[1]!,
    };
    const distance = distanceKm(school, epicentre);

    if (magnitude < options.minMagnitude || distance > options.radiusKm || time < oldest) {
      continue;
    }

    signals.push({
      externalId: id,
      source: 'USGS',
      hazard: 'sismo',
      headline: `Sismo M${magnitude.toFixed(1)} a ${Math.round(distance)} km`,
      detail: feature.properties?.place ?? 'Sin ubicación reportada',
      magnitude,
      distanceKm: Math.round(distance),
      suggestedLevel: classifyEarthquake(magnitude, distance),
      occurredAt: new Date(time).toISOString(),
    });
  }

  return signals;
}

/**
 * Lluvia fuerte, de Open-Meteo.
 *
 * Gratis, sin llave, y con datos de precipitación hora a hora. Se mira lo que
 * viene en las próximas horas: una alerta amarilla por lluvia sirve para
 * decidir si se suspende la jornada, y eso se decide antes, no durante.
 *
 * El IDEAM es la fuente oficial para Colombia y es la que debería mandar para
 * niveles de quebradas; su servicio de datos abiertos exige más trámite, así
 * que queda como mejora.
 */
export async function fetchHeavyRain(
  school: SchoolLocation,
  mmThreshold = 15,
  signal?: AbortSignal,
): Promise<HazardSignal[]> {
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.searchParams.set('latitude', school.latitude.toFixed(4));
  url.searchParams.set('longitude', school.longitude.toFixed(4));
  url.searchParams.set('hourly', 'precipitation');
  url.searchParams.set('forecast_hours', '6');
  url.searchParams.set('timezone', 'America/Bogota');

  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    throw new Error(`Open-Meteo respondió ${response.status}`);
  }

  const body = (await response.json()) as {
    hourly?: { time?: string[]; precipitation?: number[] };
  };

  const times = body.hourly?.time ?? [];
  const values = body.hourly?.precipitation ?? [];
  if (times.length === 0 || times.length !== values.length) {
    return [];
  }

  const total = values.reduce((sum, value) => sum + (value ?? 0), 0);
  if (total < mmThreshold) {
    return [];
  }

  const peak = Math.max(...values);
  const day = times[0]!.slice(0, 13);

  return [
    {
      // Un aviso por franja horaria: si sigue lloviendo no se repite el mismo
      // aviso cada cinco minutos.
      externalId: `open-meteo-${day}`,
      source: 'Open-Meteo',
      hazard: 'lluvia',
      headline: `Lluvia fuerte: ${total.toFixed(0)} mm en las próximas 6 horas`,
      detail: `Pico de ${peak.toFixed(1)} mm/h. Revisar el nivel de la quebrada.`,
      suggestedLevel: total >= mmThreshold * 2 ? 'naranja' : 'amarilla',
      occurredAt: new Date().toISOString(),
    },
  ];
}

/** Lo que se sabe del río y de la lluvia para juzgar una creciente súbita. */
export interface FlashFloodReading {
  /** Lluvia acumulada: las últimas 24 horas más las próximas 6. */
  rainMm: number;
  /** Caudal típico reciente del río, o null si no hay dato. */
  baselineDischarge: number | null;
  /** Caudal más alto esperado en los próximos días, o null si no hay dato. */
  peakDischarge: number | null;
}

/**
 * Juzga si hay riesgo de creciente súbita («avalancha» de río o quebrada).
 *
 * Una creciente de montaña necesita dos cosas: mucha agua cayendo (o ya caída)
 * y un río que se esté poniendo por encima de lo normal. Con las dos se sube de
 * nivel; con solo la lluvia (cuando la fuente de caudales no responde) se avisa
 * un nivel más bajo, porque es lo que se puede afirmar con honestidad.
 */
export function assessFlashFlood(
  reading: FlashFloodReading,
  limits: { rainMm: number; dischargeRatio: number },
): { level: SuggestedLevel; ratio: number | null } | null {
  const ratio =
    reading.baselineDischarge && reading.baselineDischarge > 0 && reading.peakDischarge !== null
      ? reading.peakDischarge / reading.baselineDischarge
      : null;

  const rainHigh = reading.rainMm >= limits.rainMm;
  const rainExtreme = reading.rainMm >= limits.rainMm * 1.5;

  if (ratio !== null) {
    if (rainExtreme && ratio >= limits.dischargeRatio * 1.5) return { level: 'roja', ratio };
    if (rainHigh && ratio >= limits.dischargeRatio) return { level: 'naranja', ratio };
    // El río sube mucho aunque la lluvia local no sea extrema: llovió aguas arriba.
    if (ratio >= limits.dischargeRatio * 2) return { level: 'naranja', ratio };
    if (rainHigh && ratio >= 1.2) return { level: 'amarilla', ratio };
    return null;
  }

  if (rainExtreme) return { level: 'naranja', ratio: null };
  if (rainHigh) return { level: 'amarilla', ratio: null };
  return null;
}

function median(values: number[]): number | null {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Riesgo de creciente súbita, con la lluvia y el caudal del río de Open-Meteo.
 *
 * Open-Meteo ofrece las dos cosas gratis y sin llave: el pronóstico de lluvia y
 * el caudal modelado (GloFAS) de la cuenca donde queda el colegio. Es un modelo
 * global, no un sensor en el río: sirve para avisar y para que una persona
 * mire, no para afirmar que el río se desbordó. Por eso **es una sugerencia**.
 *
 * El IDEAM y la UNGRD son la fuente oficial para Colombia; su servicio de datos
 * abiertos exige más trámite y queda como mejora.
 */
export async function fetchFlashFloodRisk(
  school: SchoolLocation,
  limits: { rainMm: number; dischargeRatio: number },
  signal?: AbortSignal,
): Promise<HazardSignal[]> {
  const point = {
    latitude: school.latitude.toFixed(4),
    longitude: school.longitude.toFixed(4),
  };
  const init = { headers: { accept: 'application/json' }, ...(signal ? { signal } : {}) };

  // La lluvia es imprescindible: si no responde, se lanza el error y el panel
  // dice que esta fuente falló.
  const rainUrl = new URL('https://api.open-meteo.com/v1/forecast');
  rainUrl.searchParams.set('latitude', point.latitude);
  rainUrl.searchParams.set('longitude', point.longitude);
  rainUrl.searchParams.set('hourly', 'precipitation');
  rainUrl.searchParams.set('past_hours', '24');
  rainUrl.searchParams.set('forecast_hours', '6');
  rainUrl.searchParams.set('timezone', 'America/Bogota');

  const rainResponse = await fetch(rainUrl, init);
  if (!rainResponse.ok) {
    throw new Error(`Open-Meteo respondió ${rainResponse.status}`);
  }
  const rainBody = (await rainResponse.json()) as { hourly?: { precipitation?: Array<number | null> } };
  const rainMm = (rainBody.hourly?.precipitation ?? []).reduce<number>((sum, v) => sum + (v ?? 0), 0);

  // El caudal es un refuerzo: si falla, se sigue solo con la lluvia.
  let baseline: number | null = null;
  let peak: number | null = null;
  try {
    const floodUrl = new URL('https://flood-api.open-meteo.com/v1/flood');
    floodUrl.searchParams.set('latitude', point.latitude);
    floodUrl.searchParams.set('longitude', point.longitude);
    floodUrl.searchParams.set('daily', 'river_discharge');
    floodUrl.searchParams.set('past_days', '30');
    floodUrl.searchParams.set('forecast_days', '3');

    const floodResponse = await fetch(floodUrl, init);
    if (floodResponse.ok) {
      const body = (await floodResponse.json()) as { daily?: { river_discharge?: Array<number | null> } };
      const series = (body.daily?.river_discharge ?? []).map((v) => (typeof v === 'number' ? v : NaN));
      // Los primeros 30 valores son el pasado; el resto, hoy y el pronóstico.
      baseline = median(series.slice(0, 30));
      const ahead = series.slice(30).filter((v) => Number.isFinite(v));
      peak = ahead.length ? Math.max(...ahead) : null;
    }
  } catch {
    // Sin caudal se juzga solo por la lluvia.
  }

  const verdict = assessFlashFlood(
    { rainMm, baselineDischarge: baseline, peakDischarge: peak },
    limits,
  );
  if (!verdict) return [];

  const now = new Date();
  const bucket = `${now.toISOString().slice(0, 10)}-${Math.floor(now.getUTCHours() / 3)}`;
  const river =
    verdict.ratio === null
      ? 'Sin dato del caudal del río: se juzga solo por la lluvia.'
      : `El caudal esperado del río es ${verdict.ratio.toFixed(1)} veces el normal.`;

  return [
    {
      // Un aviso por franja de tres horas: si el riesgo sigue, no se repite
      // cada ciclo, pero sí se vuelve a avisar si pasa un rato y continúa.
      externalId: `creciente-${bucket}`,
      source: 'Open-Meteo (lluvia y caudal)',
      hazard: 'inundacion',
      headline: 'Riesgo de creciente súbita o avalancha en la zona',
      detail: `${rainMm.toFixed(0)} mm de lluvia entre las últimas 24 h y las próximas 6 h. ${river}`,
      suggestedLevel: verdict.level,
      occurredAt: now.toISOString(),
    },
  ];
}
