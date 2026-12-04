/**
 * Arranca PGlite una vez antes de que corran las pruebas.
 *
 * En Windows (visto con Node 23), la primera inicialización del WASM de PGlite
 * a veces no termina nunca si ocurre dentro de un hook `before` de `node:test`;
 * el mismo código en el nivel superior del módulo termina en un segundo. Con
 * esta carga previa (`--import`), las bases de cada prueba abren sin colgarse.
 */
import { PGlite } from '@electric-sql/pglite';

const lite = new PGlite('memory://');
await lite.query('select 1');
await lite.close();
