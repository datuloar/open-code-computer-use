import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {buttonLabel} from '../src/macos.js';
const base={role:'AXButton',press:true,title:'',description:'Разделить'};
assert.equal(buttonLabel(base),'Разделить');
assert.equal(buttonLabel({...base,title:'  7  '}),'7');
for(const patch of [{press:false},{description:' '},{role:'AXWindow'},{description:'Копировать'},{title:'Paste'}]){
  assert.equal(buttonLabel({...base,...patch}),'');
}
console.log('PASS AX button titles, descriptions and refusals');

function swiftFunction(file, name) {
  const text = readFileSync(new URL('../backends/macos/' + file + '.swift', import.meta.url), 'utf8');
  const definition = text.match(new RegExp('^func ' + name + '\\([\\s\\S]*?^}', 'm'));
  assert(definition, file + '.swift must define ' + name + ' locally');
  return definition[0];
}
const labels = `import Foundation
${swiftFunction('confirm', 'pauseText')}
${swiftFunction('main', 'accessText')}
for (code, resume, stop, done, settings) in [
    ("en-US", "Continue", "Stop", "Done", "Open Settings"),
    ("ru-RU", "Продолжить", "Остановить", "Готово", "Открыть настройки"),
    ("pt-BR", "Continuar", "Parar", "Concluído", "Abrir Ajustes"),
    ("pt-PT", "Continue", "Stop", "Done", "Open Settings"),
    ("de-DE", "Continue", "Stop", "Done", "Open Settings")
] {
    let locale = Locale(identifier:code)
    let pause = pauseText(locale)
    let granted = accessText(locale,trusted:true)
    let missing = accessText(locale,trusted:false)
    precondition(pause.resume == resume && pause.stop == stop)
    precondition(pause.paused.count <= 12 && pause.question.hasSuffix("?"))
    precondition(granted.action == done && missing.action == settings)
    precondition(granted.title != missing.title && granted.detail != missing.detail)
    precondition(missing.detail.contains(missing.reveal) && !granted.detail.contains(missing.reveal))
}
`;
if (process.platform === 'darwin') {
  const run = spawnSync('swift', ['-'], { input: labels, encoding: 'utf8', timeout: 60000 });
  assert.equal(run.status, 0, run.stderr);
  console.log('PASS local pause and permission labels across locales and access states');
}
