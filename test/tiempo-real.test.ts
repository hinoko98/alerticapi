import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  api,
  loginAs,
  openStream,
  redeem,
  startServer,
  wait,
  type Call,
  type LiveStream,
  type TestServer,
} from './helpers.ts';

/**
 * El canal en vivo, el tablero, la lista del grupo y los hijos del acudiente.
 *
 * Lo que más importa aquí no es que los avisos lleguen, sino **a quién**: cada
 * quien recibe solo lo que le corresponde.
 */
describe('tiempo real', () => {
  let server: TestServer;
  let call: Call;
  let admin: string;
  let carlos: string;
  let laura: string;
  let sofia: string;
  let martha: string;
  let alertId: string;
  let sAdmin: LiveStream;
  let sCarlos: LiveStream;
  let sLaura: LiveStream;
  let sMartha: LiveStream;

  before(async () => {
    server = await startServer();
    call = api(server);

    admin = (await loginAs(call, 'admin')).token;
    carlos = (await loginAs(call, 'carlos')).token;
    laura = await redeem(call, 'laura');
    sofia = await redeem(call, 'sofia');
    martha = await redeem(call, 'martha');

    // `Origin` del panel web, para comprobar CORS en el canal.
    sAdmin = await openStream(server, admin, 'http://localhost:5173');
    sCarlos = await openStream(server, carlos);
    sLaura = await openStream(server, laura);
    sMartha = await openStream(server, martha);
    await wait(300);
  });

  after(async () => {
    for (const stream of [sAdmin, sCarlos, sLaura, sMartha]) stream.close();
    await server.close();
  });

  it('el canal abre con CORS para el panel en el navegador', () => {
    // El canal escribe directo en el socket, así que las cabeceras de CORS hay
    // que copiarlas a mano. Sin eso el panel web no puede abrirlo.
    assert.equal(sAdmin.status, 200);
    assert.equal(sAdmin.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  });

  describe('los hijos del acudiente', () => {
    it('en calma: quiénes son y a dónde les toca ir, sin estado ni nota', async () => {
      const reply = await call('GET', '/children', undefined, martha);
      assert.equal(reply.status, 200);
      assert.equal(reply.body.children.length, 2);
      for (const child of reply.body.children) {
        assert.equal(child.status, null);
        assert.equal(child.note, null);
        assert.equal(child.meetingPoint, 'P1 · Cancha central');
      }
    });

    it('un estudiante no puede pedirlos', async () => {
      assert.equal((await call('GET', '/children', undefined, laura)).status, 403);
    });
  });

  describe('durante una alerta', () => {
    before(async () => {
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
      await wait(300);
    });

    it('todos reciben el estado de la alerta', () => {
      for (const stream of [sAdmin, sCarlos, sLaura, sMartha]) {
        assert.ok(stream.events.some((e) => e.type === 'estado' && e.alert?.id === alertId));
      }
    });

    it('un reporte llega a coordinación y a los docentes, SIN el identificador de nadie', async () => {
      const before = { admin: sAdmin.events.length, carlos: sCarlos.events.length };
      await call('POST', `/alerts/${alertId}/reports`, { status: 'necesita_ayuda', location: 'salon' }, laura);
      await wait(1300);

      const adminEvents = sAdmin.events.slice(before.admin);
      assert.ok(adminEvents.some((e) => e.type === 'reporte' && e.alertId === alertId));
      assert.ok(
        adminEvents.every((e) => !('personId' in e)),
        'es un aviso de «algo cambió», no un dato: quien lo recibe vuelve a pedir el tablero',
      );
      assert.ok(sCarlos.events.slice(before.carlos).some((e) => e.type === 'reporte'));
    });

    it('la mamá se entera de que su hija reportó, y nadie más', async () => {
      assert.ok(sMartha.events.some((e) => e.type === 'hijo_reporto'));
    });

    it('un estudiante NO recibe avisos de lo que hacen los demás', () => {
      // Antes, cualquier conectado recibía el identificador de quien reportaba.
      const foreign = sLaura.events.filter((e) => e.type !== 'estado');
      assert.deepEqual(foreign, []);
    });

    it('veinte reportes seguidos se agrupan en pocos avisos', async () => {
      const before = sAdmin.events.length;
      for (let i = 0; i < 20; i += 1) {
        await call('POST', `/alerts/${alertId}/reports`, { status: 'a_salvo', location: 'punto_encuentro' }, sofia);
      }
      await wait(1300);

      // Mil reportes en un minuto no pueden ser mil avisos a cada pantalla.
      const bursts = sAdmin.events.length - before;
      assert.ok(bursts >= 1 && bursts <= 4, `${bursts} avisos para 20 reportes`);
    });

    it('el tablero refleja los reportes', async () => {
      const board = await call('GET', `/alerts/${alertId}/board`, undefined, admin);
      assert.equal(board.body.safe, 1);
      assert.equal(board.body.needHelp, 1);
      assert.equal(board.body.noResponse, 3);
    });

    it('la mamá ve a su hija pidiendo ayuda y al otro hijo «pasando lista»', async () => {
      const reply = await call('GET', `/children?alertId=${alertId}`, undefined, martha);
      const byName = Object.fromEntries(reply.body.children.map((c: any) => [c.fullName.split(' ')[0], c]));
      assert.equal(byName.Laura.status, 'necesita_ayuda');
      assert.match(byName['Andrés'].note, /pasando lista/);
    });
  });

  describe('marcar a salvo desde la lista (el niño sin celular)', () => {
    let lauraId: string;
    let andresId: string;

    before(async () => {
      const roster = await call('GET', `/alerts/${alertId}/roster?grade=${encodeURIComponent('10° B')}`, undefined, carlos);
      lauraId = roster.body.students.find((s: any) => s.fullName.startsWith('Laura')).personId;
      const community = await call('GET', '/community?q=Andr', undefined, admin);
      andresId = community.body.people.find((p: any) => p.fullName.startsWith('Andr')).id;
    });

    it('el docente ve la lista de su grupo', async () => {
      const roster = await call('GET', `/alerts/${alertId}/roster?grade=${encodeURIComponent('10° B')}`, undefined, carlos);
      assert.equal(roster.body.students.length, 2);
    });

    it('NO se puede tapar un pedido de ayuda marcando a salvo', async () => {
      // Un toque accidental en la lista no puede esconder del tablero a quien
      // pidió ayuda.
      const reply = await call('POST', `/alerts/${alertId}/roster/${lauraId}/safe`, undefined, carlos);
      assert.equal(reply.status, 409);
    });

    it('un docente NO marca a alguien de otro grupo', async () => {
      const reply = await call('POST', `/alerts/${alertId}/roster/${andresId}/safe`, undefined, carlos);
      assert.equal(reply.status, 403);
    });

    it('coordinación sí puede marcar a cualquiera, y queda registrado quién', async () => {
      const reply = await call('POST', `/alerts/${alertId}/roster/${andresId}/safe`, undefined, admin);
      assert.equal(reply.status, 200);

      const row = await server.built.db
        .prepare('SELECT reported_by FROM safety_reports WHERE alert_id = ? AND person_id = ?')
        .get(alertId, andresId) as { reported_by: string };
      assert.equal(row.reported_by, '88888888-8888-4888-8888-888888888888');
    });

    it('un estudiante no puede marcar a nadie', async () => {
      assert.equal((await call('POST', `/alerts/${alertId}/roster/${andresId}/safe`, undefined, laura)).status, 403);
    });

    it('un identificador inventado da 404', async () => {
      assert.equal((await call('POST', `/alerts/${alertId}/roster/no-existe/safe`, undefined, admin)).status, 404);
    });
  });

  it('al finalizar la alerta todos reciben el estado vacío', async () => {
    await call('POST', `/alerts/${alertId}/end`, undefined, admin);
    await wait(400);
    for (const stream of [sAdmin, sCarlos, sLaura, sMartha]) {
      const last = stream.events.at(-1);
      assert.equal(last.type, 'estado');
      assert.equal(last.alert, null);
    }
  });
});
