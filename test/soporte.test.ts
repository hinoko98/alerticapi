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
 * Chat con el soporte del colegio: quién escribe, quién lee y quién se entera.
 */
describe('chat con el soporte del colegio', () => {
  let server: TestServer;
  let call: Call;
  let laura: string; // estudiante de 10° B, cuyo director es Carlos
  let andres: string; // estudiante de 6° A, cuya directora es Nubia
  let martha: string; // acudiente, sin docente asignado
  let admin: string;
  let carlos: string;
  let nubia: string;
  let threadLaura: string;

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

  describe('la persona', () => {
    it('empieza con una conversación vacía, asignada a su director de grupo', async () => {
      const reply = await call('GET', '/support/me', undefined, laura);
      assert.equal(reply.status, 200);
      assert.deepEqual(reply.body.messages, []);
      assert.match(reply.body.thread.assignedTo.fullName, /Carlos/);
      threadLaura = reply.body.thread.id;
    });

    it('un acudiente empieza sin docente: la atiende coordinación', async () => {
      const reply = await call('GET', '/support/me', undefined, martha);
      assert.equal(reply.body.thread.assignedTo, null);
    });

    it('escribe, y su mensaje queda en la conversación', async () => {
      const sent = await call('POST', '/support/me/messages', { body: '  Hola, ¿a qué hora es el simulacro?  ' }, laura);
      assert.equal(sent.status, 201);
      assert.equal(sent.body.message.body, 'Hola, ¿a qué hora es el simulacro?');
      assert.equal(sent.body.message.fromStaff, false);

      // Su mensaje y la confirmación automática de ALERTIC.
      const thread = await call('GET', '/support/me', undefined, laura);
      assert.equal(thread.body.messages.length, 2);
      assert.equal(thread.body.messages[0].auto, false);
      assert.equal(thread.body.messages[1].auto, true);
    });

    it('rechaza lo vacío y lo demasiado largo', async () => {
      assert.equal((await call('POST', '/support/me/messages', { body: '   ' }, laura)).status, 400);
      assert.equal((await call('POST', '/support/me/messages', { body: 'a'.repeat(1001) }, laura)).status, 400);
      assert.equal((await call('POST', '/support/me/messages', { texto: 'x' }, laura)).status, 400);
    });

    it('sin sesión no entra, y un docente no usa la ruta de la persona', async () => {
      assert.equal((await call('GET', '/support/me')).status, 401);
      assert.equal((await call('GET', '/support/me', undefined, carlos)).status, 403);
    });
  });

  describe('el colegio', () => {
    it('el director ve la conversación que le asignaron, con quién es y qué dijo', async () => {
      const list = await call('GET', '/support/threads', undefined, carlos);
      assert.equal(list.status, 200);
      assert.equal(list.body.threads.length, 1);
      const [thread] = list.body.threads;
      assert.equal(thread.id, threadLaura);
      assert.equal(thread.unread, 1);
      assert.equal(thread.person.grade, '10° B');
      assert.match(thread.lastMessage.preview, /simulacro/);
    });

    it('otro docente no ve la conversación ni confirma que existe', async () => {
      const list = await call('GET', '/support/threads', undefined, nubia);
      assert.equal(list.body.threads.length, 0);

      const direct = await call('GET', `/support/threads/${threadLaura}`, undefined, nubia);
      assert.equal(direct.status, 404);
      const write = await call('POST', `/support/threads/${threadLaura}/messages`, { body: 'hola' }, nubia);
      assert.equal(write.status, 404);
    });

    it('coordinación ve todas, incluida la del acudiente sin docente', async () => {
      const list = await call('GET', '/support/threads', undefined, admin);
      assert.equal(list.body.threads.length, 1); // martha aún no ha escrito
      await call('POST', '/support/me/messages', { body: 'Buenas, ¿pueden llamarme?' }, martha);
      const again = await call('GET', '/support/threads', undefined, admin);
      assert.equal(again.body.threads.length, 2);
    });

    it('el estudiante no usa las rutas del colegio', async () => {
      assert.equal((await call('GET', '/support/threads', undefined, laura)).status, 403);
      assert.equal((await call('GET', `/support/threads/${threadLaura}`, undefined, laura)).status, 403);
    });

    it('abrir la conversación la marca como leída; responder le llega a la persona', async () => {
      const opened = await call('GET', `/support/threads/${threadLaura}`, undefined, carlos);
      assert.equal(opened.body.messages.length, 2);
      assert.equal((await call('GET', '/support/unread', undefined, carlos)).body.unread, 0);

      const reply = await call(
        'POST',
        `/support/threads/${threadLaura}/messages`,
        { body: 'Es el jueves a las 10.' },
        carlos,
      );
      assert.equal(reply.status, 201);
      assert.equal(reply.body.message.fromStaff, true);
      assert.match(reply.body.message.senderName, /Carlos/);

      // A la persona le aparece sin leer, y al abrirla se limpia.
      assert.equal((await call('GET', '/support/unread', undefined, laura)).body.unread, 1);
      const mine = await call('GET', '/support/me', undefined, laura);
      assert.equal(mine.body.messages.length, 3);
      assert.equal((await call('GET', '/support/unread', undefined, laura)).body.unread, 0);
    });

    it('«after» trae solo lo nuevo', async () => {
      const all = await call('GET', '/support/me', undefined, laura);
      const last = all.body.messages.at(-1).createdAt;
      const none = await call('GET', `/support/me?after=${encodeURIComponent(last)}`, undefined, laura);
      assert.equal(none.body.messages.length, 0);
    });
  });

  describe('asignar', () => {
    it('solo coordinación asigna, y solo a un docente', async () => {
      const byTeacher = await call('PATCH', `/support/threads/${threadLaura}`, { assignedTo: null }, carlos);
      assert.equal(byTeacher.status, 403);

      const list = await call('GET', '/support/assignees', undefined, admin);
      const nubiaId = list.body.teachers.find((t: any) => /Nubia/.test(t.fullName)).id;

      const toStudent = await call('PATCH', `/support/threads/${threadLaura}`, { assignedTo: '00000000-0000-4000-8000-000000000000' }, admin);
      assert.equal(toStudent.status, 400);

      const moved = await call('PATCH', `/support/threads/${threadLaura}`, { assignedTo: nubiaId }, admin);
      assert.equal(moved.status, 200);
      assert.match(moved.body.thread.assignedTo.fullName, /Nubia/);

      // Ahora la ve Nubia y ya no Carlos.
      assert.equal((await call('GET', `/support/threads/${threadLaura}`, undefined, nubia)).status, 200);
      assert.equal((await call('GET', `/support/threads/${threadLaura}`, undefined, carlos)).status, 404);
    });

    it('se puede dejar solo con coordinación', async () => {
      const cleared = await call('PATCH', `/support/threads/${threadLaura}`, { assignedTo: null }, admin);
      assert.equal(cleared.body.thread.assignedTo, null);
      assert.equal((await call('GET', `/support/threads/${threadLaura}`, undefined, nubia)).status, 404);
    });
  });

  describe('en vivo', () => {
    it('avisa —sin el texto— a la persona y a coordinación, y a nadie más', async () => {
      const lauraStream = await openStream(server, laura);
      const andresStream = await openStream(server, andres);
      const adminStream = await openStream(server, admin);
      const carlosStream = await openStream(server, carlos);

      await new Promise((resolve) => setTimeout(resolve, 150));
      await call('POST', `/support/threads/${threadLaura}/messages`, { body: 'Un mensaje secreto' }, admin);
      await new Promise((resolve) => setTimeout(resolve, 250));

      const chats = (stream: { events: any[] }) => stream.events.filter((e) => e.type === 'chat');
      assert.equal(chats(lauraStream).length, 1);
      assert.equal(chats(adminStream).length, 1);
      assert.equal(chats(andresStream).length, 0, 'otro estudiante no se entera');
      assert.equal(chats(carlosStream).length, 0, 'un docente sin la conversación tampoco');
      assert.ok(!JSON.stringify(lauraStream.events).includes('secreto'), 'el aviso no lleva el texto');

      for (const stream of [lauraStream, andresStream, adminStream, carlosStream]) stream.close();
    });
  });

  describe('pedir ayuda', () => {
    it('un mensaje urgente sube la conversación a lo primero y lo marca', async () => {
      // Martha ya escribió antes y Laura también; la urgente es la de Martha.
      const sent = await call(
        'POST',
        '/support/me/messages',
        { body: 'Mi hijo no me contesta, ¿pueden ver?', urgent: true },
        martha,
      );
      assert.equal(sent.body.message.urgent, true);

      const list = await call('GET', '/support/threads', undefined, admin);
      assert.equal(list.body.threads[0].urgent, true);
      assert.match(list.body.threads[0].person.fullName, /Martha/);
      assert.equal(list.body.threads.slice(1).every((t: any) => t.urgent === false), true);

      // Al leerla deja de ser urgente.
      const thread = list.body.threads[0].id;
      await call('GET', `/support/threads/${thread}`, undefined, admin);
      const again = await call('GET', '/support/threads', undefined, admin);
      assert.equal(again.body.threads.every((t: any) => t.urgent === false), true);
    });

    it('lo que escribe el colegio nunca queda como urgente', async () => {
      const mine = await call('GET', '/support/me', undefined, martha);
      const reply = await call(
        'POST',
        `/support/threads/${mine.body.thread.id}/messages`,
        { body: 'Ya la llamamos.', urgent: true },
        admin,
      );
      assert.equal(reply.body.message.urgent, false);
    });
  });

  describe('respuestas automáticas', () => {
    let nubiaId: string;

    before(async () => {
      const list = await call('GET', '/support/assignees', undefined, admin);
      nubiaId = list.body.teachers.find((t: any) => /Nubia/.test(t.fullName)).id;
    });

    it('al escribir, ALERTIC confirma que llegó y a quién se le asignó', async () => {
      // Andrés es de 6° A: su directora es Nubia.
      await call('POST', '/support/me/messages', { body: 'Buenos días, tengo una duda' }, andres);
      const mine = await call('GET', '/support/me', undefined, andres);

      const ack = mine.body.messages.at(-1);
      assert.equal(ack.auto, true);
      assert.equal(ack.fromStaff, true);
      assert.equal(ack.senderName, 'ALERTIC');
      assert.match(ack.body, /Recibimos tu mensaje/);
      assert.match(ack.body, /Nubia/);
      assert.match(ack.body, /tu director de grupo/);
    });

    it('no repite la confirmación en cada mensaje: una vez cada rato', async () => {
      await call('POST', '/support/me/messages', { body: 'Otra cosa más' }, andres);
      const mine = await call('GET', '/support/me', undefined, andres);
      assert.equal(mine.body.messages.filter((m: any) => m.auto).length, 1);
    });

    it('sin docente asignado dice que lo atiende coordinación', async () => {
      // Jorge es acudiente: no tiene director de grupo.
      const jorge = await redeem(call, 'jorge');
      await call('POST', '/support/me/messages', { body: 'Necesito un certificado' }, jorge);
      const mine = await call('GET', '/support/me', undefined, jorge);
      assert.match(mine.body.messages.at(-1).body, /coordinación/);
    });

    it('un pedido de ayuda se confirma aparte y menciona la Línea 123', async () => {
      await call('POST', '/support/me/messages', { body: 'Ayuda, es urgente', urgent: true }, andres);
      const mine = await call('GET', '/support/me', undefined, andres);
      const last = mine.body.messages.at(-1);
      assert.equal(last.auto, true);
      assert.match(last.body, /pedido de ayuda/);
      assert.match(last.body, /Línea 123/);
    });

    it('la persona ve la confirmación como un mensaje sin leer hasta que abre el chat', async () => {
      const sofia = await redeem(call, 'sofia');
      await call('GET', '/support/me', undefined, sofia);
      await call('POST', '/support/me/messages', { body: 'Hola' }, sofia);
      // Escribir marca como leído lo suyo; la confirmación llega después y queda sin leer.
      assert.equal((await call('GET', '/support/unread', undefined, sofia)).body.unread, 1);
      await call('GET', '/support/me', undefined, sofia);
      assert.equal((await call('GET', '/support/unread', undefined, sofia)).body.unread, 0);
    });

    it('en la bandeja del colegio la vista previa es lo que escribió la persona, no la confirmación', async () => {
      const list = await call('GET', '/support/threads', undefined, admin);
      const thread = list.body.threads.find((t: any) => /Andrés/.test(t.person.fullName));
      assert.doesNotMatch(thread.lastMessage.preview, /Recibimos/);
    });

    it('al cambiar quién atiende, le avisa a la persona', async () => {
      const mine = await call('GET', '/support/me', undefined, andres);
      const id = mine.body.thread.id;
      await call('PATCH', `/support/threads/${id}`, { assignedTo: null }, admin);
      const after = await call('GET', '/support/me', undefined, andres);
      const last = after.body.messages.at(-1);
      assert.equal(last.auto, true);
      assert.match(last.body, /Ahora tu conversación la atiende coordinación/);

      await call('PATCH', `/support/threads/${id}`, { assignedTo: nubiaId }, admin);
      const again = await call('GET', '/support/me', undefined, andres);
      assert.match(again.body.messages.at(-1).body, /Nubia/);

      // Reasignar a la misma persona no escribe nada.
      const count = again.body.messages.length;
      await call('PATCH', `/support/threads/${id}`, { assignedTo: nubiaId }, admin);
      assert.equal((await call('GET', '/support/me', undefined, andres)).body.messages.length, count);
    });
  });

  it('frena a quien manda demasiados mensajes en un minuto', async () => {
    let blocked = 0;
    for (let i = 0; i < 25; i += 1) {
      const reply = await call('POST', '/support/me/messages', { body: `mensaje ${i}` }, andres);
      if (reply.status === 429) blocked += 1;
    }
    assert.ok(blocked > 0, 'debió bloquear al pasar de 20 por minuto');
  });
});
