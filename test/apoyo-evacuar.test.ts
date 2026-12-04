import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { api, loginAs, redeem, startServer, type Call, type TestServer } from './helpers.ts';

/** Apoyo para evacuar: lo pide el estudiante, lo completa coordinación. */
const ID = {
  laura: '11111111-1111-4111-8111-111111111111',
  sofia: '66666666-6666-4666-8666-666666666666',
};

describe('apoyo para evacuar', () => {
  let server: TestServer;
  let call: Call;
  let laura: string;
  let admin: string;

  before(async () => {
    server = await startServer();
    call = api(server);
    laura = await redeem(call, 'laura');
    admin = (await loginAs(call, 'admin')).token;
  });
  after(() => server.close());

  it('sin pedirlo no hay apoyo, y se ve el director de grupo', async () => {
    const { status, body } = await call('GET', '/me/support', undefined, laura);
    assert.equal(status, 200);
    assert.equal(body.support, null);
    assert.deepEqual(
      body.buddies.map((b: any) => b.detail),
      ['Director de grupo'],
    );
  });

  it('el estudiante pide un apoyo y queda guardado', async () => {
    const sent = await call(
      'PUT',
      '/me/support',
      { need: 'movilidad', vibrate: true, flash: false, readAloud: true },
      laura,
    );
    assert.equal(sent.status, 200);
    assert.deepEqual(sent.body.support, { need: 'movilidad', vibrate: true, flash: false, readAloud: true });

    const again = await call('GET', '/me/support', undefined, laura);
    assert.equal(again.body.support.need, 'movilidad');
  });

  it('rechaza un apoyo que no existe', async () => {
    const sent = await call(
      'PUT',
      '/me/support',
      { need: 'volar', vibrate: true, flash: false, readAloud: false },
      laura,
    );
    assert.equal(sent.status, 400);
  });

  it('coordinación asigna un compañero y el estudiante lo ve', async () => {
    const added = await call('POST', `/community/${ID.laura}/support-buddies`, { buddyId: ID.sofia }, admin);
    assert.equal(added.status, 200);

    const { body } = await call('GET', '/me/support', undefined, laura);
    assert.ok(body.buddies.some((b: any) => b.fullName === 'Sofía Arenas Villamizar' && b.detail === 'Compañero · 10° B'));
  });

  it('no se puede asignar a alguien como su propio compañero ni a un no estudiante', async () => {
    const self = await call('POST', `/community/${ID.laura}/support-buddies`, { buddyId: ID.laura }, admin);
    assert.equal(self.status, 400);

    const carlos = '55555555-5555-4555-8555-555555555555';
    const teacher = await call('POST', `/community/${ID.laura}/support-buddies`, { buddyId: carlos }, admin);
    assert.equal(teacher.status, 400);
  });

  it('solo coordinación asigna compañeros', async () => {
    const asStudent = await call('POST', `/community/${ID.laura}/support-buddies`, { buddyId: ID.sofia }, laura);
    assert.equal(asStudent.status, 403);
  });

  it('dejar de pedir apoyo borra el apoyo pero conserva a los compañeros', async () => {
    const removed = await call('DELETE', '/me/support', undefined, laura);
    assert.equal(removed.body.support, null);
    assert.ok(removed.body.buddies.some((b: any) => b.fullName === 'Sofía Arenas Villamizar'));
  });

  it('los acudientes no usan esta ruta', async () => {
    const martha = await redeem(call, 'martha');
    const { status } = await call('GET', '/me/support', undefined, martha);
    assert.equal(status, 403);
  });
});
