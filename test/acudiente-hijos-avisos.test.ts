import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { api, loginAs, redeem, startServer, type Call, type TestServer } from './helpers.ts';

/** Un acudiente con sesión agrega otro hijo, y decide qué avisos recibe. */
describe('acudiente: agregar otro hijo y sus avisos', () => {
  let server: TestServer;
  let call: Call;
  let martha: string;
  let admin: string;

  before(async () => {
    server = await startServer();
    call = api(server);
    martha = await redeem(call, 'martha');
    admin = (await loginAs(call, 'admin')).token;
  });
  after(() => server.close());

  it('ve al estudiante con datos parciales', async () => {
    const { status, body } = await call('POST', '/me/children/lookup', { document: '1098765434' }, martha);
    assert.equal(status, 200);
    assert.equal(body.student.maskedName, 'Sofía A••••• V•••••');
    assert.equal(body.student.maskedDocument, '•••5434');
  });

  it('un documento que no existe responde 404', async () => {
    const { status } = await call('POST', '/me/children/lookup', { document: '555555555' }, martha);
    assert.equal(status, 404);
  });

  it('un hijo que ya tiene vinculado no se vuelve a pedir', async () => {
    const { status } = await call(
      'POST',
      '/me/children/requests',
      { studentDocument: '1098765432', relationship: 'Madre' },
      martha,
    );
    assert.equal(status, 409);
  });

  it('pedir otro hijo deja una solicitud pendiente y no lo vincula todavía', async () => {
    const sent = await call(
      'POST',
      '/me/children/requests',
      { studentDocument: '1098765434', relationship: 'Otro acudiente' },
      martha,
    );
    assert.equal(sent.status, 200);
    assert.equal(sent.body.status, 'pendiente');

    const children = await call('GET', '/children', undefined, martha);
    assert.equal(children.body.children.length, 2, 'sigue con los dos de antes');

    // Pedirlo otra vez no duplica la solicitud.
    await call('POST', '/me/children/requests', { studentDocument: '1098765434', relationship: 'Otro acudiente' }, martha);
    const pending = await call('GET', '/community/guardian-requests', undefined, admin);
    assert.equal(pending.body.requests.filter((r: any) => r.document === '63456789').length, 1);
  });

  it('cuando coordinación aprueba, el hijo aparece sin cambiar de acudiente', async () => {
    const pending = await call('GET', '/community/guardian-requests', undefined, admin);
    const mine = pending.body.requests.find((r: any) => r.document === '63456789');
    assert.equal(mine.studentName, 'Sofía Arenas Villamizar');
    assert.equal(mine.matchesRoster, true);

    await call('POST', `/community/guardian-requests/${mine.id}/approve`, undefined, admin);

    const children = await call('GET', '/children', undefined, martha);
    assert.equal(children.body.children.length, 3);
    assert.ok(children.body.children.some((c: any) => c.fullName.startsWith('Sofía')));
  });

  it('solo un acudiente usa estas rutas', async () => {
    const laura = await redeem(call, 'laura');
    const { status } = await call('POST', '/me/children/lookup', { document: '1098765434' }, laura);
    assert.equal(status, 403);
  });

  it('el aviso de «mi hijo está a salvo» se puede apagar y queda guardado', async () => {
    const before = await call('GET', '/me/settings', undefined, martha);
    assert.equal(before.body.settings.notifyChildSafe, true);

    const off = await call('PATCH', '/me/settings', { notifyChildSafe: false }, martha);
    assert.equal(off.body.settings.notifyChildSafe, false);
    assert.equal((await call('GET', '/me/settings', undefined, martha)).body.settings.notifyChildSafe, false);
  });
});
