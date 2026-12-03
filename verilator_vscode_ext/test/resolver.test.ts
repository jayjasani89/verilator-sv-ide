import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { URI } from 'vscode-uri';
import { find, loadFixture, uriOf } from './helpers';
import type { Resolver } from '../src/server/index/resolver';
import { includeDefinition } from '../src/server/features/features';

let r: Resolver;

/** Resolve the definition at the `nth` occurrence of `needle` (after `after`) in `file`. */
function defAt(file: string, needle: string, opts: { nth?: number; delta?: number; after?: string } = {}) {
  const fi = r.idx.getFile(uriOf(file))!;
  assert.ok(fi, `file not indexed: ${file}`);
  const pos = find(fi.text, needle, opts);
  return r.definition(fi, pos).map((s) => ({
    file: path.basename(URI.parse(s.uri).fsPath), line: s.sel.start.line + 1, kind: s.kind, name: s.name,
    owner: s.parent?.name, classScope: s.classScope,
  }));
}

describe('go to definition', () => {
  before(async () => { ({ resolver: r } = await loadFixture()); });

  const cases: [string, string, string, { nth?: number; after?: string; delta?: number }, (d: ReturnType<typeof defAt>) => void][] = [
    ['handle member chain: cfg', 'tb/my_driver.svh', 'cfg.vif.clk', {}, (d) => assert.deepEqual(d[0], { file: 'my_driver.svh', line: 5, kind: 'variable', name: 'cfg', owner: 'my_driver', classScope: undefined })],
    ['handle member chain: vif', 'tb/my_driver.svh', 'vif.clk', {}, (d) => assert.equal(`${d[0].file}:${d[0].name}:${d[0].owner}`, 'my_cfg.svh:vif:my_cfg')],
    ['virtual interface signal', 'tb/my_driver.svh', 'clk);', {}, (d) => assert.equal(`${d[0].file}:${d[0].name}:${d[0].kind}`, 'my_if.sv:clk:port')],
    ['interface signal via handle', 'tb/my_driver.svh', 'data <= item', {}, (d) => assert.equal(`${d[0].file}:${d[0].name}:${d[0].owner}`, 'my_if.sv:data:my_if')],
    ['inherited member from parameterised base', 'tb/my_driver.svh', 'seq_item_port.get_next_item', {}, (d) => assert.equal(`${d[0].name}:${d[0].owner}`, 'seq_item_port:uvm_driver')],
    ['method of parameterised port', 'tb/my_driver.svh', 'get_next_item', {}, (d) => assert.equal(`${d[0].name}:${d[0].owner}`, 'get_next_item:uvm_seq_item_pull_port')],
    ['REQ type parameter is substituted (req.convert2string)', 'tb/my_driver.svh', 'convert2string', {}, (d) => assert.equal(`${d[0].file}:${d[0].name}`, 'my_item.svh:convert2string')],
    ['extern task call goes to the body first', 'tb/my_driver.svh', 'drive_item(req)', {}, (d) => {
      assert.equal(d.length, 2);
      assert.equal(d[0].classScope, 'my_driver');
      assert.equal(d[1].owner, 'my_driver');
    }],
    ['out-of-class body name goes to the prototype', 'tb/my_driver.svh', 'run_phase(uvm_phase phase);\n  forever', { delta: 1 }, (d) => assert.equal(`${d[0].name}:${d[0].owner}:${d[0].line}`, 'run_phase:my_driver:12')],
    ['class type in a declaration skips the forward typedef', 'tb/my_driver.svh', 'my_cfg cfg', {}, (d) => assert.equal(`${d[0].file}:${d[0].kind}`, 'my_cfg.svh:class')],
    ['class type before ::type_id', 'tb/my_env.svh', 'my_agent::type_id', {}, (d) => assert.equal(`${d[0].file}:${d[0].kind}:${d[0].name}`, 'my_agent.svh:class:my_agent')],
    ['type_id::create goes to the registry', 'tb/my_env.svh', 'create(', {}, (d) => assert.equal(`${d[0].name}:${d[0].owner}`, 'create:uvm_component_registry')],
    ['member through an indexed array', 'tb/my_env.svh', 'cfg = cfg', {}, (d) => assert.equal(`${d[0].name}:${d[0].owner}`, 'cfg:my_agent')],
    ['inherited member from user base class', 'tb/my_env.svh', 'cfg;\n', { after: 'agents[i].cfg = ' }, (d) => assert.equal(`${d[0].name}:${d[0].owner}`, 'cfg:base_env')],
    ['member of a handle (cfg.num_agents)', 'tb/my_env.svh', 'num_agents]', {}, (d) => assert.equal(`${d[0].name}:${d[0].owner}`, 'num_agents:my_cfg')],
    ['super.method()', 'tb/my_env.svh', 'build_phase(phase);', { after: 'super.' }, (d) => assert.equal(`${d[0].name}:${d[0].owner}`, 'build_phase:base_env')],
    ['super.method() to an extern body', 'tb/my_driver2.svh', 'drive_item(item);', { after: 'super.' }, (d) => assert.equal(d[0].classScope, 'my_driver')],
    ['task argument', 'tb/my_driver2.svh', 'item.data;', {}, (d) => assert.equal(`${d[0].name}:${d[0].kind}`, 'item:argument')],
    ['argument member', 'tb/my_driver2.svh', 'data;', { after: 'item.data = ~item.' }, (d) => assert.equal(`${d[0].name}:${d[0].owner}`, 'data:my_item')],
    ['local variable', 'tb/my_monitor.svh', 'tr.data', {}, (d) => assert.equal(`${d[0].name}:${d[0].kind}:${d[0].owner}`, 'tr:variable:run_phase')],
    ['method of parameterised analysis port', 'tb/my_monitor.svh', 'write(tr)', {}, (d) => assert.equal(`${d[0].name}:${d[0].owner}`, 'write:uvm_analysis_port')],
    ['named port connection', 'tb/tb_top.sv', 'clk(clk)', {}, (d) => assert.equal(`${d[0].file}:${d[0].name}:${d[0].kind}`, 'my_if.sv:clk:port')],
    ['signal in port connection', 'tb/tb_top.sv', 'clk))', {}, (d) => assert.equal(`${d[0].file}:${d[0].name}:${d[0].kind}`, 'tb_top.sv:clk:variable')],
    ['function imported from a package', 'tb/tb_top.sv', 'run_test', {}, (d) => assert.equal(`${d[0].name}:${d[0].owner}`, 'run_test:uvm_pkg')],
    ['interface type of an instance', 'tb/tb_top.sv', 'my_if u_if', {}, (d) => assert.equal(`${d[0].file}:${d[0].kind}`, 'my_if.sv:interface')],
    ['macro', 'tb/my_driver.svh', 'uvm_info', {}, (d) => assert.equal(`${d[0].file}:${d[0].kind}`, 'uvm_macros.svh:macro')],
    ['enum literal from uvm_pkg', 'tb/my_driver.svh', 'UVM_LOW', {}, (d) => assert.equal(`${d[0].name}:${d[0].kind}`, 'UVM_LOW:enum_member')],
  ];

  for (const [name, file, needle, opts, check] of cases) {
    it(name, () => {
      const d = defAt(file, needle, opts);
      assert.ok(d.length > 0, `no definition for "${needle}" in ${file}`);
      check(d);
    });
  }

  it('base class in extends clause', () => {
    const d = defAt('tb/my_driver2.svh', 'my_driver;', { delta: 1 });
    assert.equal(`${d[0].file}:${d[0].kind}`, 'my_driver.svh:class');
  });

  it('`include path opens the file', () => {
    const fi = r.idx.getFile(uriOf('tb/my_pkg.sv'))!;
    const locs = includeDefinition(r, fi, find(fi.text, 'my_env.svh', { delta: 2 }))!;
    assert.equal(path.basename(URI.parse(locs[0].uri).fsPath), 'my_env.svh');
  });

  it('class chain resolves through parameterised UVM bases', () => {
    assert.deepEqual(r.chainNames(r.findClass('my_err_driver')!), ['my_err_driver', 'my_driver', 'uvm_driver', 'uvm_component', 'uvm_report_object', 'uvm_object', 'uvm_void']);
  });
});
