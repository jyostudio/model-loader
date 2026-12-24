import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { FBXLoader, OBJLoader, MTLLoader } from '../dist/index.js';

const runs = Number(process.env.BENCH_RUNS || 5);
const measure = (name, fn) => {
  const start = performance.now();
  const result = fn();
  const ms = performance.now() - start;
  console.log(`${name}: ${ms.toFixed(2)} ms`);
  return { name, ms, result };
};

const nurbs = await readFile(new URL('../test-assets/nurbs.fbx', import.meta.url));
const obj = await readFile(new URL('../test-assets/suzanne.obj', import.meta.url), 'utf8');
const mtl = await readFile(new URL('../test-assets/suzanne.mtl', import.meta.url), 'utf8');
for (let i = 0; i < 3; i++) new FBXLoader().parse(nurbs);
for (let i = 0; i < runs; i++) {
  measure(`FBX NURBS parse #${i + 1}`, () => new FBXLoader().parse(nurbs));
  measure(`OBJ parse #${i + 1}`, () => new OBJLoader().parse(obj));
  measure(`MTL parse #${i + 1}`, () => new MTLLoader().parse(mtl));
}
