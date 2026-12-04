import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ACCOUNTS, api, loginAs, redeem, startServer, type Call, type TestServer } from './helpers.ts';

/**
 * Lo que coordinación puede cambiar desde el panel: de qué grupo es cada
 * estudiante, quién dirige cada grupo, y las credenciales de cada persona.
 *
 * Lo que más se cuida es lo que parece un detalle: que restablecer una
 * contraseña **saque** a quien tenía la vieja, que una credencial nueva se vea
 * una sola vez, y que un cambio de director llegue a quien recibe los reportes.
 */
const ID = {
  laura: '11111111-1111-4111-8111-111111111111',
  martha: '33333333-3333-4333-8333-333333333333',
  carlos: '55555555-5555-4555-8555-555555555555',
  sofia: '66666666-6666-4666-8666-666666666666',
  nubia: '77777777-7777-4777-8777-777777777777',
  rectoria: '88888888-8888-4888-8888-888888888888',
};

describe('administración de la comunidad', () => {
  let server: TestServer;
  let call: Call;
  let admin: string;

  before(async () => {
    server = await startServer();
    call = api(server);
    admin = (await loginAs(call, 'admin')).token;
  });
  after(() => server.close());

  const homeroomText = async (grade: string) =>
    (
      await server.built.db
        .prepare(
          `SELECT DISTINCT homeroom_teacher AS t FROM people
            WHERE role = 'estudiante' AND grade = ?`,
        )
        .all(grade) as unknown as Array<{ t: string | null }>
    ).map((row) => row.t);

  describe('quién puede', () => {
    it('solo coordinación: docentes, estudiantes y desconocidos reciben el no', async () => {
      const carlos = (await loginAs(call, 'carlos')).token;
      const laura = await redeem(call, 'laura');

      for (const [token, expected] of [
        [carlos, 403],
        [laura, 403],
        [undefined, 401],
      ] as const) {
        assert.equal((await call('GET', '/community/groups', undefined, token)).status, expected);
        assert.equal((await call('GET', `/community/${ID.sofia}`, undefined, token)).status, expected);
        assert.equal(
          (await call('PATCH', `/community/${ID.sofia}`, { grade: '6° A' }, token)).status,
          expected,
        );
        assert.equal(
          (await call('POST', `/community/${ID.carlos}/password`, undefined, token)).status,
          expected,
        );
        assert.equal(
          (await call('POST', '/community/teachers', {}, token)).status,
          expected,
        );
      }
    });

    it('las cuentas de coordinación no se tocan desde el panel', async () => {
      const edit = await call('PATCH', `/community/${ID.rectoria}`, { fullName: 'Otra Persona' }, admin);
      assert.equal(edit.status, 403);
      assert.equal((await call('POST', `/community/${ID.rectoria}/password`, undefined, admin)).status, 403);
      assert.equal((await call('POST', `/community/${ID.rectoria}/sign-out`, undefined, admin)).status, 403);
    });
  });

  describe('cambiar de grupo a un estudiante', () => {
    it('la lista de grupos viene ordenada por número, no por texto, con su director', async () => {
      const { body } = await call('GET', '/community/groups', undefined, admin);
      const names = body.groups.map((group: any) => group.grade);

      // Por texto, «10° A» iría antes que «6° A».
      assert.deepEqual(names, ['6° A', '7° B', '10° A', '10° B', '11° A']);

      const tenB = body.groups.find((group: any) => group.grade === '10° B');
      assert.equal(tenB.enrolled, 2);
      assert.equal(tenB.director.id, ID.carlos);
      assert.equal(body.groups.find((group: any) => group.grade === '10° A').director, null);
    });

    it('cambia de grupo, hereda el salón del grupo y el director que le corresponde', async () => {
      const move = await call('PATCH', `/community/${ID.laura}`, { grade: '6° A' }, admin);
      assert.equal(move.status, 200);
      assert.equal(move.body.person.grade, '6° A');
      // El salón de 6° A es el de Andrés: no se queda con el del grupo viejo.
      assert.equal(move.body.person.classroom, 'Aula 2 · Bloque A');

      // El texto que ve el estudiante en su perfil.
      assert.deepEqual((await homeroomText('6° A')), ['Nubia Silva']);
    });

    it('un grupo sin salón conocido lo deja vacío en vez de arrastrar uno ajeno', async () => {
      const move = await call('PATCH', `/community/${ID.laura}`, { grade: '11° A' }, admin);
      assert.equal(move.body.person.grade, '11° A');
      assert.equal(move.body.person.classroom, undefined);
      // 11° A no tiene director: no se queda con el de otro grupo.
      assert.deepEqual((await homeroomText('11° A')), [null]);
    });

    it('vuelve a su grupo y se le puede fijar el salón a mano', async () => {
      const back = await call(
        'PATCH',
        `/community/${ID.laura}`,
        { grade: '10° B', classroom: 'Aula 8 · Bloque A', shift: 'Tarde' },
        admin,
      );
      assert.equal(back.body.person.grade, '10° B');
      assert.equal(back.body.person.classroom, 'Aula 8 · Bloque A');
      assert.equal(back.body.person.shift, 'Tarde');
      assert.deepEqual((await homeroomText('10° B')), ['Carlos Jaimes']);
    });

    it('rechaza un grupo mal escrito, un campo que no es de estudiantes y un cuerpo vacío', async () => {
      const badGroup = await call('PATCH', `/community/${ID.laura}`, { grade: '10b' }, admin);
      assert.equal(badGroup.status, 400);
      assert.match(badGroup.body.message, /grupo/);

      // `subject` es de docentes: no se ignora en silencio.
      const wrongField = await call('PATCH', `/community/${ID.laura}`, { subject: 'Física' }, admin);
      assert.equal(wrongField.status, 400);

      assert.equal((await call('PATCH', `/community/${ID.laura}`, {}, admin)).status, 400);
      assert.equal((await call('PATCH', '/community/no-es-un-id', { grade: '6° A' }, admin)).status, 400);
      assert.equal(
        (await call('PATCH', '/community/99999999-9999-4999-8999-999999999999', { grade: '6° A' }, admin)).status,
        404,
      );
    });
  });

  describe('cambiar de docente', () => {
    it('quien toma un grupo lo dirige, el anterior deja de dirigirlo y el servidor lo dice', async () => {
      const take = await call('PATCH', `/community/${ID.nubia}`, { homeroomGroup: '10° B' }, admin);
      assert.equal(take.status, 200);
      assert.equal(take.body.person.homeroomGroup, '10° B');
      // El director siempre dicta en su grupo.
      assert.ok(take.body.person.groups.includes('10° B'));
      assert.equal(take.body.replacedDirector.id, ID.carlos);
      assert.equal(take.body.replacedDirector.group, '10° B');

      const carlos = await call('GET', `/community/${ID.carlos}`, undefined, admin);
      assert.equal(carlos.body.person.homeroomGroup, undefined);

      // Lo que ven los estudiantes de ese grupo.
      assert.deepEqual((await homeroomText('10° B')), ['Nubia Silva']);
    });

    it('el reporte de un estudiante le llega al nuevo director, ya no al anterior', async () => {
      const sofia = await redeem(call, 'sofia');
      const report = await call('POST', '/incidents', { hazard: 'incendio' }, sofia);
      assert.equal(report.status, 201);

      // El nuevo director ve los reportes del grupo que acaba de recibir.
      const nubia = (await loginAs(call, 'nubia')).token;
      const seen = await call('GET', '/incidents', undefined, nubia);
      assert.equal(seen.body.incidents.length, 1);
    });

    it('un docente con acceso no puede quedarse sin ningún grupo', async () => {
      const empty = await call(
        'PATCH',
        `/community/${ID.carlos}`,
        { groups: [], homeroomGroup: null },
        admin,
      );
      assert.equal(empty.status, 400);
      assert.match(empty.body.message, /al menos un grupo/);
      // Y la transacción se deshizo: sigue con sus grupos.
      const still = await call('GET', `/community/${ID.carlos}`, undefined, admin);
      assert.deepEqual(still.body.person.groups, ['10° A', '10° B', '11° A']);
    });

    it('devuelve la dirección a quien la tenía y cambia materia y grupos que dicta', async () => {
      const back = await call(
        'PATCH',
        `/community/${ID.carlos}`,
        { homeroomGroup: '10° B', subject: 'Contabilidad y finanzas', groups: ['10° B', '11° A'] },
        admin,
      );
      assert.equal(back.status, 200);
      assert.equal(back.body.replacedDirector.id, ID.nubia);
      assert.equal(back.body.person.subject, 'Contabilidad y finanzas');
      assert.deepEqual(back.body.person.groups, ['10° B', '11° A']);
      assert.deepEqual((await homeroomText('10° B')), ['Carlos Jaimes']);

      // Nubia perdió 6° A cuando tomó 10° B (un docente dirige un solo grupo):
      // se le devuelve para lo que sigue.
      const restore = await call('PATCH', `/community/${ID.nubia}`, { homeroomGroup: '6° A' }, admin);
      assert.equal(restore.status, 200);
    });

    it('cambiar el correo exige que no lo use nadie más, y el viejo deja de servir', async () => {
      const taken = await call(
        'PATCH',
        `/community/${ID.carlos}`,
        { email: ACCOUNTS.nubia.email.toUpperCase() },
        admin,
      );
      assert.equal(taken.status, 409);

      const change = await call(
        'PATCH',
        `/community/${ID.carlos}`,
        { email: 'Carlos.Nuevo@iic.edu.co' },
        admin,
      );
      assert.equal(change.status, 200);
      assert.equal(change.body.person.email, 'carlos.nuevo@iic.edu.co');

      const oldEmail = await call('POST', '/auth/login', ACCOUNTS.carlos);
      assert.equal(oldEmail.status, 401);
      const newEmail = await call('POST', '/auth/login', {
        email: 'carlos.nuevo@iic.edu.co',
        password: ACCOUNTS.carlos.password,
      });
      assert.equal(newEmail.status, 200);
    });
  });

  describe('crear un docente', () => {
    let created: { id: string; email: string; password: string };

    it('lo crea con una contraseña que elige el servidor y se ve una sola vez', async () => {
      const reply = await call(
        'POST',
        '/community/teachers',
        {
          fullName: 'Ana María Torres Ruiz',
          email: 'Ana.Torres@iic.edu.co',
          subject: 'Inglés',
          groups: ['7° B', '10° A'],
        },
        admin,
      );
      assert.equal(reply.status, 201);
      assert.match(reply.body.temporaryPassword, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      assert.equal(reply.body.person.email, 'ana.torres@iic.edu.co');
      // Por número, no por texto: 7° B antes que 10° A.
      assert.deepEqual(reply.body.person.groups, ['7° B', '10° A']);
      assert.equal(reply.body.person.access, 'con_cuenta');
      created = {
        id: reply.body.person.id,
        email: 'ana.torres@iic.edu.co',
        password: reply.body.temporaryPassword,
      };

      // Esa contraseña no queda en ningún sitio en claro.
      const row = await server.built.db
        .prepare('SELECT password_hash FROM people WHERE id = ?')
        .get(created.id) as { password_hash: string };
      assert.ok(!row.password_hash.includes(created.password));
      const again = await call('GET', `/community/${created.id}`, undefined, admin);
      assert.ok(!JSON.stringify(again.body).includes(created.password));
    });

    it('entra con esa contraseña y su app trae sus grupos', async () => {
      const login = await call('POST', '/auth/login', {
        email: created.email,
        password: created.password,
      });
      assert.equal(login.status, 200);
      assert.equal(login.body.profile.role, 'docente');
      assert.deepEqual(login.body.profile.groups, ['7° B', '10° A']);
    });

    it('rechaza un correo repetido, un docente sin grupo y datos malos', async () => {
      const base = { fullName: 'Pedro Pablo León Díaz', subject: 'Física', groups: ['6° A'] };

      const repeated = await call(
        'POST',
        '/community/teachers',
        { ...base, email: ACCOUNTS.nubia.email },
        admin,
      );
      assert.equal(repeated.status, 409);

      const noGroup = await call(
        'POST',
        '/community/teachers',
        { ...base, email: 'pedro@iic.edu.co', groups: [] },
        admin,
      );
      assert.equal(noGroup.status, 400);

      const badEmail = await call('POST', '/community/teachers', { ...base, email: 'no-es-correo' }, admin);
      assert.equal(badEmail.status, 400);
      assert.match(badEmail.body.message, /correo/);

      const badName = await call('POST', '/community/teachers', { ...base, email: 'p@iic.edu.co', fullName: '<b>x</b>' }, admin);
      assert.equal(badName.status, 400);

      const extra = await call(
        'POST',
        '/community/teachers',
        { ...base, email: 'p@iic.edu.co', role: 'administrador' },
        admin,
      );
      // Nadie se crea como coordinación mandando el rol en el cuerpo.
      assert.equal(extra.status, 400);
    });

    it('un docente nuevo que toma la dirección de un grupo la quita a quien la tenía', async () => {
      const reply = await call(
        'POST',
        '/community/teachers',
        {
          fullName: 'Luis Alberto Mora Pinto',
          email: 'luis.mora@iic.edu.co',
          subject: 'Sociales',
          homeroomGroup: '6° A',
        },
        admin,
      );
      assert.equal(reply.status, 201);
      assert.equal(reply.body.replacedDirector.id, ID.nubia);
      assert.deepEqual((await homeroomText('6° A')), ['Luis Mora']);
    });
  });

  describe('contraseñas', () => {
    it('restablecer saca a quien tenía la contraseña vieja y su sesión abierta', async () => {
      const before = await loginAs(call, 'nubia');
      assert.equal((await call('GET', '/auth/me', undefined, before.token)).status, 200);

      const reset = await call('POST', `/community/${ID.nubia}/password`, undefined, admin);
      assert.equal(reset.status, 200);
      assert.match(reset.body.temporaryPassword, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

      // La sesión que ya estaba abierta deja de valer en el acto.
      assert.equal((await call('GET', '/auth/me', undefined, before.token)).status, 401);
      // La contraseña vieja ya no entra; la nueva sí.
      assert.equal((await call('POST', '/auth/login', ACCOUNTS.nubia)).status, 401);
      const fresh = await call('POST', '/auth/login', {
        email: ACCOUNTS.nubia.email,
        password: reset.body.temporaryPassword,
      });
      assert.equal(fresh.status, 200);
      assert.equal((await call('GET', '/auth/me', undefined, fresh.body.token)).status, 200);
    });

    it('restablecer le quita el bloqueo por intentos fallidos', async () => {
      const email = 'luis.mora@iic.edu.co';
      const luis = (
        await server.built.db.prepare('SELECT id FROM people WHERE email = ?').get(email) as { id: string }
      ).id;

      for (let i = 0; i < 10; i++) {
        await call('POST', '/auth/login', { email, password: 'equivocada1234' });
      }
      assert.equal((await call('POST', '/auth/login', { email, password: 'equivocada1234' })).body.error, 'demasiados_intentos');

      const reset = await call('POST', `/community/${luis}/password`, undefined, admin);
      const login = await call('POST', '/auth/login', {
        email,
        password: reset.body.temporaryPassword,
      });
      assert.equal(login.status, 200);
    });
  });

  describe('el listado de comunidad', () => {
    it('muestra con quién está vinculada cada persona y el estado real de cada cuenta', async () => {
      const { body } = await call('GET', '/community?limit=200', undefined, admin);
      const byId = new Map(body.people.map((person: any) => [person.id, person]));

      assert.equal((byId.get(ID.sofia) as any).linkedTo, null);
      assert.equal((byId.get(ID.laura) as any).linkedTo, 'Jorge Pérez, Martha Gómez');
      assert.equal((byId.get(ID.martha) as any).linkedTo, 'Andrés (6° A), Laura (10° B)');

      const carlos = byId.get(ID.carlos) as any;
      assert.equal(carlos.grade, 'Dir. 10° B');
      assert.match(carlos.linkedTo, /^Contabilidad y finanzas · 10° B, 11° A$/);
      assert.equal(carlos.codeStatus, 'con_cuenta');
    });
  });
});
