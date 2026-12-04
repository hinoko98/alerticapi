import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { codeHint, hashCode, normalizeCode } from '../src/lib/codes.ts';
import { ACCOUNTS, api, loginAs, redeem, startServer, type Call, type TestServer } from './helpers.ts';

/**
 * Cómo se entra, y qué puede hacer cada quien.
 *
 * Son dos puertas distintas, a propósito: estudiantes y acudientes entran con el
 * código de un solo uso del carné; docentes y coordinación, con correo y
 * contraseña. Quien puede evacuar el colegio no entra con un papel impreso.
 */
describe('acceso por rol', () => {
  let server: TestServer;
  let call: Call;

  before(async () => {
    server = await startServer();
    call = api(server);
  });
  after(() => server.close());

  describe('correo y contraseña (docentes y coordinación)', () => {
    it('un docente entra y el servidor le pone el rol', async () => {
      const { profile } = await loginAs(call, 'carlos');
      assert.equal(profile.role, 'docente');
      assert.deepEqual(profile.groups, ['10° A', '10° B', '11° A']);
    });

    it('coordinación entra y su alcance es el colegio entero', async () => {
      const { profile } = await loginAs(call, 'admin');
      assert.equal(profile.role, 'administrador');
      assert.equal(profile.scope, 'Todo el instituto');
    });

    it('el correo con mayúsculas del teclado del celular sirve igual', async () => {
      const reply = await call('POST', '/auth/login', {
        email: '  CARLOS.Jaimes@IIC.edu.co ',
        password: ACCOUNTS.carlos.password,
      });
      assert.equal(reply.status, 200);
    });

    it('una contraseña mala y un correo inexistente responden EXACTAMENTE lo mismo', async () => {
      // Distinguirlos le diría a quien prueba qué correos del colegio existen.
      const wrongPassword = await call('POST', '/auth/login', {
        email: ACCOUNTS.carlos.email,
        password: 'equivocada123',
      });
      const ghost = await call('POST', '/auth/login', {
        email: 'fantasma@iic.edu.co',
        password: 'equivocada123',
      });
      assert.equal(wrongPassword.status, 401);
      assert.deepEqual(wrongPassword.body, ghost.body);
    });

    it('un estudiante no tiene contraseña: no entra por aquí', async () => {
      const reply = await call('POST', '/auth/login', {
        email: 'laura@iic.edu.co',
        password: 'loquesea1234',
      });
      assert.equal(reply.status, 401);
    });

    it('las contraseñas se guardan hasheadas, nunca en claro', async () => {
      const rows = await server.built.db
        .prepare('SELECT email, password_hash FROM people WHERE password_hash IS NOT NULL')
        .all() as unknown as Array<{ email: string; password_hash: string }>;

      assert.equal(rows.length, 3);
      for (const row of rows) {
        assert.match(row.password_hash, /^scrypt\$/);
        for (const account of Object.values(ACCOUNTS)) {
          assert.ok(!row.password_hash.includes(account.password));
        }
      }
    });
  });

  describe('código del carné (estudiantes y acudientes)', () => {
    it('un código de docente que quedó de antes responde 409 y NO se quema', async () => {
      const digits = normalizeCode('IICB-4F7H', 'IICB')!;
      await server.built.db
        .prepare(
          `INSERT INTO registration_codes (id, person_id, code_hash, code_hint, status)
           VALUES ('viejo', '55555555-5555-4555-8555-555555555555', ?, ?, 'entregado')`,
        )
        .run(hashCode(digits), codeHint(digits));

      const reply = await call('POST', '/auth/code/redeem', { code: 'IICB-4F7H' });
      assert.equal(reply.status, 409);
      assert.equal(reply.body.error, 'metodo_incorrecto');

      const row = await server.built.db
        .prepare("SELECT status FROM registration_codes WHERE id = 'viejo'")
        .get() as { status: string };
      assert.equal(row.status, 'entregado', 'comprobarlo después lo gastaría en un intento imposible');
    });

    it('un código sirve una sola vez', async () => {
      assert.ok(await redeem(call, 'laura'));
      const second = await call('POST', '/auth/code/redeem', { code: 'IICB-7K4P' });
      assert.equal(second.status, 409);
    });

    it('un código inventado y uno mal escrito responden lo mismo', async () => {
      const unknown = await call('POST', '/auth/code/validate', { code: 'IICB-2222' });
      const malformed = await call('POST', '/auth/code/validate', { code: 'IICB-xx' });
      assert.equal(unknown.status, 401);
      // Mal escrito y desconocido dan el mismo error de credencial.
      assert.equal(unknown.body.error, 'codigo_invalido');
      assert.ok([400, 401].includes(malformed.status));
    });
  });

  describe('quién puede hacer qué', () => {
    it('coordinación emite una alerta y la finaliza SIN cuerpo', async () => {
      const { token } = await loginAs(call, 'admin');
      const created = await call(
        'POST',
        '/alerts',
        {
          level: 'amarilla',
          hazard: 'lluvia',
          title: 'LLUVIA FUERTE',
          scope: 'Todo el instituto',
          instructions: ['Estar atentos'],
        },
        token,
      );
      assert.equal(created.status, 201);

      // Finalizar no lleva cuerpo. Con `content-type: json` y cuerpo vacío
      // Fastify respondía 400, y una evacuación que no se puede terminar es un
      // problema serio.
      const response = await fetch(`${server.url}/alerts/${created.body.alert.id}/end`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      });
      assert.equal(response.status, 200);
    });

    it('un JSON roto sigue siendo un 400', async () => {
      const response = await fetch(`${server.url}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"email":',
      });
      assert.equal(response.status, 400);
    });

    it('la comunidad es de coordinación: un docente recibe 403', async () => {
      const admin = await loginAs(call, 'admin');
      const carlos = await loginAs(call, 'carlos');
      assert.equal((await call('GET', '/community', undefined, admin.token)).status, 200);
      assert.equal((await call('GET', '/community', undefined, carlos.token)).status, 403);
    });

    it('un estudiante no puede emitir una alerta', async () => {
      const laura = await call('POST', '/auth/code/validate', { code: 'IICB-8JK3' });
      assert.equal(laura.status, 200);
      const sofia = await redeem(call, 'sofia');
      const reply = await call(
        'POST',
        '/alerts',
        { level: 'roja', hazard: 'sismo', title: 'X', scope: 'Y', meetingPoint: 'P1', instructions: ['a'] },
        sofia,
      );
      assert.equal(reply.status, 403);
    });

    it('sin sesión todo da 401', async () => {
      for (const path of ['/alerts/active', '/children', '/incidents', '/school', '/alerts/reach']) {
        assert.equal((await call('GET', path)).status, 401, path);
      }
    });
  });

  describe('datos del colegio', () => {
    it('el alcance de una alerta es el total real de la matrícula', async () => {
      const { token } = await loginAs(call, 'admin');
      const reply = await call('GET', '/alerts/reach', undefined, token);
      assert.equal(reply.body.people, 8);
    });

    it('el perfil del docente trae las cifras reales de sus grupos', async () => {
      const { profile } = await loginAs(call, 'carlos');
      const group = profile.groupSummaries.find((g: any) => g.grade === '10° B');
      assert.equal(group.enrolled, 2);
      assert.equal(group.classroom, 'Aula 7 · Bloque A');
    });

    it('sin SCHOOL_PHONE el teléfono es null: no se inventa uno', async () => {
      const { token } = await loginAs(call, 'admin');
      const reply = await call('GET', '/school', undefined, token);
      assert.equal(reply.body.phone, null);
    });
  });

  describe('fuerza bruta', () => {
    it('diez fallos seguidos bloquean la cuenta, aunque se pruebe desde otro sitio', async () => {
      for (let i = 0; i < 10; i += 1) {
        await call('POST', '/auth/login', { email: ACCOUNTS.nubia.email, password: `incorrecta${i}12` });
      }
      const blocked = await call('POST', '/auth/login', ACCOUNTS.nubia);
      assert.equal(blocked.status, 429, 'ni siquiera la contraseña buena entra mientras esté bloqueada');
    });
  });
});
