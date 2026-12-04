import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { api, redeem, startServer, type Call, type TestServer } from './helpers.ts';

/** El acudiente ve cuáles de sus hijos ya activaron ALERTIC en su celular. */
describe('hijos con la app activa', () => {
  let server: TestServer;
  let call: Call;

  before(async () => {
    server = await startServer();
    call = api(server);
  });
  after(() => server.close());

  const children = async (token: string) =>
    (await call('GET', '/children', undefined, token)).body.children as Array<{
      fullName: string;
      appActive: boolean;
    }>;

  it('un hijo que nunca usó su código aparece sin activar', async () => {
    const martha = await redeem(call, 'martha');
    const list = await children(martha);
    assert.deepEqual(
      list.map((c) => [c.fullName.split(' ')[0], c.appActive]),
      [
        ['Andrés', false],
        ['Laura', false],
      ],
    );
  });

  it('cuando el hijo usa su código, pasa a «app activa»', async () => {
    await redeem(call, 'laura');
    const martha = await redeem(call, 'jorge');
    const list = await children(martha);
    assert.equal(list.find((c) => c.fullName.startsWith('Laura'))?.appActive, true);
    assert.equal(list.find((c) => c.fullName.startsWith('Andrés'))?.appActive, false);
  });
});
