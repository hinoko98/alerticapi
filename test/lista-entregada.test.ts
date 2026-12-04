import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { api, loginAs, redeem, startServer, type Call, type TestServer } from './helpers.ts';

/** El docente entrega la lista de su grupo; los números los cuenta el servidor. */
const ID = { laura: '11111111-1111-4111-8111-111111111111', sofia: '66666666-6666-4666-8666-666666666666' };

describe('entrega de la lista del grupo', () => {
  let server: TestServer;
  let call: Call;
  let carlos: string;
  let nubia: string;
  let admin: string;
  let laura: string;
  let alertId: string;

  before(async () => {
    server = await startServer();
    call = api(server);
    carlos = (await loginAs(call, 'carlos')).token;
    nubia = (await loginAs(call, 'nubia')).token;
    admin = (await loginAs(call, 'admin')).token;
    laura = await redeem(call, 'laura');
    const issued = await call(
      'POST',
      '/alerts',
      { level: 'roja', hazard: 'sismo', title: 'SISMO', scope: 'Todo el colegio', instructions: ['Cúbrete.'], meetingPoint: 'P1' },
      carlos,
    );
    alertId = issued.body.alert?.id ?? issued.body.id;
  });
  after(() => server.close());

  it('cuenta lo que hay guardado: Laura por su celular, Sofía marcada por el docente', async () => {
    await call('POST', `/alerts/${alertId}/reports`, { status: 'a_salvo', location: 'punto_encuentro' }, laura);
    await call('POST', `/alerts/${alertId}/roster/${ID.sofia}/safe`, undefined, carlos);

    const roster = await call('GET', `/alerts/${alertId}/roster?grade=10%C2%B0%20B`, undefined, carlos);
    const byName = Object.fromEntries(roster.body.students.map((s: any) => [s.fullName.split(' ')[0], s]));
    assert.equal(byName.Laura.markedByTeacher, false);
    assert.equal(byName['Sofía'].markedByTeacher, true);

    const sent = await call('POST', `/alerts/${alertId}/roster/submit`, { grade: '10° B' }, carlos);
    assert.equal(sent.status, 200);
    assert.deepEqual(sent.body, { grade: '10° B', safe: 2, needHelp: 0, pending: 0, markedByTeacher: 1 });
  });

  it('coordinación ve la lista entregada', async () => {
    const { body } = await call('GET', `/alerts/${alertId}/roster-submissions`, undefined, admin);
    assert.equal(body.submissions.length, 1);
    assert.equal(body.submissions[0].grade, '10° B');
    assert.equal(body.submissions[0].teacher, 'Carlos Jaimes Duarte');
  });

  it('entregarla otra vez reemplaza la anterior', async () => {
    await call('POST', `/alerts/${alertId}/roster/submit`, { grade: '10° B' }, carlos);
    const { body } = await call('GET', `/alerts/${alertId}/roster-submissions`, undefined, admin);
    assert.equal(body.submissions.length, 1);
  });

  it('un docente no entrega listas de grupos ajenos', async () => {
    const { status } = await call('POST', `/alerts/${alertId}/roster/submit`, { grade: '10° B' }, nubia);
    assert.equal(status, 403);
  });

  it('una alerta que no existe responde 404, y solo coordinación lee las entregas', async () => {
    assert.equal((await call('POST', '/alerts/no-existe/roster/submit', { grade: '10° B' }, carlos)).status, 404);
    assert.equal((await call('GET', `/alerts/${alertId}/roster-submissions`, undefined, carlos)).status, 403);
  });
});
