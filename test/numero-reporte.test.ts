import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { api, redeem, startServer, type Call, type TestServer } from './helpers.ts';

/** El «n.º 128» de un reporte de riesgo: lo que la persona puede decir en secretaría. */
describe('número de un reporte de riesgo', () => {
  let server: TestServer;
  let call: Call;
  let laura: string;

  before(async () => {
    server = await startServer();
    call = api(server);
    laura = await redeem(call, 'laura');
  });
  after(() => server.close());

  it('el reporte nuevo trae su número y su hora, y el siguiente tiene uno mayor', async () => {
    const first = await call('POST', '/risks', { kind: 'agua', place: 'Laboratorio 2' }, laura);
    const second = await call('POST', '/risks', { kind: 'agua', place: 'Laboratorio 3' }, laura);

    assert.equal(first.status, 201);
    assert.equal(typeof first.body.report.number, 'number');
    assert.ok(second.body.report.number > first.body.report.number);
    assert.ok(first.body.report.createdAt.endsWith('Z'));
  });

  it('«mis reportes» devuelve el número de cada uno', async () => {
    const mine = await call('GET', '/risks/mine', undefined, laura);
    assert.ok(mine.body.reports.length >= 2);
    assert.ok(mine.body.reports.every((r: any) => typeof r.number === 'number'));
  });
});
