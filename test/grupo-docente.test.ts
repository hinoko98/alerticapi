import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ACCOUNTS, api, loginAs, redeem, startServer, type Call, type TestServer } from './helpers.ts';

/** El grupo del docente y su tarea en una emergencia. */
const ID = {
  laura: '11111111-1111-4111-8111-111111111111',
  sofia: '66666666-6666-4666-8666-666666666666',
  carlos: '55555555-5555-4555-8555-555555555555',
};

describe('grupo del docente', () => {
  let server: TestServer;
  let call: Call;
  let carlos: string;
  let nubia: string;
  let admin: string;

  before(async () => {
    server = await startServer();
    call = api(server);
    carlos = (await loginAs(call, 'carlos')).token;
    nubia = (await loginAs(call, 'nubia')).token;
    admin = (await loginAs(call, 'admin')).token;
  });
  after(() => server.close());

  it('resume el grupo: cuántos tienen la app y acudiente', async () => {
    await redeem(call, 'laura');
    const { status, body } = await call('GET', '/groups/10%C2%B0%20B/overview', undefined, carlos);
    assert.equal(status, 200);
    assert.equal(body.enrolled, 2);
    assert.equal(body.appActive, 1, 'Laura entró; Sofía no');
    assert.equal(body.guardiansLinked, 1, 'solo Laura tiene acudientes');
    assert.deepEqual(
      body.pending.map((p: any) => [p.fullName.split(' ')[0], p.reason]),
      [
        ['Sofía', 'sin_app'],
        ['Sofía', 'sin_acudiente'],
      ],
    );
  });

  it('dice quién necesita apoyo para evacuar y quién lo acompaña', async () => {
    // Sofía pide apoyo (directo en la base: la ruta es del propio estudiante).
    await server.built.db
      .prepare(`INSERT INTO evacuation_support (person_id, need) VALUES (?, 'movilidad')`)
      .run(ID.sofia);
    await call('POST', `/community/${ID.sofia}/support-buddies`, { buddyId: ID.laura }, admin);

    const { body } = await call('GET', '/groups/10%C2%B0%20B/overview', undefined, carlos);
    assert.equal(body.needsSupport.length, 1);
    assert.equal(body.needsSupport[0].need, 'movilidad');
    assert.deepEqual(body.needsSupport[0].buddies, ['Laura Camila Pérez Gómez']);
  });

  it('un docente no ve grupos que no son suyos', async () => {
    const { status } = await call('GET', '/groups/10%C2%B0%20B/overview', undefined, nubia);
    assert.equal(status, 403);
  });

  it('coordinación ve cualquier grupo', async () => {
    const { status } = await call('GET', '/groups/6%C2%B0%20A/overview', undefined, admin);
    assert.equal(status, 200);
  });

  it('la tarea la escribe coordinación y llega al perfil del docente', async () => {
    const before = await call('GET', '/auth/me', undefined, carlos);
    assert.equal(before.body.profile.emergencyTask, undefined);

    const set = await call(
      'PUT',
      `/community/${ID.carlos}/emergency-task`,
      { title: 'Guiar a 10° B al Punto A', detail: 'Por la escalera sur y pasar lista al llegar' },
      admin,
    );
    assert.equal(set.status, 200);

    const after = await call('GET', '/auth/me', undefined, carlos);
    assert.deepEqual(after.body.profile.emergencyTask, {
      title: 'Guiar a 10° B al Punto A',
      detail: 'Por la escalera sur y pasar lista al llegar',
    });
  });

  it('el docente no se escribe su propia tarea, y solo los docentes tienen una', async () => {
    const own = await call('PUT', `/community/${ID.carlos}/emergency-task`, { title: 'Hacer otra cosa' }, carlos);
    assert.equal(own.status, 403);

    const student = await call('PUT', `/community/${ID.laura}/emergency-task`, { title: 'Guiar a alguien' }, admin);
    assert.equal(student.status, 400);
    assert.ok(ACCOUNTS.admin);
  });

  it('se puede quitar la tarea', async () => {
    await call('DELETE', `/community/${ID.carlos}/emergency-task`, undefined, admin);
    const me = await call('GET', '/auth/me', undefined, carlos);
    assert.equal(me.body.profile.emergencyTask, undefined);
  });
});
