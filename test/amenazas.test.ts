import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { api, loginAs, redeem, startServer, type Call, type TestServer } from './helpers.ts';
import { assessFlashFlood, classifyEarthquake } from '../src/modules/hazards/hazards.sources.ts';

/**
 * Avisos de amenazas, con una persona siempre en el medio.
 *
 * Lo que estas pruebas cuidan: que ninguna fuente automática emita una alerta
 * por su cuenta, que un aviso escrito por una persona (un incendio) no se pueda
 * convertir en alerta sin la aprobación de **otra**, y que solo coordinación
 * toque los umbrales.
 */
describe('niveles sugeridos por las fuentes', () => {
  it('un sismo fuerte y cercano sugiere evacuar; uno lejano, solo avisar', () => {
    assert.equal(classifyEarthquake(5.2, 60), 'roja');
    assert.equal(classifyEarthquake(4.3, 80), 'naranja');
    assert.equal(classifyEarthquake(3.6, 200), 'amarilla');
    assert.equal(classifyEarthquake(6.1, 240), 'roja');
  });

  it('la creciente súbita pide lluvia y río alto; sin dato del río, un nivel menos', () => {
    const limits = { rainMm: 60, dischargeRatio: 2 };

    // Mucha lluvia y el río muy por encima de lo normal.
    assert.equal(assessFlashFlood({ rainMm: 100, baselineDischarge: 10, peakDischarge: 35 }, limits)?.level, 'roja');
    assert.equal(assessFlashFlood({ rainMm: 70, baselineDischarge: 10, peakDischarge: 25 }, limits)?.level, 'naranja');
    // Poca lluvia y río normal: nada que avisar.
    assert.equal(assessFlashFlood({ rainMm: 5, baselineDischarge: 10, peakDischarge: 11 }, limits), null);
    // Sin dato del caudal solo se puede afirmar lo de la lluvia.
    assert.equal(assessFlashFlood({ rainMm: 100, baselineDischarge: null, peakDischarge: null }, limits)?.level, 'naranja');
    assert.equal(assessFlashFlood({ rainMm: 65, baselineDischarge: null, peakDischarge: null }, limits)?.level, 'amarilla');
  });
});

describe('avisos de amenazas con supervisión humana', () => {
  let server: TestServer;
  let call: Call;
  let admin: string;
  let carlos: string;
  let nubia: string;
  let laura: string;

  const alertBody = {
    level: 'amarilla',
    hazard: 'incendio',
    title: 'INCENDIO',
    scope: 'Todo el instituto',
    instructions: ['Mantente atento a las indicaciones de tu docente'],
  };

  before(async () => {
    server = await startServer();
    call = api(server);
    admin = (await loginAs(call, 'admin')).token;
    carlos = (await loginAs(call, 'carlos')).token;
    nubia = (await loginAs(call, 'nubia')).token;
    laura = await redeem(call, 'laura');
  });

  after(async () => {
    await server.close();
  });

  it('un estudiante no puede escribir un aviso ni ver los de la bandeja', async () => {
    const write = await call('POST', '/hazards/signals', { hazard: 'incendio', detail: 'Humo en el bloque B' }, laura);
    assert.equal(write.status, 403);
    assert.equal((await call('GET', '/hazards/signals', undefined, laura)).status, 403);
  });

  it('un aviso escrito por una persona nace pendiente de otra aprobación', async () => {
    const created = await call(
      'POST',
      '/hazards/signals',
      { hazard: 'incendio', detail: 'Humo saliendo del laboratorio 2' },
      carlos,
    );
    assert.equal(created.status, 201);
    const signal = created.body.signal;
    assert.equal(signal.source, 'Reporte manual');
    assert.equal(signal.needsApproval, true);
    assert.equal(signal.canEmit, false);
    assert.equal(signal.suggestedLevel, 'roja');

    // Quien lo escribió no puede aprobarlo.
    const self = await call('POST', `/hazards/signals/${signal.id}/approve`, {}, carlos);
    assert.equal(self.status, 403);

    // Y mientras nadie más lo apruebe, no se convierte en alerta, ni por la ruta
    // del aviso ni por la de las alertas.
    const early = await call('POST', `/hazards/signals/${signal.id}/alert`, alertBody, carlos);
    assert.equal(early.status, 409);
    const direct = await call('POST', '/alerts', { ...alertBody, signalId: signal.id }, admin);
    assert.equal(direct.status, 409);
    assert.equal((await call('GET', '/alerts/active', undefined, admin)).body.alert ?? null, null);

    // Otra persona —un docente de otro grupo— lo aprueba.
    const approved = await call('POST', `/hazards/signals/${signal.id}/approve`, { note: 'Lo vi' }, nubia);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.signal.canEmit, true);
    assert.equal(approved.body.signal.approvedBy, 'Nubia Silva Castro');

    // Ahora sí: coordinación la emite y el aviso queda atendido y enlazado.
    const sent = await call('POST', `/hazards/signals/${signal.id}/alert`, alertBody, admin);
    assert.equal(sent.status, 201);
    assert.equal(sent.body.alert.hazard, 'incendio');

    const attended = await call('GET', '/hazards/signals?status=atendida', undefined, admin);
    const row = attended.body.signals.find((s: { id: string }) => s.id === signal.id);
    assert.ok(row, 'el aviso pasa a atendidas');
    assert.equal(row.alertId, sent.body.alert.id);

    // Termina la alerta para no estorbar a las demás pruebas.
    await call('POST', `/alerts/${sent.body.alert.id}/end`, undefined, admin);
  });

  it('un aviso automático no pide segunda llave: lo decide quien lo revisa', async () => {
    await server.built.db
      .prepare(
        `INSERT INTO hazard_signals (id, source, hazard, headline, detail, magnitude, distance_km, occurred_at)
         VALUES ('us7000test', 'USGS', 'sismo', 'Sismo M4.6 a 40 km', 'Cerca de Barbosa', 4.6, 40, ?)`,
      )
      .run(new Date().toISOString());
    await server.built.db
      .prepare(`INSERT INTO hazard_signal_reviews (signal_id, suggested_level, needs_approval) VALUES ('us7000test', 'naranja', 0)`)
      .run();

    const list = await call('GET', '/hazards/signals', undefined, nubia);
    const signal = list.body.signals.find((s: { id: string }) => s.id === 'us7000test');
    assert.equal(signal.needsApproval, false);
    assert.equal(signal.canEmit, true);
    assert.equal(signal.suggestedLevel, 'naranja');

    // Aprobarlo no tiene sentido: ahí la supervisión es quien emite.
    const approve = await call('POST', '/hazards/signals/us7000test/approve', {}, nubia);
    assert.equal(approve.status, 409);

    // Un docente puede emitir la alerta (el id del USGS no es un UUID).
    const sent = await call(
      'POST',
      '/hazards/signals/us7000test/alert',
      { ...alertBody, hazard: 'sismo', title: 'SISMO REPORTADO' },
      nubia,
    );
    assert.equal(sent.status, 201);

    // Ya atendido: no se puede usar otra vez para emitir otra alerta.
    await call('POST', `/alerts/${sent.body.alert.id}/end`, undefined, admin);
    const again = await call('POST', '/hazards/signals/us7000test/alert', { ...alertBody, hazard: 'sismo' }, admin);
    assert.equal(again.status, 409);
  });

  it('se puede descartar un aviso y desaparece de los pendientes', async () => {
    const created = await call('POST', '/hazards/signals', { hazard: 'incendio', detail: 'Quema de basura afuera' }, nubia);
    const id = created.body.signal.id;

    assert.equal((await call('POST', `/hazards/signals/${id}/dismiss`, undefined, carlos)).status, 200);

    const pending = await call('GET', '/hazards/signals', undefined, admin);
    assert.ok(!pending.body.signals.some((s: { id: string }) => s.id === id));
    // Y un aviso descartado no se puede aprobar ni convertir en alerta.
    assert.equal((await call('POST', `/hazards/signals/${id}/approve`, {}, carlos)).status, 409);
  });

  it('frena a quien escribe avisos sin parar', async () => {
    let last = 0;
    for (let i = 0; i < 5; i += 1) {
      last = (await call('POST', '/hazards/signals', { hazard: 'incendio', detail: `Humo número ${i + 1}` }, carlos)).status;
    }
    assert.equal(last, 429);
  });

  it('los ajustes los cambia coordinación y el servidor los valida', async () => {
    const before = await call('GET', '/hazards/settings', undefined, nubia);
    assert.equal(before.status, 200);
    assert.equal(before.body.settings.sismos.minMagnitude, 3.5);
    assert.deepEqual(
      before.body.sources.map((s: { key: string }) => s.key),
      ['sismos', 'lluvia', 'creciente'],
    );
    assert.equal(before.body.location.city, 'Barbosa, Santander');

    // Un docente puede verlos, no cambiarlos.
    assert.equal((await call('PATCH', '/hazards/settings', { sismos: { minMagnitude: 4 } }, nubia)).status, 403);

    const changed = await call(
      'PATCH',
      '/hazards/settings',
      { sismos: { minMagnitude: 4.2, radiusKm: 120 }, creciente: { enabled: false } },
      admin,
    );
    assert.equal(changed.status, 200);
    assert.equal(changed.body.settings.sismos.minMagnitude, 4.2);
    assert.equal(changed.body.settings.sismos.radiusKm, 120);
    assert.equal(changed.body.settings.creciente.enabled, false);
    // Lo que no se tocó se queda como estaba.
    assert.equal(changed.body.settings.lluvia.mmNext6h, 15);

    const after = await call('GET', '/hazards/settings', undefined, admin);
    assert.equal(after.body.settings.sismos.minMagnitude, 4.2);
    assert.equal(after.body.sources.find((s: { key: string }) => s.key === 'creciente').enabled, false);

    // Valores fuera de rango se rechazan.
    assert.equal((await call('PATCH', '/hazards/settings', { sismos: { minMagnitude: 0.1 } }, admin)).status, 400);
    assert.equal((await call('PATCH', '/hazards/settings', { general: { pollMinutes: 0 } }, admin)).status, 400);
  });
});
