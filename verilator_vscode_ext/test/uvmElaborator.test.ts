import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadFixture } from './helpers';
import { UvmElaborator } from '../src/server/index/uvmElaborator';
import type { Resolver } from '../src/server/index/resolver';
import type { UvmNode } from '../src/shared/protocol';

let r: Resolver;
let el: UvmElaborator;

function render(n: UvmNode, d = 0): string[] {
  const tags = [n.overriddenFrom && `override:${n.overriddenFrom}`, n.conditional && 'cond', n.namePattern && `"${n.namePattern}"`, n.notCreated && 'not-created']
    .filter(Boolean).join(',');
  return [`${'  '.repeat(d)}${n.inst} : ${n.typeName} (${n.kind})${tags ? ` [${tags}]` : ''}`, ...n.children.flatMap((c) => render(c, d + 1))];
}

describe('UVM environment hierarchy', () => {
  before(async () => {
    ({ resolver: r } = await loadFixture());
    el = new UvmElaborator(r);
  });

  it('elaborates my_test with overrides, loops, conditionals and inherited members', () => {
    const tree = render(el.elaborate(r.findClass('my_test')!));
    assert.deepEqual(tree, [
      'uvm_test_top : my_test (test)',
      '  env : my_env (env)',
      '    sb : my_scoreboard (scoreboard) [cond]',
      '    agents[*] : my_agent (agent) ["agt_%0d"]',
      '      drv : my_err_driver (driver) [override:my_driver]',
      '      mon : my_monitor (monitor)',
      '      sqr : my_sequencer (sequencer)',
    ]);
  });

  it('elaborates from an inner component (no override above it)', () => {
    const tree = render(el.elaborate(r.findClass('my_agent')!));
    assert.deepEqual(tree, [
      'my_agent : my_agent (agent)',
      '  drv : my_driver (driver)',
      '  mon : my_monitor (monitor)',
      '  sqr : my_sequencer (sequencer)',
    ]);
  });

  it('creation locations point at the create() call', () => {
    const root = el.elaborate(r.findClass('my_agent')!);
    const drv = root.children.find((c) => c.inst === 'drv')!;
    assert.match(drv.creationLoc!.uri, /my_agent\.svh$/);
    assert.equal(drv.creationLoc!.range.start.line, 15);
    assert.match(drv.classLoc!.uri, /my_driver\.svh$/);
  });

  it('objects are not components', () => {
    assert.equal(el.kindOf(r.findClass('my_cfg')!), undefined);
    assert.equal(el.kindOf(r.findClass('my_env')!), 'env');
  });

  it('finds the top test from run_test()', () => {
    const top = el.findTop();
    assert.equal(top.preferred, 'my_test');
    assert.deepEqual(top.candidates.map((c) => c.name), ['my_test']);
  });
});
