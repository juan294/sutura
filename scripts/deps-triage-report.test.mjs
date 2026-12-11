import assert from 'node:assert/strict';
import test from 'node:test';
import { renderRun } from './deps-triage-report.mjs';
test('report exposes every claimed outcome, gate, cost, recovery action and sensitive file', () => {
  const report = renderRun({runId:'demo',repository:'example/repo',state:'held(policy)',updates:[{key:'npm:lib@2'}],
    outsideManifests:[{path:'.github/workflows/test.yml',sensitive:true}],outcomes:[{key:'npm:lib@2',outcome:'applied-with-fix',reason:'compatibility'}],
    costUsd:0.21,gates:[{name:'unit',status:'passed',code:0,durationMs:3}],policy:[{check:'deleted-test',passed:false,evidence:'test removed'}]});
  for (const word of ['held(policy)','npm:lib@2','applied-with-fix','0.21','unit','passed','.github/workflows/test.yml','sensitive','deleted-test','test removed']) assert.ok(report.includes(word),word);
});

test('withheld changes point to the export, and retry guidance names the exact update and two reasons', () => {
  const sha='a'.repeat(40);
  const text=renderRun({runId:'fixture',repository:'example/repo',state:'failed(gates)',updates:[],baseSha:'b'.repeat(40),
    creation:{path:'/candidate'},branch:'deps/fixture',candidateSha:sha,withheldBundle:'candidate.bundle',needsOwner:['npm:lib@2'],
    attempts:{'npm:lib@2':{reasons:['first cause','second cause']}},gates:[{name:'unit',status:'failed',log:'/private/run/gates/unit.log'}]});
  for (const word of ['candidate.bundle','first cause','second cause','--repo example/repo','/private/run/gates/unit.log']) assert.ok(text.includes(word),word);
});
