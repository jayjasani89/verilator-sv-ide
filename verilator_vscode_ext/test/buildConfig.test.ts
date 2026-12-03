import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseBuild, tokenize, loadBuildConfig } from '../src/server/build/buildConfig';
import { FIXTURE } from './helpers';

describe('build configuration', () => {
  it('tokenizes comments and quotes', () => {
    assert.deepEqual(tokenize('# c\n-f a.f // tail\n/* x\ny */ "+define+A=1 2" b.sv'), ['-f', 'a.f', '+define+A=1 2', 'b.sv']);
  });

  it('expands nested -f/-F, incdirs, defines and env vars', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svb-'));
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'inner.f'), '+incdir+inc\nrel.sv\n');
    fs.writeFileSync(path.join(dir, 'top.f'), 'top.sv\n');
    fs.writeFileSync(path.join(dir, 'default.build'), [
      '+incdir+${MY_UVM}/src+other',
      '+define+UVM_NO_DPI+W=8',
      '-F sub/inner.f',
      '-f top.f',
      '--top-module tb_top',
      '+UVM_TESTNAME=my_test',
      '--cc --exe -o sim main.cpp',
      '-Wno-DECLFILENAME',
    ].join('\n'));
    const cfg = parseBuild(path.join(dir, 'default.build'), dir, { MY_UVM: '/opt/uvm' });
    assert.deepEqual(cfg.incdirs, ['/opt/uvm/src', path.join(dir, 'other'), path.join(dir, 'sub', 'inc')]);
    assert.deepEqual(cfg.files, [path.join(dir, 'sub', 'rel.sv'), path.join(dir, 'top.sv')]);
    assert.deepEqual(cfg.defines, { UVM_NO_DPI: '', W: '8' });
    assert.equal(cfg.top, 'tb_top');
    assert.equal(cfg.testName, 'my_test');
    assert.ok(cfg.args.includes('-Wno-DECLFILENAME'));
    for (const dropped of ['--cc', '--exe', '-o', 'sim', 'main.cpp', '+UVM_TESTNAME=my_test']) assert.ok(!cfg.args.includes(dropped), dropped);
    assert.equal(cfg.readFiles.length, 3);
  });

  it('loads the fixture build file', () => {
    const cfg = loadBuildConfig(FIXTURE, '.vlint/default.build', '')!;
    assert.equal(cfg.files.length, 4);
    assert.equal(cfg.top, 'tb_top');
    assert.deepEqual(cfg.incdirs.map((d) => path.basename(d)), ['uvm_stub', 'tb']);
  });
});
