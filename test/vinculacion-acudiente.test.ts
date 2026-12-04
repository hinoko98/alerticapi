import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ACCOUNTS, api, loginAs, startServer, type Call, type TestServer } from './helpers.ts';

/** Registro del acudiente por documento: nunca abre sesión sin aprobación. */
const SECRET = 'a'.repeat(43);
const person = {
  schoolCode: 'IICB',
  studentDocument: '1098765432', // Laura Camila Pérez Gómez
  relationship: 'Madre',
  fullName: 'Martha Gómez Ardila',
  documentType: 'CC',
  document: '63 456 789',
  phone: '300 555 12 34',
  claimSecret: SECRET,
};

describe('vinculación del acudiente por documento', () => {
  let server: TestServer;
  let call: Call;

  before(async () => {
    server = await startServer();
    call = api(server);
  });
  after(() => server.close());

  it('muestra al estudiante con el apellido tapado', async () => {
    const { status, body } = await call('POST', '/auth/guardian/lookup', {
      schoolCode: 'iicb',
      document: '1098 765 432',
    });
    assert.equal(status, 200);
    assert.equal(body.student.maskedName, 'Laura C••••• P••••• G•••••');
    assert.equal(body.student.maskedDocument, '•••5432');
    assert.equal(JSON.stringify(body).includes('Pérez'), false);
  });

  it('un documento o colegio que no existen responden 404', async () => {
    const a = await call('POST', '/auth/guardian/lookup', { schoolCode: 'IICB', document: '999999999' });
    assert.equal(a.status, 404);
    assert.equal(a.body.error, 'estudiante_no_encontrado');
    const b = await call('POST', '/auth/guardian/lookup', { schoolCode: 'ZZZZ', document: '1098765432' });
    assert.equal(b.status, 404);
  });

  it('la solicitud queda pendiente y no entrega sesión', async () => {
    const sent = await call('POST', '/auth/guardian/request', person);
    assert.equal(sent.status, 200);
    assert.equal(sent.body.status, 'pendiente');
    assert.equal(sent.body.token, undefined);

    const claim = await call('POST', '/auth/guardian/claim', {
      requestId: sent.body.requestId,
      claimSecret: SECRET,
    });
    assert.equal(claim.body.status, 'pendiente');
    assert.equal(claim.body.token, undefined);
  });

  it('un secreto distinto no reclama la solicitud', async () => {
    const sent = await call('POST', '/auth/guardian/request', person);
    const claim = await call('POST', '/auth/guardian/claim', {
      requestId: sent.body.requestId,
      claimSecret: 'b'.repeat(43),
    });
    assert.equal(claim.status, 404);
  });

  it('coordinación aprueba y el celular reclama la sesión una sola vez', async () => {
    const { token: admin } = await loginAs(call, 'admin');
    const sent = await call('POST', '/auth/guardian/request', {
      ...person,
      fullName: 'Rosa Elena Bautista',
      document: '55667788',
      relationship: 'Abuelo o abuela',
    });

    const list = await call('GET', '/community/guardian-requests', undefined, admin);
    const mine = list.body.requests.find((r: any) => r.id === sent.body.requestId);
    assert.equal(mine.matchesRoster, false);
    assert.equal(mine.studentName, 'Laura Camila Pérez Gómez');

    const approve = await call('POST', `/community/guardian-requests/${mine.id}/approve`, undefined, admin);
    assert.equal(approve.status, 200);

    const claim = await call('POST', '/auth/guardian/claim', {
      requestId: sent.body.requestId,
      claimSecret: SECRET,
    });
    assert.equal(claim.body.status, 'aprobada');
    assert.equal(claim.body.profile.role, 'acudiente');
    assert.equal(claim.body.profile.children[0].fullName, 'Laura Camila Pérez Gómez');

    const again = await call('POST', '/auth/guardian/claim', {
      requestId: sent.body.requestId,
      claimSecret: SECRET,
    });
    assert.equal(again.status, 409);
  });

  it('una solicitud rechazada no entrega sesión', async () => {
    const { token: admin } = await loginAs(call, 'admin');
    const sent = await call('POST', '/auth/guardian/request', { ...person, document: '44556677' });
    await call('POST', `/community/guardian-requests/${sent.body.requestId}/reject`, undefined, admin);
    const claim = await call('POST', '/auth/guardian/claim', {
      requestId: sent.body.requestId,
      claimSecret: SECRET,
    });
    assert.equal(claim.body.status, 'rechazada');
  });

  it('solo un administrador ve y decide las solicitudes', async () => {
    const carlos = await loginAs(call, 'carlos');
    const list = await call('GET', '/community/guardian-requests', undefined, carlos.token);
    assert.equal(list.status, 403);
    assert.ok(ACCOUNTS.carlos);
  });
});

describe('vinculación automática (GUARDIAN_AUTO_APPROVE)', () => {
  it('solo aprueba sola si el documento ya figuraba en la matrícula', async () => {
    const server = await startServer({ env: { GUARDIAN_AUTO_APPROVE: 'true' } });
    try {
      const call = api(server);
      const known = await call('POST', '/auth/guardian/request', person);
      assert.equal(known.body.status, 'aprobada');
      const claim = await call('POST', '/auth/guardian/claim', {
        requestId: known.body.requestId,
        claimSecret: SECRET,
      });
      assert.equal(claim.body.profile.fullName, 'Martha Gómez Ardila');

      const stranger = await call('POST', '/auth/guardian/request', { ...person, document: '11112222' });
      assert.equal(stranger.body.status, 'pendiente');
    } finally {
      await server.close();
    }
  });
});
