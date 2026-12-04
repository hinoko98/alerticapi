import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  codeHint,
  formatCode,
  generateCode,
  issueUniqueCode,
  normalizeCode,
} from '../src/lib/codes.ts';
import { hashPassword } from '../src/lib/passwords.ts';
import { api, startServer, type Call, type TestServer } from './helpers.ts';

/**
 * Códigos de ocho caracteres: cuatro del colegio y cuatro de la persona, y su
 * emisión en bloque por grupo de grado.
 */
const ADMIN = { email: 'coordinacion@colegio.test', password: 'Clave-De-Prueba-2026' };

describe('formato del código', () => {
  it('son cuatro del colegio y cuatro de la persona', () => {
    const code = generateCode('IICB');
    assert.match(code, /^IICB-[2-9A-HJ-NP-Z]{4}$/);
    assert.equal(formatCode('IICB7K4P'), 'IICB-7K4P');
  });

  it('acepta como lo escribe la gente, pero solo del colegio', () => {
    assert.equal(normalizeCode('iicb 7k4p', 'IICB'), 'IICB7K4P');
    assert.equal(normalizeCode('IICB-7K4P', 'IICB'), 'IICB7K4P');
    assert.equal(normalizeCode('IICB7K4P', 'IICB'), 'IICB7K4P');
    // De otro colegio, o con largo incorrecto: se rechaza sin gastar un hash.
    assert.equal(normalizeCode('XXXX-7K4P', 'IICB'), null);
    assert.equal(normalizeCode('IICB-7K4', 'IICB'), null);
    assert.equal(normalizeCode('IIC-7K4P-2Q9M', 'IICB'), null);
  });

  it('la pista muestra el colegio y dos caracteres de la persona, no más', () => {
    assert.equal(codeHint('IICB7K4P'), 'IICB-7K');
  });
});

describe('códigos en bloque', () => {
  let server: TestServer;
  let call: Call;
  let admin: string;

  before(async () => {
    server = await startServer({ seed: false });
    call = api(server);
    await server.built.db
      .prepare(
        `INSERT INTO people (id, full_name, role, email, password_hash)
         VALUES ('11111111-1111-4111-8111-111111111111', 'Coordinación', 'administrador', ?, ?)`,
      )
      .run(ADMIN.email, await hashPassword(ADMIN.password));
    const login = await call('POST', '/auth/login', ADMIN);
    admin = login.body.token;
  });

  after(async () => {
    await server.close();
  });

  it('dos personas nunca comparten código, aunque haya miles', async () => {
    const db = server.built.db;
    const seen = new Set<string>();
    const insert = db.prepare(
      `INSERT INTO registration_codes (id, person_id, code_hash, code_hint, status)
       VALUES (?, ?, ?, ?, 'pendiente')`,
    );
    await db.prepare(
      `INSERT INTO people (id, full_name, role) VALUES ('22222222-2222-4222-8222-222222222222', 'Prueba Uno', 'acudiente')`,
    ).run();

    for (let i = 0; i < 40; i += 1) {
      const issued = await issueUniqueCode(db, 'IICB', 'secreto-de-pruebas');
      assert.ok(!seen.has(issued.code), `código repetido: ${issued.code}`);
      seen.add(issued.code);
      await insert.run(`c-${i}`, '22222222-2222-4222-8222-222222222222', issued.hash, issued.hint);
    }
    assert.equal(seen.size, 40);
  });

  describe('carga masiva de estudiantes', () => {
    it('crea a todo un grupo y devuelve el código de cada uno', async () => {
      const reply = await call(
        'POST',
        '/community/students/import',
        {
          students: [
            { fullName: 'Ana María Torres Ruiz', grade: '9° A', document: '1001' + '0001' },
            { fullName: 'Pedro Pablo Gómez León', grade: '9° A' },
            { fullName: 'Luisa Fernanda Rojas Díaz', grade: '9° B' },
          ],
        },
        admin,
      );
      assert.equal(reply.status, 201);
      assert.equal(reply.body.created.length, 3);
      for (const row of reply.body.created) {
        assert.match(row.code, /^IICB-[A-Z0-9]{4}$/);
      }
      const list = await call('GET', '/community?role=estudiante&limit=50', undefined, admin);
      assert.equal(list.body.people.length, 3);
    });

    it('es todo o nada: una fila mala no deja ninguna y dice cuál es', async () => {
      const before = await call('GET', '/community?role=estudiante&limit=50', undefined, admin);
      const reply = await call(
        'POST',
        '/community/students/import',
        {
          students: [
            { fullName: 'Marta Lucía Pardo Silva', grade: '7° A' },
            { fullName: 'X', grade: '7° A' },
          ],
        },
        admin,
      );
      assert.equal(reply.status, 400);
      assert.match(reply.body.message ?? reply.body.error?.message ?? '', /Fila 2/);

      const after = await call('GET', '/community?role=estudiante&limit=50', undefined, admin);
      assert.equal(after.body.people.length, before.body.people.length);
    });

    it('rechaza documentos repetidos, en la lista y contra los ya cargados', async () => {
      const inList = await call(
        'POST',
        '/community/students/import',
        {
          students: [
            { fullName: 'Julián David Mora Vega', grade: '8° A', document: '55501234' },
            { fullName: 'Camila Andrea Mora Vega', grade: '8° A', document: '55501234' },
          ],
        },
        admin,
      );
      assert.equal(inList.status, 400);

      const existing = await call(
        'POST',
        '/community/students/import',
        { students: [{ fullName: 'Otra Ana Torres Ruiz', grade: '9° A', document: '10010001' }] },
        admin,
      );
      assert.equal(existing.status, 400);
      assert.match(JSON.stringify(existing.body), /ya está registrado/);
    });

    it('solo la usa el administrador', async () => {
      const reply = await call('POST', '/community/students/import', { students: [] });
      assert.equal(reply.status, 401);
    });
  });

  describe('generar por grupo', () => {
    it('emite solo a los estudiantes del grupo pedido que no tienen código', async () => {
      // Quien se dio de alta ya tiene código; uno nuevo sin código lo simula.
      await server.built.db
        .prepare(
          `INSERT INTO people (id, full_name, role, grade, shift)
           VALUES ('33333333-3333-4333-8333-333333333333', 'Sin Código Aún', 'estudiante', '9° A', 'Mañana')`,
        )
        .run();

      const reply = await call('POST', '/community/codes/generate', { grades: ['9° A'] }, admin);
      assert.equal(reply.status, 200);
      assert.equal(reply.body.issued.length, 1);
      assert.equal(reply.body.issued[0].fullName, 'Sin Código Aún');
      assert.equal(reply.body.issued[0].grade, '9° A');
      assert.match(reply.body.issued[0].code, /^IICB-[A-Z0-9]{4}$/);
    });

    it('con reissue vuelve a emitir los códigos sin usar del grupo y revoca los viejos', async () => {
      const reply = await call(
        'POST',
        '/community/codes/generate',
        { grades: ['9° A'], reissue: true },
        admin,
      );
      assert.equal(reply.status, 200);
      // Los tres del grupo 9° A tienen código sin usar.
      assert.equal(reply.body.issued.length, 3);
      // Ordenados por nombre, para imprimir la lista en orden.
      const names: string[] = reply.body.issued.map((row: { fullName: string }) => row.fullName);
      assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, 'es')));

      const live = await server.built.db
        .prepare(
          `SELECT COUNT(*) AS total FROM registration_codes
            WHERE person_id IN (SELECT id FROM people WHERE grade = '9° A') AND status <> 'revocado'`,
        )
        .get() as { total: number };
      assert.equal(live.total, 3);
    });

    it('no toca a quien ya se registró', async () => {
      const used = await server.built.db
        .prepare(
          `SELECT c.person_id FROM registration_codes c
             JOIN people p ON p.id = c.person_id
            WHERE p.grade = '9° B' AND c.status <> 'revocado' LIMIT 1`,
        )
        .get() as { person_id: string };
      await server.built.db
        .prepare(`UPDATE registration_codes SET status = 'usado' WHERE person_id = ?`)
        .run(used.person_id);

      const reply = await call(
        'POST',
        '/community/codes/generate',
        { grades: ['9° B'], reissue: true },
        admin,
      );
      assert.equal(reply.body.issued.length, 0);
      assert.equal(reply.body.alreadyRegistered, 1);
    });

    it('con includeGuardians también emite a los acudientes del grupo', async () => {
      const guardian = await call(
        'POST',
        '/community/guardians',
        { fullName: 'Rosa Elena Torres Ruiz', children: [] },
        admin,
      );
      assert.equal(guardian.status, 201);
      const student = await server.built.db
        .prepare(`SELECT id FROM people WHERE full_name = 'Ana María Torres Ruiz'`)
        .get() as { id: string };
      await call(
        'PATCH',
        `/community/${guardian.body.person.id}`,
        { children: [{ studentId: student.id, relationship: 'Madre' }] },
        admin,
      );

      const reply = await call(
        'POST',
        '/community/codes/generate',
        { grades: ['9° A'], reissue: true, includeGuardians: true },
        admin,
      );
      const roles = reply.body.issued.map((row: { role: string }) => row.role);
      assert.ok(roles.includes('acudiente'));
      assert.ok(roles.includes('estudiante'));
    });

    it('rechaza un grupo mal escrito', async () => {
      const reply = await call('POST', '/community/codes/generate', { grades: ['décimo'] }, admin);
      assert.equal(reply.status, 400);
    });
  });

  describe('acudiente en la carga', () => {
    it('se busca por documento: se crea con su código y se vincula a todos sus hijos', async () => {
      const reply = await call(
        'POST',
        '/community/students/import',
        {
          students: [
            {
              fullName: 'Sara Milena Cruz Ortiz',
              grade: '5° A',
              guardianName: 'Elena Ortiz Pardo',
              guardianDocument: '63111222',
            },
            {
              fullName: 'Tomás Andrés Cruz Ortiz',
              grade: '3° A',
              guardianName: 'Elena Ortiz Pardo',
              guardianDocument: '63111222',
            },
          ],
        },
        admin,
      );
      assert.equal(reply.status, 201);
      const roles = reply.body.created.map((row: { role: string }) => row.role);
      // Dos estudiantes y **un** acudiente, no dos.
      assert.deepEqual([...roles].sort(), ['acudiente', 'estudiante', 'estudiante']);

      const guardian = await server.built.db
        .prepare(`SELECT id FROM people WHERE document = '63111222'`)
        .get() as { id: string };
      const detail = await call('GET', `/community/${guardian.id}`, undefined, admin);
      assert.equal(detail.body.person.children.length, 2);
    });

    it('un acudiente ya registrado se reutiliza sin código nuevo', async () => {
      const reply = await call(
        'POST',
        '/community/students/import',
        {
          students: [
            {
              fullName: 'Hugo Esteban Cruz Ortiz',
              grade: '1° A',
              guardianName: 'Elena Ortiz Pardo',
              guardianDocument: '63111222',
            },
          ],
        },
        admin,
      );
      assert.equal(reply.body.created.length, 1);
      assert.equal(reply.body.created[0].role, 'estudiante');
    });

    it('el acudiente lleva nombre y documento juntos, y su documento no es de otro rol', async () => {
      const half = await call(
        'POST',
        '/community/students/import',
        { students: [{ fullName: 'Diego Armando Pinto Gil', grade: '2° A', guardianName: 'Ana Gil Ruiz' }] },
        admin,
      );
      assert.equal(half.status, 400);
      assert.match(JSON.stringify(half.body), /acudiente/);

      // El documento de un estudiante no puede ser el de un acudiente.
      const clash = await call(
        'POST',
        '/community/students/import',
        {
          students: [
            {
              fullName: 'Diego Armando Pinto Gil',
              grade: '2° A',
              guardianName: 'Ana Gil Ruiz',
              guardianDocument: '10010001',
            },
          ],
        },
        admin,
      );
      assert.equal(clash.status, 400);
    });
  });

  describe('un código sin usar vence a la hora', () => {
    let personId: string;
    let code: string;

    before(async () => {
      const created = await call(
        'POST',
        '/community/students',
        { fullName: 'Vence Pronto Estudiante', grade: '4° A' },
        admin,
      );
      personId = created.body.person.id;
      code = created.body.code;
    });

    it('vigente: sirve y coordinación lo ve', async () => {
      const detail = await call('GET', `/community/${personId}`, undefined, admin);
      assert.equal(detail.body.person.code, code);
      const check = await call('POST', '/auth/code/validate', { code });
      assert.equal(check.status, 200);
    });

    it('pasada la hora: ya no sirve, se marca vencido y deja de mostrarse', async () => {
      await server.built.db
        .prepare(
          `UPDATE registration_codes SET created_at = alertic_now('-61 minutes') WHERE person_id = ?`,
        )
        .run(personId);

      const check = await call('POST', '/auth/code/validate', { code });
      assert.equal(check.status, 401);
      assert.match(JSON.stringify(check.body), /venci/);
      const redeem = await call('POST', '/auth/code/redeem', { code });
      assert.equal(redeem.status, 401);

      const detail = await call('GET', `/community/${personId}`, undefined, admin);
      assert.equal(detail.body.person.access, 'vencido');
      assert.equal(detail.body.person.code, undefined);

      const list = await call('GET', '/community?q=Vence&limit=5', undefined, admin);
      assert.equal(list.body.people[0].codeStatus, 'vencido');
      assert.equal(list.body.people[0].code, undefined);
    });

    it('generar por grupo le emite otro sin pedir «reemplazar»', async () => {
      const reply = await call('POST', '/community/codes/generate', { grades: ['4° A'] }, admin);
      assert.equal(reply.body.issued.length, 1);
      assert.equal(reply.body.issued[0].personId, personId);
      assert.notEqual(reply.body.issued[0].code, code);

      // El nuevo sí sirve.
      const check = await call('POST', '/auth/code/validate', { code: reply.body.issued[0].code });
      assert.equal(check.status, 200);
    });
  });

  describe('intentos fallidos', () => {
    it('se bloquea a los 15 fallos', async () => {
      for (let i = 0; i < 15; i += 1) {
        const miss = await call('POST', '/auth/code/validate', { code: 'IICB-2222' });
        assert.equal(miss.status, 401, `intento ${i + 1}`);
      }
      const blocked = await call('POST', '/auth/code/validate', { code: 'IICB-2222' });
      assert.equal(blocked.status, 429);
    });
  });

});
