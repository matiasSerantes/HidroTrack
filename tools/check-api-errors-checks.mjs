import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {unsafeApiErrors} from './check-api-errors.mjs';

test('detecta ambas formas de emitir errores reservados y conserva linea', () => {
  assert.deepEqual(unsafeApiErrors("-- errcode='40001'\nRAISE EXCEPTION 'conflicto' USING ERRCODE = '40001';\nraise sqlstate '40p01';"), [{code:'40001',line:2},{code:'40P01',line:3}]);
});
test('permite conflictos HTTP y permisos; ignora comentarios de documentacion', () => {
  assert.deepEqual(unsafeApiErrors("/* raise sqlstate '40001'; */ raise sqlstate 'PT409'; raise exception 'acceso' using errcode='42501';"), []);
});
test('el comando bloquea una migracion peligrosa con codigo de salida fallido', () => {
  const dir=mkdtempSync(join(tmpdir(),'api-errors-'));
  try {
    writeFileSync(join(dir,'bad.sql'), "raise exception 'conflicto' using errcode='40001';");
    const result=spawnSync(process.execPath,['tools/check-api-errors.mjs',dir],{encoding:'utf8'});
    assert.equal(result.status,1);assert.match(result.stderr,/PT409/);
    writeFileSync(join(dir,'bad.sql'), "raise sqlstate 'PT409';");
    assert.equal(spawnSync(process.execPath,['tools/check-api-errors.mjs',dir]).status,0);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
