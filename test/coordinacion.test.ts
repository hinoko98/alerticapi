import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { api, loginAs, redeem, startServer, type Call, type TestServer } from './helpers.ts';

/** Coordinación durante la alerta: actualizaciones, brigadistas y lo que prepara antes. */
describe('coordinación', () => {
  let server: TestServer;
  let call: Call;
  let admin: string;
  let carlos: string;
  let carlosId: string;
  let laura: string;
  let lauraId: string;
  let sofiaId: string;
  let alertId: string;

  const me = async (token: string): Promise<string> =>
    (await call('GET', '/auth/me', undefined, token)).body.profile.id;

  before(async () => {
    server = await startServer();
    call = api(server);
    admin = (await loginAs(call, 'admin')).token;
    carlos = (await loginAs(call, 'carlos')).token;
    carlosId = await me(carlos);
    laura = await redeem(call, 'laura');
    lauraId = await me(laura);
    sofiaId = await me(await redeem(call, 'sofia'));

    const created = await call(
      'POST',
      '/alerts',
      {
        level: 'roja',
        hazard: 'sismo',
        title: 'SISMO',
        scope: 'Todo el instituto',
        meetingPoint: 'P1',
        instructions: ['Sal en fila'],
      },
      admin,
    );
    alertId = created.body.alert.id;
  });
  after(() => server.close());

  describe('actualización de la alerta', () => {
    it('coordinación la manda y todos la ven en la alerta activa', async () => {
      const sent = await call('POST', `/alerts/${alertId}/note`, { note: 'El bloque B ya está despejado.' }, admin);
      assert.equal(sent.status, 200);
      assert.equal(sent.body.alert.coordinatorNote, 'El bloque B ya está despejado.');

      const active = await call('GET', '/alerts/active', undefined, laura);
      assert.equal(active.body.alert.coordinatorNote, 'El bloque B ya está despejado.');
    });

    it('un docente no la manda, y una vacía se rechaza', async () => {
      assert.equal((await call('POST', `/alerts/${alertId}/note`, { note: 'x' }, carlos)).status, 403);
      assert.equal((await call('POST', `/alerts/${alertId}/note`, { note: '  ' }, admin)).status, 400);
    });
  });

  describe('brigadista para quien pidió ayuda', () => {
    it('no se asigna a quien no pidió ayuda', async () => {
      const reply = await call('POST', `/alerts/${alertId}/help/${sofiaId}/assign`, { assigneeId: carlosId }, admin);
      assert.equal(reply.status, 409);
    });

    it('se asigna, se ve en la lista y reasignar reemplaza', async () => {
      await call('POST', `/alerts/${alertId}/reports`, { status: 'necesita_ayuda', location: 'salon', helpKind: 'herido' }, laura);

      const responders = await call('GET', '/alerts/responders', undefined, admin);
      assert.ok(responders.body.responders.some((r: any) => r.id === carlosId));

      const assigned = await call('POST', `/alerts/${alertId}/help/${lauraId}/assign`, { assigneeId: carlosId }, admin);
      assert.equal(assigned.status, 200);
      assert.equal(assigned.body.assignee, 'Carlos Jaimes Duarte');

      const list = await call('GET', `/alerts/${alertId}/help-assignments`, undefined, admin);
      assert.equal(list.body.assignments.length, 1);
      assert.equal(list.body.assignments[0].personId, lauraId);
      assert.equal(list.body.assignments[0].assignee, 'Carlos Jaimes Duarte');

      const adminId = await me(admin);
      await call('POST', `/alerts/${alertId}/help/${lauraId}/assign`, { assigneeId: adminId }, admin);
      const again = await call('GET', `/alerts/${alertId}/help-assignments`, undefined, admin);
      assert.equal(again.body.assignments.length, 1);
      assert.equal(again.body.assignments[0].assigneeId, adminId);
    });

    it('no se manda a un estudiante, y un docente no asigna', async () => {
      assert.equal(
        (await call('POST', `/alerts/${alertId}/help/${lauraId}/assign`, { assigneeId: sofiaId }, admin)).status,
        400,
      );
      assert.equal(
        (await call('POST', `/alerts/${alertId}/help/${lauraId}/assign`, { assigneeId: carlosId }, carlos)).status,
        403,
      );
    });
  });

  describe('lo que se prepara antes', () => {
    it('la tarea de un docente se escribe y se lee', async () => {
      assert.deepEqual((await call('GET', `/community/${carlosId}/emergency-task`, undefined, admin)).body.task, null);
      await call('PUT', `/community/${carlosId}/emergency-task`, { title: 'Guiar a 10° B al Punto A', detail: 'Por la escalera sur' }, admin);
      const read = await call('GET', `/community/${carlosId}/emergency-task`, undefined, admin);
      assert.deepEqual(read.body.task, { title: 'Guiar a 10° B al Punto A', detail: 'Por la escalera sur' });
    });

    it('los compañeros de apoyo de un estudiante se leen con su necesidad', async () => {
      await call('PUT', '/me/support', { need: 'movilidad', vibrate: true, flash: false, readAloud: false }, laura);
      await call('POST', `/community/${lauraId}/support-buddies`, { buddyId: sofiaId }, admin);

      const read = await call('GET', `/community/${lauraId}/support-buddies`, undefined, admin);
      assert.equal(read.body.need, 'movilidad');
      assert.deepEqual(read.body.buddies.map((b: any) => b.id), [sofiaId]);
    });

    it('solo coordinación las lee', async () => {
      assert.equal((await call('GET', `/community/${lauraId}/support-buddies`, undefined, carlos)).status, 403);
    });
  });

  it('con la alerta terminada, ya no se manda nada', async () => {
    await call('POST', `/alerts/${alertId}/end`, undefined, admin);
    assert.equal((await call('POST', `/alerts/${alertId}/note`, { note: 'tarde' }, admin)).status, 409);
  });
});
