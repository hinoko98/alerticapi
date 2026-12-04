import { randomUUID } from 'node:crypto';
import { loadConfig } from '../src/config.ts';
import { openDatabase, type Database } from '../src/db/index.ts';
import { codeHint, hashCode, normalizeCode } from '../src/lib/codes.ts';
import { hashPassword, normalizeEmail } from '../src/lib/passwords.ts';

/**
 * Matrícula de PRUEBA, solo para las pruebas automáticas.
 *
 * Vive en `test/` a propósito: **no forma parte del servidor**. Un servidor real
 * arranca vacío, con un administrador que se crea con `npm run admin:create`, y
 * coordinación carga la comunidad desde el panel. Los códigos y contraseñas de
 * aquí son públicos —están en el repositorio—, así que nunca deben existir en
 * una base de datos de verdad.
 *
 * Sirve a las pruebas (que la siembran en una base en memoria) y a las pruebas de
 * integración de la app, con `npm run seed:demo` sobre una base **aparte**.
 */

/**
 * Códigos fijos de prueba. **Solo estudiantes y acudientes.**
 *
 * Los docentes y el administrador ya no tienen código: entran con correo y
 * contraseña, que es la única forma para ellos.
 */
const FIXED_CODES: Record<string, string> = {
  laura: 'IICB-7K4P',
  martha: 'IICB-3HW8',
  sofia: 'IICB-8JK3',
  andres: 'IICB-9RT2',
  jorge: 'IICB-5BN6',
};

/**
 * La base es PostgreSQL (PGlite en las pruebas), que no conoce `INSERT OR REPLACE`
 * de SQLite. La matrícula de prueba se carga sobre una base vacía, así que basta
 * con no repetir lo que ya está.
 */
function ignoreConflicts(sql: string): string {
  return sql.replace('INSERT OR REPLACE INTO', 'INSERT INTO') + ' ON CONFLICT DO NOTHING';
}

/**
 * Lo que la base instala sola al abrirse (el punto P1 y un protocolo por
 * amenaza, ver `src/db/defaults.ts`) sí existe antes de sembrar: ahí la versión
 * de prueba tiene que **reemplazarla**, como hacía `INSERT OR REPLACE`.
 */
function replaceOnConflict(sql: string, key: string, columns: string[]): string {
  const set = columns.map((column) => `${column} = excluded.${column}`).join(', ');
  return `${sql.replace('INSERT OR REPLACE INTO', 'INSERT INTO')} ON CONFLICT (${key}) DO UPDATE SET ${set}`;
}

const MEETING_POINT_COLUMNS = ['name', 'route_hint', 'distance_meters', 'walk_minutes', 'only_for_hazard'];

/**
 * Cuentas de prueba de quienes entran con contraseña.
 *
 * En producción esto no existe: el administrador crea las cuentas desde el
 * panel y cada quien elige su contraseña la primera vez que entra.
 */
const FIXED_ACCOUNTS: Record<string, { email: string; password: string }> = {
  carlos: { email: 'carlos.jaimes@iic.edu.co', password: 'Contabilidad2026' },
  nubia: { email: 'nubia.silva@iic.edu.co', password: 'Matematicas2026' },
  rectoria: { email: 'coordinacion@iic.edu.co', password: 'Barbosa2026Riesgo' },
};

async function insertPerson(
  db: Database,
  person: {
    id: string;
    fullName: string;
    role: 'estudiante' | 'docente' | 'acudiente' | 'administrador';
    email?: string;
    password?: string;
    document?: string;
    grade?: string;
    shift?: string;
    classroom?: string;
    homeroomTeacher?: string;
    meetingPoint?: string;
    phone?: string;
    subject?: string;
    homeroomGroup?: string;
  },
): Promise<void> {
  await db.prepare(ignoreConflicts(`INSERT OR REPLACE INTO people
       (id, full_name, role, document, email, password_hash, grade, shift,
        classroom, homeroom_teacher, meeting_point, phone, subject, homeroom_group)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  ).run(
    person.id,
    person.fullName,
    person.role,
    person.document ?? null,
    person.email ? normalizeEmail(person.email) : null,
    // Se hashea aquí igual que en producción: la matrícula de prueba no debe
    // ser el único sitio donde una contraseña viva en claro.
    person.password ? await hashPassword(person.password) : null,
    person.grade ?? null,
    person.shift ?? null,
    person.classroom ?? null,
    person.homeroomTeacher ?? null,
    person.meetingPoint ?? null,
    person.phone ?? null,
    person.subject ?? null,
    person.homeroomGroup ?? null,
  );
}

async function insertCode(db: Database, personId: string, plainCode: string): Promise<void> {
  const digits = normalizeCode(plainCode, 'IICB');
  if (!digits) {
    throw new Error(`Código de prueba inválido: ${plainCode}`);
  }
  await db.prepare(ignoreConflicts(`INSERT OR REPLACE INTO registration_codes
       (id, person_id, code_hash, code_hint, status)
     VALUES (?, ?, ?, ?, 'entregado')`),
  ).run(randomUUID(), personId, hashCode(digits), codeHint(digits));
}

export async function seed(db: Database): Promise<void> {
  await db.transaction(async (db) => {
    // Puntos de encuentro del plan de evacuación.
    await db.prepare(replaceOnConflict(`INSERT OR REPLACE INTO meeting_points
         (code, name, route_hint, distance_meters, walk_minutes, only_for_hazard)
       VALUES ('P1', 'Cancha central', 'Desde Aula 7 · 60 m por el corredor sur', 60, 1, NULL)`, 'code', MEETING_POINT_COLUMNS),
    ).run();
    await db.prepare(
      `UPDATE meeting_points SET latitude = 5.93345, longitude = -73.62135 WHERE code = 'P1'`,
    ).run();
    await db.prepare(replaceOnConflict(`INSERT OR REPLACE INTO meeting_points
         (code, name, route_hint, distance_meters, walk_minutes, only_for_hazard)
       VALUES ('P2', 'Placa alta', 'Subiendo por la escalera B · 120 m', 120, 2, 'inundacion')`, 'code', MEETING_POINT_COLUMNS),
    ).run();

    const ids = {
      laura: '11111111-1111-4111-8111-111111111111',
      andres: '22222222-2222-4222-8222-222222222222',
      martha: '33333333-3333-4333-8333-333333333333',
      jorge: '44444444-4444-4444-8444-444444444444',
      carlos: '55555555-5555-4555-8555-555555555555',
      sofia: '66666666-6666-4666-8666-666666666666',
      nubia: '77777777-7777-4777-8777-777777777777',
      rectoria: '88888888-8888-4888-8888-888888888888',
    };

    await insertPerson(db, {
      id: ids.laura,
      fullName: 'Laura Camila Pérez Gómez',
      role: 'estudiante',
      document: '1098765432',
      grade: '10° B',
      shift: 'Mañana',
      classroom: 'Aula 7 · Bloque A',
      homeroomTeacher: 'Carlos Jaimes',
      meetingPoint: 'P1',
    });

    await insertPerson(db, {
      id: ids.andres,
      fullName: 'Andrés Felipe Pérez Gómez',
      role: 'estudiante',
      document: '1098765433',
      grade: '6° A',
      shift: 'Mañana',
      classroom: 'Aula 2 · Bloque A',
      homeroomTeacher: 'Nubia Silva',
      meetingPoint: 'P1',
    });

    await insertPerson(db, {
      id: ids.sofia,
      fullName: 'Sofía Arenas Villamizar',
      role: 'estudiante',
      document: '1098765434',
      grade: '10° B',
      shift: 'Mañana',
      classroom: 'Aula 7 · Bloque A',
      homeroomTeacher: 'Carlos Jaimes',
      meetingPoint: 'P1',
    });

    await insertPerson(db, {
      id: ids.martha,
      fullName: 'Martha Gómez Ardila',
      role: 'acudiente',
      document: '63456789',
      phone: '3105554521',
    });

    await insertPerson(db, {
      id: ids.jorge,
      fullName: 'Jorge Pérez Rueda',
      role: 'acudiente',
      document: '91234567',
      phone: '3115557788',
    });

    await insertPerson(db, {
      id: ids.carlos,
      fullName: 'Carlos Jaimes Duarte',
      role: 'docente',
      document: '13890123',
      subject: 'Contabilidad',
      homeroomGroup: '10° B',
      email: FIXED_ACCOUNTS.carlos!.email,
      password: FIXED_ACCOUNTS.carlos!.password,
    });

    await insertPerson(db, {
      id: ids.nubia,
      fullName: 'Nubia Silva Castro',
      role: 'docente',
      document: '63111222',
      subject: 'Matemáticas',
      homeroomGroup: '6° A',
      email: FIXED_ACCOUNTS.nubia!.email,
      password: FIXED_ACCOUNTS.nubia!.password,
    });

    // Coordinación de gestión del riesgo: la persona que maneja el panel, carga
    // la matrícula, publica los protocolos y decide si un aviso externo se
    // convierte en alerta.
    await insertPerson(db, {
      id: ids.rectoria,
      fullName: 'Gloria Amparo Rueda Sánchez',
      role: 'administrador',
      document: '28456712',
      email: FIXED_ACCOUNTS.rectoria!.email,
      password: FIXED_ACCOUNTS.rectoria!.password,
    });

    const guardianships: Array<[string, string, string]> = [
      [ids.martha, ids.laura, 'Madre'],
      [ids.martha, ids.andres, 'Madre'],
      [ids.jorge, ids.laura, 'Padre'],
      [ids.jorge, ids.andres, 'Padre'],
    ];
    for (const [guardian, student, relationship] of guardianships) {
      await db.prepare(ignoreConflicts(`INSERT OR REPLACE INTO guardianships (guardian_id, student_id, relationship)
         VALUES (?, ?, ?)`),
      ).run(guardian, student, relationship);
    }

    const teaching: Array<[string, string]> = [
      [ids.carlos, '10° A'],
      [ids.carlos, '10° B'],
      [ids.carlos, '11° A'],
      [ids.nubia, '6° A'],
      [ids.nubia, '7° B'],
    ];
    for (const [teacher, grade] of teaching) {
      await db.prepare(ignoreConflicts(`INSERT OR REPLACE INTO teaching_assignments (teacher_id, grade) VALUES (?, ?)`),
      ).run(teacher, grade);
    }

    await db.prepare('DELETE FROM registration_codes').run();
    await insertCode(db, ids.laura, FIXED_CODES.laura!);
    await insertCode(db, ids.martha, FIXED_CODES.martha!);
    await insertCode(db, ids.sofia, FIXED_CODES.sofia!);
    await insertCode(db, ids.andres, FIXED_CODES.andres!);
    await insertCode(db, ids.jorge, FIXED_CODES.jorge!);

    const protocols: Array<[string, string[], string[], string[]]> = [
      [
        'sismo',
        ['Ubica la salida más cercana a tu salón', 'Aprende dónde queda el punto P1'],
        [
          'Cúbrete bajo el pupitre hasta que pare',
          'Aléjate de ventanas y estantes',
          'No corras ni uses las escaleras mientras tiembla',
        ],
        ['Sal en fila con tu grupo', 'Ve al punto P1 y marca que estás bien'],
      ],
      [
        'inundacion',
        ['No cruces la quebrada cuando llueva fuerte'],
        ['Sube al punto P2, en la placa alta', 'No intentes recuperar cosas'],
        ['Espera la autorización para bajar'],
      ],
      [
        'incendio',
        ['Ubica los extintores de tu bloque'],
        ['Sal agachado si hay humo', 'No uses el ascensor ni vuelvas por nada'],
        ['Repórtate en el punto de encuentro'],
      ],
      [
        'lluvia',
        ['Revisa la alerta antes de salir del colegio'],
        ['Quédate bajo techo', 'No cruces el patio ni la quebrada'],
        ['Sigue las indicaciones de tu docente'],
      ],
    ];

    for (const [hazard, before, during, after] of protocols) {
      await db.prepare(replaceOnConflict(`INSERT OR REPLACE INTO protocols (hazard, before_steps, during_steps, after_steps)
         VALUES (?, ?, ?, ?)`, 'hazard', ['before_steps', 'during_steps', 'after_steps']),
      ).run(hazard, JSON.stringify(before), JSON.stringify(during), JSON.stringify(after));
    }

  })
}

// Ejecutado directamente: `npm run seed:demo`.
if (process.argv[1]?.endsWith('seed.ts')) {
  const config = loadConfig();

  // Se niega a sembrar una base de verdad: las cuentas de prueba tienen
  // contraseñas públicas. Con `DATABASE_URL` (Supabase) solo siembra con --force.
  const target = config.DATABASE_URL ?? config.DATABASE_DIR;
  if (config.DATABASE_URL && !process.argv.includes('--force')) {
    console.error(
      'Me niego a sembrar datos de prueba en una base PostgreSQL remota.\n'
        +'Usa una carpeta local aparte:  DATABASE_DIR=./data/demo npm run seed:demo',
    );
    process.exitCode = 1;
  } else {
    const db = await openDatabase(target);
    // Con `await`: hashear las contraseñas es asíncrono, y sin esperarlo la base
    // de datos se cerraría a mitad de la carga.
    await seed(db);
    await db.close();

    console.log('Matrícula de prueba cargada en ' + target + '.');
    console.log('');
    console.log('Códigos (estudiantes y acudientes):');
    for (const [name, code] of Object.entries(FIXED_CODES)) {
      console.log('  ' + name.padEnd(10) + ' ' + code);
    }
    console.log('');
    console.log('Cuentas (docentes y administrador) · «Ya tengo cuenta»:');
    for (const [name, account] of Object.entries(FIXED_ACCOUNTS)) {
      console.log('  ' + name.padEnd(10) + ' ' + account.email.padEnd(28) + ' ' + account.password);
    }
  }
}
