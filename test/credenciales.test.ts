import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { openDatabase } from '../src/db/index.ts';
import { ACCOUNTS, CODES, api, loginAs, redeem, startServer, type Call, type TestServer } from './helpers.ts';

/**
 * Credenciales: cambiar la propia contraseña, renovar un código, dar de baja, y
 * lo que de verdad importa de todo eso: que el cambio **saque** a quien tenía la
 * credencial vieja.
 */
const ID = {
  carlos: '55555555-5555-4555-8555-555555555555',
  sofia: '66666666-6666-4666-8666-666666666666',
  martha: '33333333-3333-4333-8333-333333333333',
  laura: '11111111-1111-4111-8111-111111111111',
};

const FAKE_DEVICE = 'x'.repeat(40);

describe('credenciales', () => {
  let server: TestServer;
  let call: Call;
  let admin: string;

  before(async () => {
    server = await startServer();
    call = api(server);
    admin = (await loginAs(call, 'admin')).token;
  });
  after(() => server.close());

  const devicesOf = async (personId: string) =>
    (
      await server.built.db
        .prepare('SELECT COUNT(*) AS total FROM device_tokens WHERE person_id = ?')
        .get(personId) as { total: number }
    ).total;

  describe('un docente cambia su propia contraseña', () => {
    const next = 'Una-Nueva-Clave-2026';

    it('pide la actual, y equivocarse no lo saca de la app', async () => {
      const { token } = await loginAs(call, 'carlos');

      const wrong = await call(
        'POST',
        '/auth/password',
        { currentPassword: 'no-es-esta-1234', newPassword: next },
        token,
      );
      // Un 401 haría que la app lo creyera sin sesión y lo sacara.
      assert.equal(wrong.status, 400);
      assert.equal(wrong.body.error, 'contrasena_actual_incorrecta');
      assert.equal((await call('GET', '/auth/me', undefined, token)).status, 200);
    });

    it('rechaza una contraseña corta, igual a la actual o igual a su correo', async () => {
      const { token } = await loginAs(call, 'carlos');
      const send = (newPassword: string) =>
        call('POST', '/auth/password', { currentPassword: ACCOUNTS.carlos.password, newPassword }, token);

      assert.equal((await send('corta')).status, 400);
      assert.equal((await send(ACCOUNTS.carlos.password)).status, 400);
      assert.equal((await send(ACCOUNTS.carlos.email)).status, 400);
    });

    it('un estudiante o un acudiente no tienen contraseña que cambiar', async () => {
      const laura = await redeem(call, 'laura');
      const reply = await call(
        'POST',
        '/auth/password',
        { currentPassword: 'cualquiera-123', newPassword: next },
        laura,
      );
      assert.equal(reply.status, 403);
      assert.equal((await call('POST', '/auth/password', {}, undefined)).status, 401);
    });

    it('al cambiarla, las otras sesiones se cierran y esta recibe un token nuevo', async () => {
      const phone = await loginAs(call, 'carlos');
      const other = await loginAs(call, 'carlos');

      const change = await call(
        'POST',
        '/auth/password',
        { currentPassword: ACCOUNTS.carlos.password, newPassword: next },
        phone.token,
      );
      assert.equal(change.status, 200);

      // Quien tuviera la contraseña vieja —un token robado, otro celular— sale.
      assert.equal((await call('GET', '/auth/me', undefined, phone.token)).status, 401);
      assert.equal((await call('GET', '/auth/me', undefined, other.token)).status, 401);
      // Esta sesión sigue, con el token nuevo.
      assert.equal((await call('GET', '/auth/me', undefined, change.body.token)).status, 200);

      assert.equal((await call('POST', '/auth/login', ACCOUNTS.carlos)).status, 401);
      const login = await call('POST', '/auth/login', { email: ACCOUNTS.carlos.email, password: next });
      assert.equal(login.status, 200);
    });
  });

  describe('un código nuevo', () => {
    it('revoca el viejo, saca a quien lo usaba y se entrega una sola vez', async () => {
      const session = await redeem(call, 'sofia');
      const registered = await call('POST', '/devices', { token: FAKE_DEVICE, platform: 'android' }, session);
      assert.equal(registered.status, 200);
      assert.equal((await devicesOf(ID.sofia)), 1);

      const renewed = await call('POST', `/community/${ID.sofia}/code`, undefined, admin);
      assert.equal(renewed.status, 200);
      assert.match(renewed.body.code, /^IICB-[A-Z0-9]{4}$/);

      // El celular que tenía la sesión, y su registro de avisos, ya no existen.
      assert.equal((await call('GET', '/auth/me', undefined, session)).status, 401);
      assert.equal((await devicesOf(ID.sofia)), 0);

      // El código viejo ya no sirve.
      const old = await call('POST', '/auth/code/validate', { code: CODES.sofia });
      assert.equal(old.status, 401);

      // El nuevo sí, y abre una sesión que funciona.
      const fresh = await call('POST', '/auth/code/redeem', { code: renewed.body.code });
      assert.equal(fresh.status, 200);
      assert.equal((await call('GET', '/auth/me', undefined, fresh.body.token)).status, 200);
    });

    it('coordinación ve el código vigente; en la base solo queda hash y copia cifrada', async () => {
      const renewed = await call('POST', `/community/${ID.sofia}/code`, undefined, admin);

      const detail = await call('GET', `/community/${ID.sofia}`, undefined, admin);
      assert.equal(detail.body.person.access, 'pendiente');
      assert.equal(detail.body.person.code, renewed.body.code);

      const list = await call('GET', '/community?limit=200', undefined, admin);
      const rows = list.body.people.filter((person: any) => person.id === ID.sofia);
      assert.equal(rows.length, 1, 'con tres códigos en la tabla, la lista la repetía');
      assert.equal(rows[0].codeStatus, 'pendiente');
      assert.equal(rows[0].code, renewed.body.code);

      const stored = await server.built.db
        .prepare('SELECT code_hash, code_enc FROM registration_codes WHERE person_id = ?')
        .all(ID.sofia) as unknown as Array<{ code_hash: string; code_enc: string | null }>;
      assert.ok(
        stored.every((row) => !row.code_hash.includes(renewed.body.code)),
        'el hash no contiene el código',
      );
      assert.ok(
        stored.every((row) => !(row.code_enc ?? '').includes(renewed.body.code)),
        'la copia está cifrada, no en claro',
      );
    });

    it('a un docente no se le renueva un código: no tiene', async () => {
      assert.equal((await call('POST', `/community/${ID.carlos}/code`, undefined, admin)).status, 409);
    });
  });

  describe('cerrar sesiones sin cambiar nada', () => {
    it('saca a la persona y borra su celular, para un teléfono perdido', async () => {
      const martha = await redeem(call, 'martha');
      await call('POST', '/devices', { token: FAKE_DEVICE.replace(/x/g, 'y'), platform: 'android' }, martha);
      assert.equal((await devicesOf(ID.martha)), 1);

      assert.equal((await call('POST', `/community/${ID.martha}/sign-out`, undefined, admin)).status, 200);

      assert.equal((await call('GET', '/auth/me', undefined, martha)).status, 401);
      assert.equal((await devicesOf(ID.martha)), 0);
    });
  });

  describe('dar de baja a un docente', () => {
    it('ya no entra, ni con la sesión que tenía, y su cuenta queda sin acceso', async () => {
      const login = await call('POST', '/auth/login', {
        email: ACCOUNTS.carlos.email,
        password: 'Una-Nueva-Clave-2026',
      });
      const session = login.body.token;

      const off = await call('POST', `/community/${ID.carlos}/deactivate`, undefined, admin);
      assert.equal(off.status, 200);
      assert.equal(off.body.person.access, 'sin_acceso');
      assert.deepEqual(off.body.person.groups, []);
      assert.equal(off.body.person.homeroomGroup, undefined);

      assert.equal((await call('GET', '/auth/me', undefined, session)).status, 401);
      assert.equal(
        (await call('POST', '/auth/login', { email: ACCOUNTS.carlos.email, password: 'Una-Nueva-Clave-2026' })).status,
        401,
      );

      // Los estudiantes de 10° B ya no ven a Carlos como su director.
      const texts = await server.built.db
        .prepare(`SELECT DISTINCT homeroom_teacher AS t FROM people WHERE role = 'estudiante' AND grade = '10° B'`)
        .all() as unknown as Array<{ t: string | null }>;
      assert.deepEqual(texts.map((row) => row.t), [null]);
    });

    it('no se le puede dar acceso otra vez sin grupos: abriría una app vacía', async () => {
      const reset = await call('POST', `/community/${ID.carlos}/password`, undefined, admin);
      assert.equal(reset.status, 409);
    });

    it('vuelve cuando se le asignan grupos y se le restablece la contraseña', async () => {
      const groups = await call(
        'PATCH',
        `/community/${ID.carlos}`,
        { homeroomGroup: '10° B', groups: ['10° B'] },
        admin,
      );
      assert.equal(groups.status, 200);

      const reset = await call('POST', `/community/${ID.carlos}/password`, undefined, admin);
      assert.equal(reset.status, 200);

      const login = await call('POST', '/auth/login', {
        email: ACCOUNTS.carlos.email,
        password: reset.body.temporaryPassword,
      });
      assert.equal(login.status, 200);
      assert.deepEqual(login.body.profile.groups, ['10° B']);
    });

    it('a un estudiante no se le da de baja: se le revoca el código', async () => {
      assert.equal((await call('POST', `/community/${ID.laura}/deactivate`, undefined, admin)).status, 409);
    });
  });

  describe('sesiones', () => {
    it('un token viejo, de antes de que existiera la versión, sigue valiendo hasta que se cambie algo', async () => {
      const legacy = server.built.app.jwt.sign({ sub: ID.laura, role: 'estudiante' });
      assert.equal((await call('GET', '/auth/me', undefined, legacy)).status, 200);

      await call('POST', `/community/${ID.laura}/sign-out`, undefined, admin);
      assert.equal((await call('GET', '/auth/me', undefined, legacy)).status, 401);
    });

    it('el token de una persona que ya no está en la matrícula no vale', async () => {
      const ghost = server.built.app.jwt.sign({
        sub: '99999999-9999-4999-8999-999999999999',
        role: 'docente',
      });
      assert.equal((await call('GET', '/auth/me', undefined, ghost)).status, 401);
    });
  });

  describe('contra la fuerza bruta al cambiar la contraseña', () => {
    it('diez contraseñas actuales equivocadas bloquean el intento, incluso con la correcta', async () => {
      const fresh = await call('POST', '/auth/login', ACCOUNTS.nubia);
      assert.equal(fresh.status, 200);

      for (let i = 0; i < 10; i++) {
        await call(
          'POST',
          '/auth/password',
          { currentPassword: `equivocada-${i}-xx`, newPassword: 'Otra-Clave-Larga-1' },
          fresh.body.token,
        );
      }
      const blocked = await call(
        'POST',
        '/auth/password',
        { currentPassword: ACCOUNTS.nubia.password, newPassword: 'Otra-Clave-Larga-1' },
        fresh.body.token,
      );
      assert.equal(blocked.status, 429);
    });
  });
});

describe('una base de datos que ya existía', () => {
  it('reabrirla aplica el esquema otra vez sin perder a nadie', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'alertic-'));

    try {
      const first = await openDatabase(dir);
      await first
        .prepare(`INSERT INTO people (id, full_name, role, grade) VALUES ('a', 'Laura Pérez', 'estudiante', '10° B')`)
        .run();
      await first.close();

      const db = await openDatabase(dir);
      try {
        const laura = await db
          .prepare("SELECT full_name, session_version FROM people WHERE id = 'a'")
          .get();
        assert.equal(laura.full_name, 'Laura Pérez');
        assert.equal(laura.session_version, 0);

        const protocols = await db.prepare('SELECT COUNT(*) AS total FROM protocols').get();
        assert.equal(protocols.total, 4);
      } finally {
        await db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
