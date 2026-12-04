import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { hashPassword } from '../src/lib/passwords.ts';
import { api, startServer, type Call, type TestServer } from './helpers.ts';

/**
 * El servidor el primer día: **vacío**, sin una sola persona de prueba, con un
 * administrador y la configuración mínima.
 *
 * Es la situación real de un colegio que acaba de instalar ALERTIC, y la que
 * antes no se probaba: todas las pruebas arrancaban con una matrícula inventada y
 * por eso nadie había comprobado que sin ella nada se rompiera. Aquí se cuida
 * que todo responda bien estando vacío, y que coordinación pueda cargar la
 * comunidad entera desde el panel: dar de alta, editar y eliminar.
 */
const ADMIN = { email: 'coordinacion@colegio.test', password: 'Clave-De-Prueba-2026' };

describe('un servidor vacío', () => {
  let server: TestServer;
  let call: Call;
  let admin: string;

  before(async () => {
    server = await startServer({ seed: false });
    call = api(server);

    // Como `npm run admin:create`: el único usuario que existe al empezar.
    await server.built.db
      .prepare(
        `INSERT INTO people (id, full_name, role, email, password_hash)
         VALUES ('00000000-0000-4000-8000-000000000001', 'Admin De Prueba', 'administrador', ?, ?)`,
      )
      .run(ADMIN.email, await hashPassword(ADMIN.password));

    admin = (await call('POST', '/auth/login', ADMIN)).body.token;
  });
  after(() => server.close());

  describe('responde vacío, no se rompe', () => {
    it('no hay ninguna persona de prueba: solo el administrador', async () => {
      const people = await server.built.db.prepare('SELECT role FROM people').all() as unknown as Array<{ role: string }>;
      assert.deepEqual(people.map((row) => row.role), ['administrador']);
    });

    it('la comunidad, los grupos y las cifras están en cero', async () => {
      const community = await call('GET', '/community', undefined, admin);
      assert.equal(community.status, 200);
      // El administrador es la única persona.
      assert.deepEqual(community.body.people.map((p: any) => p.role), ['administrador']);

      const stats = await call('GET', '/community/stats', undefined, admin);
      assert.equal(stats.body.total, 1);
      assert.equal(stats.body.activeCodes, 0);
      assert.equal(stats.body.pendingCodes, 0);

      assert.deepEqual((await call('GET', '/community/groups', undefined, admin)).body.groups, []);
    });

    it('sin alertas, sin historial, sin reportes y sin avisos', async () => {
      assert.equal((await call('GET', '/alerts/active', undefined, admin)).body.alert, null);
      assert.deepEqual((await call('GET', '/alerts/history', undefined, admin)).body.alerts, []);
      assert.deepEqual((await call('GET', '/incidents', undefined, admin)).body.incidents, []);
      assert.deepEqual((await call('GET', '/hazards/signals', undefined, admin)).body.signals, []);
    });

    it('trae la configuración mínima: un protocolo por amenaza y un punto de encuentro', async () => {
      const protocols = await call('GET', '/protocols', undefined, admin);
      assert.deepEqual(
        protocols.body.protocols.map((p: any) => p.hazard).sort(),
        ['incendio', 'inundacion', 'lluvia', 'sismo'],
      );

      const points = await call('GET', '/meeting-points', undefined, admin);
      assert.equal(points.body.meetingPoints.length, 1);
      assert.equal(points.body.meetingPoints[0].code, 'P1');
      // Genérico: ningún lugar inventado del colegio.
      assert.ok(!/cancha|placa|bloque|aula/i.test(JSON.stringify(points.body)));
    });

    it('reiniciar no pisa lo que coordinación ya editó', async () => {
      await call(
        'PUT',
        '/protocols/sismo',
        { beforeSteps: ['Paso mío'], duringSteps: ['Durante mío'], afterSteps: [] },
        admin,
      );
      // Instalar la configuración otra vez (lo que pasa en cada arranque).
      const { installDefaults } = await import('../src/db/defaults.ts');
      await installDefaults(server.built.db);

      const sismo = (await call('GET', '/protocols', undefined, admin)).body.protocols.find(
        (p: any) => p.hazard === 'sismo',
      );
      assert.deepEqual(sismo.duringSteps, ['Durante mío']);
    });
  });

  describe('dar de alta, editar y eliminar', () => {
    let studentId: string;
    let studentCode: string;
    let guardianId: string;
    let teacherId: string;

    it('da de alta a un estudiante, con su código de un solo uso', async () => {
      const reply = await call(
        'POST',
        '/community/students',
        { fullName: 'Ana María Torres Ruiz', grade: '9° A', classroom: 'Aula 3', document: '1020304050' },
        admin,
      );
      assert.equal(reply.status, 201);
      assert.match(reply.body.code, /^IICB-[A-Z0-9]{4}$/);
      assert.equal(reply.body.person.grade, '9° A');
      assert.equal(reply.body.person.shift, 'Mañana');
      // Sin escoger punto de encuentro, recibe el principal del colegio.
      assert.equal(reply.body.person.meetingPoint, 'P1');
      studentId = reply.body.person.id;
      studentCode = reply.body.code;

      // Coordinación lo ve mientras está vigente.
      const detail = await call('GET', `/community/${studentId}`, undefined, admin);
      assert.equal(detail.body.person.code, studentCode);
    });

    it('el estudiante entra con ese código y su app trae todo lo que necesita', async () => {
      const redeem = await call('POST', '/auth/code/redeem', { code: studentCode });
      assert.equal(redeem.status, 200);
      const profile = redeem.body.profile;
      assert.equal(profile.role, 'estudiante');
      assert.equal(profile.grade, '9° A');
      assert.equal(profile.meetingPoint.code, 'P1');
      assert.deepEqual(profile.guardians, []);
    });

    it('rechaza un documento repetido, un grupo mal escrito y campos que no existen', async () => {
      const base = { fullName: 'Pedro Pablo León Díaz', grade: '9° A' };
      assert.equal((await call('POST', '/community/students', { ...base, document: '1020304050' }, admin)).status, 409);
      assert.equal((await call('POST', '/community/students', { ...base, grade: '9a' }, admin)).status, 400);
      assert.equal((await call('POST', '/community/students', { ...base, role: 'administrador' }, admin)).status, 400);
      assert.equal((await call('POST', '/community/students', { ...base, meetingPoint: 'P9' }, admin)).status, 400);
      assert.equal((await call('POST', '/community/students', { fullName: 'X' }, admin)).status, 400);
    });

    it('da de alta a un acudiente vinculado al estudiante', async () => {
      const reply = await call(
        'POST',
        '/community/guardians',
        {
          fullName: 'Martha Gómez Ardila',
          phone: '310 555 4521',
          children: [{ studentId, relationship: 'Madre' }],
        },
        admin,
      );
      assert.equal(reply.status, 201);
      guardianId = reply.body.person.id;
      assert.equal(reply.body.person.children[0].fullName, 'Ana María Torres Ruiz');
      assert.equal(reply.body.person.children[0].relationship, 'Madre');

      // Visto desde el estudiante.
      const student = await call('GET', `/community/${studentId}`, undefined, admin);
      assert.equal(student.body.person.guardians[0].fullName, 'Martha Gómez Ardila');

      // La app del acudiente ve a su hijo.
      const redeem = await call('POST', '/auth/code/redeem', { code: reply.body.code });
      assert.equal(redeem.body.profile.children[0].grade, '9° A');
    });

    it('no vincula a un acudiente con quien no es estudiante ni con quien no existe', async () => {
      const ghost = await call(
        'POST',
        '/community/guardians',
        { fullName: 'Luis Alberto Mora', children: [{ studentId: '99999999-9999-4999-8999-999999999999', relationship: 'Padre' }] },
        admin,
      );
      assert.equal(ghost.status, 400);

      // No quedó a medias: la transacción se deshizo y no hay un Luis suelto.
      const left = await server.built.db
        .prepare(`SELECT COUNT(*) AS total FROM people WHERE full_name = 'Luis Alberto Mora'`)
        .get() as { total: number };
      assert.equal(left.total, 0);

      const toAdmin = await call(
        'POST',
        '/community/guardians',
        { fullName: 'Luis Alberto Mora', children: [{ studentId: '00000000-0000-4000-8000-000000000001', relationship: 'Padre' }] },
        admin,
      );
      assert.equal(toAdmin.status, 400);
    });

    it('edita al acudiente: celular, documento y a quién tiene a cargo', async () => {
      const second = await call(
        'POST',
        '/community/students',
        { fullName: 'Camilo Andrés Rojas Pinto', grade: '9° A' },
        admin,
      );
      const secondId = second.body.person.id;

      const edit = await call(
        'PATCH',
        `/community/${guardianId}`,
        {
          phone: '3115557788',
          document: '63456789',
          children: [
            { studentId, relationship: 'Madre' },
            { studentId: secondId, relationship: 'Madre' },
          ],
        },
        admin,
      );
      assert.equal(edit.status, 200);
      assert.equal(edit.body.person.phone, '3115557788');
      assert.equal(edit.body.person.children.length, 2);

      // Quitar a uno: la lista se reemplaza, no se acumula.
      const one = await call(
        'PATCH',
        `/community/${guardianId}`,
        { children: [{ studentId: secondId, relationship: 'Padre' }] },
        admin,
      );
      assert.deepEqual(one.body.person.children.map((c: any) => c.fullName), ['Camilo Andrés Rojas Pinto']);

      // Un campo que no es de acudientes no se acepta.
      assert.equal((await call('PATCH', `/community/${guardianId}`, { grade: '9° A' }, admin)).status, 400);

      // Eliminar a Camilo no deja un vínculo colgando.
      assert.equal((await call('DELETE', `/community/${secondId}`, undefined, admin)).status, 200);
      const after = await call('GET', `/community/${guardianId}`, undefined, admin);
      assert.deepEqual(after.body.person.children, []);
    });

    it('da de alta a un docente que dirige el grupo, y los estudiantes lo ven', async () => {
      const reply = await call(
        'POST',
        '/community/teachers',
        {
          fullName: 'Carlos Alberto Jaimes Duarte',
          email: 'carlos@colegio.test',
          subject: 'Contabilidad',
          homeroomGroup: '9° A',
        },
        admin,
      );
      assert.equal(reply.status, 201);
      teacherId = reply.body.person.id;

      const student = (await call('POST', '/auth/code/redeem', { code: studentCode })).status;
      // El código ya se usó dos pasos atrás: no entra por segunda vez.
      assert.equal(student, 409);

      const text = await server.built.db
        .prepare(`SELECT homeroom_teacher AS t FROM people WHERE id = ?`)
        .get(studentId) as { t: string | null };
      // «Carlos Alberto Jaimes Duarte»: el primer apellido es el tercero.
      assert.equal(text.t, 'Carlos Jaimes');
    });

    it('un docente que emitió una alerta no se elimina: se le da de baja', async () => {
      const login = await call('POST', '/auth/login', {
        email: 'carlos@colegio.test',
        password: (
          await call('POST', `/community/${teacherId}/password`, undefined, admin)
        ).body.temporaryPassword,
      });
      const issued = await call(
        'POST',
        '/alerts',
        {
          level: 'amarilla',
          hazard: 'lluvia',
          title: 'Lluvia fuerte',
          scope: 'Todo el instituto',
          instructions: ['Quédate en el salón'],
        },
        login.body.token,
      );
      assert.equal(issued.status, 201);

      const del = await call('DELETE', `/community/${teacherId}`, undefined, admin);
      assert.equal(del.status, 409);
      assert.match(del.body.message, /baja/);

      // Sigue ahí, intacto.
      assert.equal((await call('GET', `/community/${teacherId}`, undefined, admin)).status, 200);
      assert.equal((await call('POST', `/community/${teacherId}/deactivate`, undefined, admin)).status, 200);
    });

    it('elimina a un estudiante y a un acudiente, y dejan de existir', async () => {
      assert.equal((await call('DELETE', `/community/${guardianId}`, undefined, admin)).status, 200);
      assert.equal((await call('DELETE', `/community/${studentId}`, undefined, admin)).status, 200);

      assert.equal((await call('GET', `/community/${studentId}`, undefined, admin)).status, 404);
      assert.equal((await call('DELETE', `/community/${studentId}`, undefined, admin)).status, 404);

      // Con ellos se fue lo suyo: código y vínculos.
      for (const table of ['registration_codes', 'guardianships']) {
        const left = await server.built.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number };
        assert.equal(left.total, 0, table);
      }
    });

    it('a un administrador no se le elimina desde el panel, y solo coordinación elimina', async () => {
      const adminId = '00000000-0000-4000-8000-000000000001';
      assert.equal((await call('DELETE', `/community/${adminId}`, undefined, admin)).status, 403);

      const created = await call(
        'POST',
        '/community/students',
        { fullName: 'Sara Lucía Vega Prada', grade: '8° B' },
        admin,
      );
      const student = (await call('POST', '/auth/code/redeem', { code: created.body.code })).body.token;
      assert.equal((await call('DELETE', `/community/${created.body.person.id}`, undefined, student)).status, 403);
      assert.equal((await call('DELETE', `/community/${created.body.person.id}`)).status, 401);
    });
  });

  describe('puntos de encuentro y protocolos', () => {
    it('coordinación crea, cambia y quita puntos; el código lo pone el servidor', async () => {
      const created = await call(
        'POST',
        '/meeting-points',
        { name: 'Zona alta', routeHint: 'Subiendo por la escalera norte', distanceMeters: 120, walkMinutes: 2, onlyFor: 'inundacion' },
        admin,
      );
      assert.equal(created.status, 201);
      assert.equal(created.body.code, 'P2');

      const edit = await call('PATCH', '/meeting-points/P2', { walkMinutes: 3 }, admin);
      assert.equal(edit.status, 200);
      const list = (await call('GET', '/meeting-points', undefined, admin)).body.meetingPoints;
      const p2 = list.find((p: any) => p.code === 'P2');
      assert.equal(p2.walkMinutes, 3);
      assert.equal(p2.onlyFor, 'inundacion');

      assert.equal((await call('DELETE', '/meeting-points/P2', undefined, admin)).status, 200);
    });

    it('un punto se ubica en el mapa con latitud y longitud, siempre juntas', async () => {
      const created = await call(
        'POST',
        '/meeting-points',
        { name: 'Parqueadero', routeHint: 'Por la entrada principal', latitude: 5.9337, longitude: -73.6216 },
        admin,
      );
      assert.equal(created.status, 201);
      const code = created.body.code;

      const find = async () =>
        (await call('GET', '/meeting-points', undefined, admin)).body.meetingPoints.find((p: any) => p.code === code);
      assert.equal((await find()).latitude, 5.9337);
      assert.equal((await find()).longitude, -73.6216);

      // Una sola de las dos no ubica nada.
      assert.equal((await call('PATCH', `/meeting-points/${code}`, { latitude: 5.9 }, admin)).status, 400);
      assert.equal(
        (await call('POST', '/meeting-points', { name: 'Solo lat', routeHint: 'Por ahí', latitude: 5.9 }, admin)).status,
        400,
      );
      // Fuera de rango tampoco.
      assert.equal((await call('PATCH', `/meeting-points/${code}`, { latitude: 91, longitude: 0 }, admin)).status, 400);

      // Cambiar otra cosa no borra las coordenadas; mandarlas en null sí las quita.
      await call('PATCH', `/meeting-points/${code}`, { walkMinutes: 4 }, admin);
      assert.equal((await find()).latitude, 5.9337);
      await call('PATCH', `/meeting-points/${code}`, { latitude: null, longitude: null }, admin);
      assert.equal((await find()).latitude, null);

      await call('DELETE', `/meeting-points/${code}`, undefined, admin);
    });

    it('no deja sin punto general ni quita uno que tiene estudiantes', async () => {
      // Con estudiantes asignados, tampoco se puede.
      assert.equal((await call('DELETE', '/meeting-points/P1', undefined, admin)).status, 409);

      // Sin estudiantes, el único punto general sigue sin poder quitarse: una
      // alerta roja necesita decir a dónde ir.
      await server.built.db.prepare('UPDATE people SET meeting_point = NULL').run();
      const last = await call('DELETE', '/meeting-points/P1', undefined, admin);
      assert.equal(last.status, 409);
      assert.match(last.body.message, /al menos un punto/);
      await server.built.db.prepare(`UPDATE people SET meeting_point = 'P1' WHERE role = 'estudiante'`).run();

      await call('POST', '/meeting-points', { name: 'Cancha', routeHint: 'Por el pasillo central' }, admin);
      const student = await call(
        'POST',
        '/community/students',
        { fullName: 'Tomás Felipe Ortiz Rey', grade: '7° A', meetingPoint: 'P2' },
        admin,
      );
      assert.equal(student.body.person.meetingPoint, 'P2');
      assert.equal((await call('DELETE', '/meeting-points/P2', undefined, admin)).status, 409);

      await call('PATCH', `/community/${student.body.person.id}`, { meetingPoint: 'P1' }, admin);
      assert.equal((await call('DELETE', '/meeting-points/P2', undefined, admin)).status, 200);
    });

    it('una alerta roja sin punto usa el principal; con uno que no existe, se rechaza', async () => {
      const body = {
        level: 'roja',
        hazard: 'sismo',
        title: 'Sismo',
        scope: 'Todo el instituto',
        instructions: ['Sal en fila'],
      };
      // La amarilla que emitió el docente antes sigue activa: se finaliza.
      const active = (await call('GET', '/alerts/active', undefined, admin)).body.alert;
      if (active) await call('POST', `/alerts/${active.id}/end`, undefined, admin);

      assert.equal((await call('POST', '/alerts', { ...body, meetingPoint: 'P9' }, admin)).status, 400);

      const ok = await call('POST', '/alerts', body, admin);
      assert.equal(ok.status, 201);
      assert.equal(ok.body.alert.meetingPoint, 'P1');
      await call('POST', `/alerts/${ok.body.alert.id}/end`, undefined, admin);
    });

    it('un docente no edita puntos ni protocolos', async () => {
      const created = await call(
        'POST',
        '/community/teachers',
        { fullName: 'Nubia Silva Castro', email: 'nubia@colegio.test', subject: 'Matemáticas', groups: ['6° A'] },
        admin,
      );
      const teacher = (
        await call('POST', '/auth/login', { email: 'nubia@colegio.test', password: created.body.temporaryPassword })
      ).body.token;

      assert.equal((await call('POST', '/meeting-points', { name: 'X1', routeHint: 'Y1' }, teacher)).status, 403);
      assert.equal((await call('PUT', '/protocols/sismo', { beforeSteps: [], duringSteps: ['Paso uno'], afterSteps: [] }, teacher)).status, 403);
    });
  });
});
