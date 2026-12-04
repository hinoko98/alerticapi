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
 * Reportes de emergencia de la comunidad.
 *
 * Un estudiante ve humo y lo avisa. **Nunca emite una alerta**: avisa, y un
 * docente o coordinación decide. Estas pruebas cuidan tres cosas: que el aviso
 * llegue a quien tiene que verlo, que no llegue a quien no, y que nadie pueda
 * usar el botón para llenar de ruido la bandeja de coordinación.
 */
describe('reportes de emergencia', () => {
  let server: TestServer;
  let call: Call;
  let admin: string;
  let carlos: string; // director de 10° B
  let nubia: string; // otro grupo
  let laura: string; // estudiante de 10° B
  let martha: string; // acudiente
  let sAdmin: LiveStream;
  let sCarlos: LiveStream;
  let sLaura: LiveStream;
  let incidentId: string;

  before(async () => {
    server = await startServer();
    call = api(server);

    admin = (await loginAs(call, 'admin')).token;
    carlos = (await loginAs(call, 'carlos')).token;
    nubia = (await loginAs(call, 'nubia')).token;
    laura = await redeem(call, 'laura');
    martha = await redeem(call, 'martha');

    sAdmin = await openStream(server, admin);
    sCarlos = await openStream(server, carlos);
    sLaura = await openStream(server, laura);
    await wait(300);
  });

  after(async () => {
    for (const stream of [sAdmin, sCarlos, sLaura]) stream.close();
    await server.close();
  });

  describe('reportar', () => {
    it('una estudiante reporta un incendio', async () => {
      const reply = await call('POST', '/incidents', { hazard: 'incendio', details: 'Humo\ndetrás\u0000 del bloque B' }, laura);
      assert.equal(reply.status, 201);
      assert.equal(reply.body.incident.status, 'nuevo');
      incidentId = reply.body.incident.id;
    });

    it('quien reporta solo recibe confirmación, sin datos de nadie más', async () => {
      const reply = await call('POST', '/incidents', { hazard: 'incendio' }, laura);
      assert.deepEqual(Object.keys(reply.body.incident).sort(), ['createdAt', 'hazard', 'id', 'status']);
    });

    it('un doble toque no duplica el reporte', async () => {
      const reply = await call('POST', '/incidents', { hazard: 'incendio' }, laura);
      assert.equal(reply.status, 200);
      assert.equal(reply.body.repeated, true);
      assert.equal(reply.body.incident.id, incidentId);
    });

    it('un acudiente no puede reportar', async () => {
      assert.equal((await call('POST', '/incidents', { hazard: 'sismo' }, martha)).status, 403);
    });

    it('lo que viene mal se rechaza', async () => {
      assert.equal((await call('POST', '/incidents', { hazard: 'zombis' }, laura)).status, 400);
      assert.equal((await call('POST', '/incidents', {}, laura)).status, 400);
      assert.equal((await call('POST', '/incidents', { hazard: 'sismo', details: 'x'.repeat(200) }, laura)).status, 400);
      assert.equal((await call('POST', '/incidents', { hazard: 'sismo' })).status, 401);
    });
  });

  describe('quién se entera', () => {
    it('coordinación y el director de grupo por el canal en vivo', () => {
      assert.ok(sAdmin.events.some((e) => e.type === 'incidente'));
      assert.ok(sCarlos.events.some((e) => e.type === 'incidente'));
    });

    it('la estudiante NO recibe el aviso', () => {
      assert.ok(!sLaura.events.some((e) => e.type === 'incidente'));
    });

    it('el aviso no lleva contenido ni nombres: se vuelve a pedir la bandeja', () => {
      for (const event of sAdmin.events.filter((e) => e.type === 'incidente')) {
        assert.deepEqual(Object.keys(event), ['type']);
      }
    });
  });

  describe('qué ve cada quien en la bandeja', () => {
    it('coordinación ve quién reportó, y el detalle limpio de caracteres de control', async () => {
      const reply = await call('GET', '/incidents', undefined, admin);
      assert.equal(reply.body.incidents.length, 1);
      assert.match(reply.body.incidents[0].reporter.fullName, /^Laura/);
      assert.equal(reply.body.incidents[0].reporter.grade, '10° B');
      assert.equal(reply.body.incidents[0].details, 'Humo detrás  del bloque B');
    });

    it('el director de grupo lo ve', async () => {
      assert.equal((await call('GET', '/incidents', undefined, carlos)).body.incidents.length, 1);
    });

    it('una docente de OTRO grupo no lo ve', async () => {
      assert.equal((await call('GET', '/incidents', undefined, nubia)).body.incidents.length, 0);
    });

    it('un estudiante no puede leer la bandeja', async () => {
      assert.equal((await call('GET', '/incidents', undefined, laura)).status, 403);
    });
  });

  describe('frenar el abuso', () => {
    it('el límite es por PERSONA, no por IP: en el colegio todos comparten la misma', async () => {
      await call('POST', '/incidents', { hazard: 'sismo' }, laura);
      await call('POST', '/incidents', { hazard: 'lluvia' }, laura);
      await call('POST', '/incidents', { hazard: 'inundacion' }, laura);

      // Se resuelve el de sismo para que el siguiente no cuente como doble toque.
      const open = (await call('GET', '/incidents', undefined, admin)).body.incidents;
      const sismo = open.find((i: any) => i.hazard === 'sismo');
      await call('POST', `/incidents/${sismo.id}/handle`, { status: 'descartado' }, admin);

      const spam = await call('POST', '/incidents', { hazard: 'sismo' }, laura);
      assert.equal(spam.status, 429);
      assert.match(spam.body.message, /avisa a un docente en persona/);
    });
  });

  describe('atender', () => {
    it('una docente de otro grupo NO puede atenderlo', async () => {
      assert.equal((await call('POST', `/incidents/${incidentId}/handle`, { status: 'atendido' }, nubia)).status, 403);
    });

    it('un estado inventado da 400', async () => {
      assert.equal((await call('POST', `/incidents/${incidentId}/handle`, { status: 'resuelto' }, carlos)).status, 400);
    });

    it('el director de grupo lo atiende, y queda quién', async () => {
      const reply = await call('POST', `/incidents/${incidentId}/handle`, { status: 'atendido' }, carlos);
      assert.equal(reply.body.status, 'atendido');

      const all = (await call('GET', '/incidents?status=todos', undefined, admin)).body.incidents;
      assert.match(all.find((i: any) => i.id === incidentId).handledBy, /^Carlos/);
    });

    it('atenderlo otra vez no pisa lo anterior (es idempotente)', async () => {
      const reply = await call('POST', `/incidents/${incidentId}/handle`, { status: 'descartado' }, admin);
      assert.equal(reply.body.status, 'atendido');
    });

    it('ya no sale entre los abiertos', async () => {
      const open = (await call('GET', '/incidents', undefined, admin)).body.incidents;
      assert.ok(!open.some((i: any) => i.id === incidentId));
    });
  });

  describe('escalar a alerta', () => {
    it('coordinación emite una alerta a partir de un reporte y queda enlazado', async () => {
      const open = (await call('GET', '/incidents', undefined, admin)).body.incidents;
      const target = open[0];

      const alert = await call(
        'POST',
        '/alerts',
        {
          level: 'naranja',
          hazard: target.hazard,
          title: 'ALERTA',
          scope: 'Todo el instituto',
          instructions: ['Prepárate'],
          incidentId: target.id,
        },
        admin,
      );
      assert.equal(alert.status, 201);

      const after = (await call('GET', '/incidents?status=todos', undefined, admin)).body.incidents;
      const escalated = after.find((i: any) => i.id === target.id);
      assert.equal(escalated.status, 'escalado');

      const row = await server.built.db
        .prepare('SELECT alert_id FROM incident_reports WHERE id = ?')
        .get(target.id) as { alert_id: string };
      assert.equal(row.alert_id, alert.body.alert.id);
    });
  });
});
