import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { api, loginAs, redeem, startServer, type Call, type TestServer } from './helpers.ts';

/** «¿Cómo te fue en la evacuación?»: una respuesta por persona y alerta. */
describe('opinión sobre la evacuación', () => {
  let server: TestServer;
  let call: Call;
  let alertId: string;
  let student: string;

  before(async () => {
    server = await startServer();
    call = api(server);
    const { token: carlos } = await loginAs(call, 'carlos');
    student = await redeem(call, 'laura');
    const issued = await call(
      'POST',
      '/alerts',
      {
        level: 'roja',
        hazard: 'sismo',
        title: 'SISMO',
        scope: 'Todo el colegio',
        instructions: ['Cúbrete bajo el pupitre.'],
        meetingPoint: 'P1',
      },
      carlos,
    );
    alertId = issued.body.alert?.id ?? issued.body.id;
    await call('POST', `/alerts/${alertId}/end`, undefined, carlos);
  });
  after(() => server.close());

  const rating = async (id: string) =>
    (
      await server.built.db
        .prepare('SELECT rating FROM evacuation_feedback WHERE alert_id = ?')
        .all(id) as Array<{ rating: string }>
    ).map((row) => row.rating);

  it('guarda la respuesta de la persona', async () => {
    const sent = await call('POST', `/alerts/${alertId}/feedback`, { rating: 'bien' }, student);
    assert.equal(sent.status, 200);
    assert.deepEqual((await rating(alertId)), ['bien']);
  });

  it('si contesta otra vez, reemplaza la anterior en vez de sumar', async () => {
    await call('POST', `/alerts/${alertId}/feedback`, { rating: 'mal' }, student);
    assert.deepEqual((await rating(alertId)), ['mal']);
  });

  it('rechaza valores que no son bien, regular o mal', async () => {
    const sent = await call('POST', `/alerts/${alertId}/feedback`, { rating: 'excelente' }, student);
    assert.equal(sent.status, 400);
  });

  it('exige sesión y una alerta que exista', async () => {
    const anon = await call('POST', `/alerts/${alertId}/feedback`, { rating: 'bien' });
    assert.equal(anon.status, 401);
    const missing = await call(
      'POST',
      '/alerts/00000000-0000-4000-8000-000000000000/feedback',
      { rating: 'bien' },
      student,
    );
    assert.equal(missing.status, 404);
  });
});
