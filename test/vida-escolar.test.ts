import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  api,
  loginAs,
  openStream,
  redeem,
  startServer,
  type Call,
  type TestServer,
} from './helpers.ts';

/**
 * Lo que se agregó con el rediseño: ajustes e información médica, contactos de
 * familia, reportes de riesgo, simulacros y el historial de avisos.
 */
describe('vida escolar', () => {
  let server: TestServer;
  let call: Call;
  let laura: string;
  let andres: string;
  let martha: string;
  let admin: string;
  let carlos: string;
  let nubia: string;

  before(async () => {
    server = await startServer();
    call = api(server);
    laura = await redeem(call, 'laura');
    andres = await redeem(call, 'andres');
    martha = await redeem(call, 'martha');
    admin = (await loginAs(call, 'admin')).token;
    carlos = (await loginAs(call, 'carlos')).token;
    nubia = (await loginAs(call, 'nubia')).token;
  });

  after(async () => {
    await server.close();
  });

  describe('ajustes e información médica', () => {
    it('empiezan con todo encendido y sin nada anotado', async () => {
      const reply = await call('GET', '/me/settings', undefined, laura);
      assert.deepEqual(reply.body.settings, {
        criticalAlerts: true,
        shareLocation: true,
        notifyFamily: true,
        notifyChildSafe: true,
        medicalInfo: null,
      });
    });

    it('se cambian por partes y se recuerdan', async () => {
      const reply = await call(
        'PATCH',
        '/me/settings',
        { shareLocation: false, medicalInfo: '  Asma. Inhalador en la maleta.  ' },
        laura,
      );
      assert.equal(reply.body.settings.shareLocation, false);
      assert.equal(reply.body.settings.criticalAlerts, true);
      assert.equal(reply.body.settings.medicalInfo, 'Asma. Inhalador en la maleta.');

      const again = await call('GET', '/me/settings', undefined, laura);
      assert.equal(again.body.settings.shareLocation, false);

      // Otra persona no ve lo de Laura.
      assert.equal((await call('GET', '/me/settings', undefined, andres)).body.settings.medicalInfo, null);
    });

    it('rechaza campos que no existen y textos muy largos', async () => {
      assert.equal((await call('PATCH', '/me/settings', { rol: 'administrador' }, laura)).status, 400);
      assert.equal((await call('PATCH', '/me/settings', { medicalInfo: 'a'.repeat(501) }, laura)).status, 400);
    });

    it('vaciar la información médica la borra', async () => {
      const reply = await call('PATCH', '/me/settings', { medicalInfo: '' }, laura);
      assert.equal(reply.body.settings.medicalInfo, null);
      await call('PATCH', '/me/settings', { medicalInfo: 'Alergia a la penicilina.' }, laura);
    });

    it('sin sesión no entra', async () => {
      assert.equal((await call('GET', '/me/settings')).status, 401);
    });
  });

  describe('contactos de familia', () => {
    it('trae a los acudientes del colegio, con el celular tapado', async () => {
      const reply = await call('GET', '/me/contacts', undefined, laura);
      assert.equal(reply.status, 200);
      const names = reply.body.contacts.map((c: any) => c.fullName);
      assert.ok(names.some((n: string) => /Martha/.test(n)));
      for (const contact of reply.body.contacts) {
        assert.equal(contact.source, 'colegio');
        if (contact.maskedPhone) assert.match(contact.maskedPhone, /•••/);
      }
      assert.ok(!JSON.stringify(reply.body).includes('"phone"'), 'el celular completo no sale en la respuesta');
    });

    it('se suma un contacto, aparece tapado y se puede quitar', async () => {
      const added = await call(
        'POST',
        '/me/contacts',
        { fullName: 'Tía Rosa Pérez', relationship: 'Tía', phone: '3151234567' },
        laura,
      );
      assert.equal(added.status, 201);
      const mine = added.body.contacts.find((c: any) => c.source === 'agregado');
      assert.equal(mine.fullName, 'Tía Rosa Pérez');
      assert.equal(mine.maskedPhone, '315 ••• 45 67');

      const removed = await call('DELETE', `/me/contacts/${mine.id}`, undefined, laura);
      assert.ok(!removed.body.contacts.some((c: any) => c.source === 'agregado'));
    });

    it('no se puede borrar el contacto de otra persona', async () => {
      const added = await call(
        'POST',
        '/me/contacts',
        { fullName: 'Tío Pedro Gómez', relationship: 'Tío', phone: '3001112233' },
        laura,
      );
      const id = added.body.contacts.find((c: any) => c.source === 'agregado').id;
      assert.equal((await call('DELETE', `/me/contacts/${id}`, undefined, andres)).status, 404);
    });

    it('valida el celular y limita cuántos se agregan; un docente no usa la ruta', async () => {
      assert.equal(
        (await call('POST', '/me/contacts', { fullName: 'Ana Gómez', relationship: 'Tía', phone: 'abc' }, laura)).status,
        400,
      );
      for (let i = 0; i < 6; i += 1) {
        await call('POST', '/me/contacts', { fullName: `Contacto Número${'abcdef'[i]}`, relationship: 'Tío', phone: '300123456' + i }, andres);
      }
      const over = await call('POST', '/me/contacts', { fullName: 'Uno Más Pérez', relationship: 'Tío', phone: '3001234569' }, andres);
      assert.equal(over.status, 409);
      assert.equal((await call('GET', '/me/contacts', undefined, carlos)).status, 403);
    });
  });

  describe('reportes de riesgo', () => {
    let reportId: string;

    it('una persona reporta y ve el estado de su reporte', async () => {
      const sent = await call(
        'POST',
        '/risks',
        { kind: 'grieta', place: 'Bloque A · 2.° piso · pasillo', details: 'Grieta nueva junto a la escalera' },
        laura,
      );
      assert.equal(sent.status, 201);
      reportId = sent.body.report.id;

      const mine = await call('GET', '/risks/mine', undefined, laura);
      assert.equal(mine.body.reports.length, 1);
      assert.equal(mine.body.reports[0].status, 'nuevo');
      // Lo propio no lleva datos de quien reporta: es ella.
      assert.equal(mine.body.reports[0].reporter, undefined);
      // Y los demás no ven el suyo.
      assert.equal((await call('GET', '/risks/mine', undefined, andres)).body.reports.length, 0);
    });

    it('rechaza un tipo que no existe y un lugar vacío', async () => {
      assert.equal((await call('POST', '/risks', { kind: 'ovni', place: 'Patio central' }, laura)).status, 400);
      assert.equal((await call('POST', '/risks', { kind: 'cable', place: ' ' }, laura)).status, 400);
    });

    it('coordinación ve la bandeja completa, con quién reportó', async () => {
      const list = await call('GET', '/risks', undefined, admin);
      assert.equal(list.body.reports.length, 1);
      assert.match(list.body.reports[0].reporter.fullName, /Laura/);
    });

    it('el director de Laura ve su reporte; otro docente, no', async () => {
      assert.equal((await call('GET', '/risks', undefined, carlos)).body.reports.length, 1);
      assert.equal((await call('GET', '/risks', undefined, nubia)).body.reports.length, 0);
      assert.equal((await call('GET', '/risks', undefined, laura)).status, 403);
    });

    it('solo coordinación cambia el estado, y quien reportó se entera en vivo', async () => {
      assert.equal((await call('PATCH', `/risks/${reportId}`, { status: 'atendido' }, carlos)).status, 403);

      const stream = await openStream(server, laura);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const done = await call('PATCH', `/risks/${reportId}`, { status: 'atendido' }, admin);
      assert.equal(done.status, 200);
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.ok(stream.events.some((e) => e.type === 'mi_reporte'));
      stream.close();

      const mine = await call('GET', '/risks/mine', undefined, laura);
      assert.equal(mine.body.reports[0].status, 'atendido');
    });

    it('frena a quien reporta sin parar', async () => {
      let blocked = 0;
      for (let i = 0; i < 9; i += 1) {
        const reply = await call('POST', '/risks', { kind: 'otro', place: `Salón número ${i}` }, martha);
        if (reply.status === 429) blocked += 1;
      }
      assert.ok(blocked > 0);
    });
  });

  describe('simulacros', () => {
    let drillId: string;

    it('coordinación programa uno; todos ven el próximo', async () => {
      const when = new Date(Date.now() + 3 * 24 * 3600_000).toISOString();
      const created = await call(
        'POST',
        '/drills',
        { hazard: 'sismo', scheduledAt: when, scope: 'Todo el colegio', note: 'Traer el carné' },
        admin,
      );
      assert.equal(created.status, 201);
      drillId = created.body.drill.id;

      for (const token of [laura, martha, carlos]) {
        const list = await call('GET', '/drills', undefined, token);
        assert.equal(list.body.next.id, drillId);
        assert.equal(list.body.goalSeconds, 300);
      }
    });

    it('un estudiante no programa, y no se programa en el pasado', async () => {
      const when = new Date(Date.now() + 24 * 3600_000).toISOString();
      assert.equal((await call('POST', '/drills', { hazard: 'sismo', scheduledAt: when }, laura)).status, 403);
      const past = new Date(Date.now() - 24 * 3600_000).toISOString();
      assert.equal((await call('POST', '/drills', { hazard: 'sismo', scheduledAt: past }, admin)).status, 400);
    });

    it('se hace como una alerta marcada «simulacro», y queda realizado', async () => {
      const emitted = await call(
        'POST',
        '/alerts',
        {
          level: 'roja',
          hazard: 'sismo',
          title: 'Simulacro de sismo',
          scope: 'Todo el colegio',
          instructions: ['Agáchate, cúbrete y sujétate', 'Evacúa a tu punto'],
          drill: true,
          drillId,
        },
        admin,
      );
      assert.equal(emitted.status, 201);
      assert.equal(emitted.body.alert.isDrill, true);

      const alertId = emitted.body.alert.id;
      assert.equal(
        (await call('POST', `/alerts/${alertId}/reports`, { status: 'a_salvo', location: 'punto_encuentro' }, laura)).status,
        200,
      );
      await call('POST', `/alerts/${alertId}/end`, undefined, admin);

      const list = await call('GET', '/drills', undefined, laura);
      assert.equal(list.body.next, null, 'el programado ya se hizo');
      assert.equal(list.body.history.length, 1);
      const [result] = list.body.history;
      assert.equal(result.hazard, 'sismo');
      assert.equal(typeof result.mySeconds, 'number');
      assert.equal(result.onTime, true);
      assert.ok(result.schoolPercent > 0);

      // Quien no respondió no tiene tiempo; nadie ve el de otro.
      const other = await call('GET', '/drills', undefined, andres);
      assert.equal(other.body.history[0].mySeconds, null);
    });

    it('una alerta normal no cuenta como simulacro', async () => {
      const emitted = await call(
        'POST',
        '/alerts',
        { level: 'amarilla', hazard: 'lluvia', title: 'Lluvias fuertes', scope: 'Todo el colegio', instructions: ['Quédate dentro'] },
        admin,
      );
      assert.equal(emitted.body.alert.isDrill, false);
      await call('POST', `/alerts/${emitted.body.alert.id}/end`, undefined, admin);
      assert.equal((await call('GET', '/drills', undefined, laura)).body.history.length, 1);
    });

    it('se cancela uno programado', async () => {
      const when = new Date(Date.now() + 5 * 24 * 3600_000).toISOString();
      const created = await call('POST', '/drills', { hazard: 'incendio', scheduledAt: when }, admin);
      const id = created.body.drill.id;
      assert.equal((await call('DELETE', `/drills/${id}`, undefined, admin)).status, 200);
      assert.equal((await call('GET', '/drills', undefined, laura)).body.next, null);
      assert.equal((await call('DELETE', `/drills/${id}`, undefined, admin)).status, 404);
    });
  });

  describe('pedir ayuda con detalle', () => {
    it('el tablero de coordinación trae qué pasó y lo médico; el de un docente, no', async () => {
      const emitted = await call(
        'POST',
        '/alerts',
        { level: 'roja', hazard: 'incendio', title: 'Incendio en el bloque B', scope: 'Todo el colegio', instructions: ['Evacúa'] },
        admin,
      );
      const alertId = emitted.body.alert.id;

      await call(
        'POST',
        `/alerts/${alertId}/reports`,
        { status: 'necesita_ayuda', location: 'salon', helpKind: 'herido', helpDetails: 'Me torcí el tobillo' },
        laura,
      );

      const asAdmin = await call('GET', `/alerts/${alertId}/board`, undefined, admin);
      const [help] = asAdmin.body.needHelpList;
      assert.equal(help.helpKind, 'herido');
      assert.equal(help.helpDetails, 'Me torcí el tobillo');
      assert.equal(help.medicalInfo, 'Alergia a la penicilina.');

      const asTeacher = await call('GET', `/alerts/${alertId}/board`, undefined, carlos);
      assert.equal(asTeacher.body.needHelpList[0].helpKind, 'herido');
      assert.equal('medicalInfo' in asTeacher.body.needHelpList[0], false, 'lo médico solo lo ve coordinación');

      await call('POST', `/alerts/${alertId}/end`, undefined, admin);
    });
  });

  describe('historial de avisos', () => {
    it('junta alertas, simulacros y mis reportes, lo más reciente primero', async () => {
      const feed = await call('GET', '/me/feed', undefined, laura);
      assert.equal(feed.status, 200);
      const kinds = new Set(feed.body.items.map((i: any) => i.kind));
      assert.ok(kinds.has('alerta'));
      assert.ok(kinds.has('simulacro'));
      assert.ok(kinds.has('reporte_riesgo'));

      const times = feed.body.items.map((i: any) => i.at);
      assert.deepEqual(times, [...times].sort().reverse());

      const drill = feed.body.items.find((i: any) => i.kind === 'simulacro');
      assert.equal(drill.myStatus, 'a_salvo');
    });

    it('no incluye los reportes de otra persona', async () => {
      const feed = await call('GET', '/me/feed', undefined, andres);
      assert.ok(!feed.body.items.some((i: any) => i.kind === 'reporte_riesgo'));
    });
  });

  describe('el colegio', () => {
    it('reconoce el código del colegio sin necesitar sesión, como lo escriba la persona', async () => {
      for (const typed of ['IICB', 'iicb', ' iic-b ']) {
        const reply = await call('POST', '/school/check', { code: typed });
        assert.equal(reply.status, 200, typed);
        assert.equal(reply.body.school.name, 'Instituto Integrado de Comercio');
        assert.equal(reply.body.school.city, 'Barbosa, Santander');
      }
    });

    it('rechaza uno que no existe', async () => {
      const reply = await call('POST', '/school/check', { code: 'ZZZZ' });
      assert.equal(reply.status, 404);
      assert.equal(reply.body.error, 'colegio_no_encontrado');
      assert.equal((await call('POST', '/school/check', {})).status, 404);
    });

    it('con sesión, trae nombre y ciudad', async () => {
      const reply = await call('GET', '/school', undefined, laura);
      assert.equal(reply.body.city, 'Barbosa, Santander');
    });
  });

});
