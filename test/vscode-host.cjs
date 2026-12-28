// Run by VS Code's Extension Host against the extracted Windows package.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');

exports.run = async function () {
  const ext = vscode.extensions.getExtension('SemenTian.1c-mate');
  assert.equal(ext.packageJSON.displayName, 'Кент');
  await ext.activate();
  assert.equal(vscode.workspace.getConfiguration('mate1c').get('cfUnwrapperPath'), '');
  const commands = await vscode.commands.getCommands();
  for (const { command } of ext.packageJSON.contributes.commands) {
    assert.ok(commands.includes(command), command);
  }
  const bin = path.join(ext.extensionPath, 'dist/bin/win32-x64/cf-unwrapper.exe');
  const scratch = path.dirname(ext.extensionPath);
  assert.ok(path.basename(scratch).startsWith('kent-vsix-'), 'Use verify-vsix.ps1 with a temporary profile');
  assert.equal(
    path.relative(vscode.workspace.workspaceFolders[0].uri.fsPath, path.join(scratch, 'project')),
    '',
  );
  assert.equal(vscode.workspace.isTrusted, true, 'the synthetic workspace must be trusted');
  assert.ok(fs.existsSync(path.join(scratch, 'project/.kent/project.json')));
  assert.equal(ext.packageJSON.contributes.views.mate1c[1].id, 'mate1c.project');
  assert.equal(vscode.workspace.getConfiguration('mate1c').get('apiBaseUrl'), 'https://code.1c.ai');
  await vscode.commands.executeCommand('mate1c.openChat');
  await vscode.commands.executeCommand('mate1c.project.focus');
  let state;
  for (let tries = 0; tries < 8 && !state; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 180));
    state = await vscode.commands.executeCommand('mate1c.projectRefresh');
  }
  assert.equal(state?.phase, 'ready');
  assert.equal(state?.local?.root?.name, 'Configuration');
  assert.equal(state?.probe, undefined);
  const active = await vscode.workspace.openTextDocument(
    vscode.Uri.file(path.join(scratch, 'project/src/cf/Configuration.xml')),
  );
  const editor = await vscode.window.showTextDocument(active);
  await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), '<!-- test -->'));
  const unsaved = await vscode.commands.executeCommand('mate1c.projectRebuild');
  assert.deepEqual(unsaved.dirty, ['Configuration.xml']);
  assert.equal(unsaved.local.root.hash, state.local.root.hash);
  await active.save();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const saved = await vscode.commands.executeCommand('mate1c.projectRefresh');
  assert.equal(saved.dirty.length, 0);
  assert.notEqual(saved.local.root.hash, state.local.root.hash);

  // Verify the review action against a real VS Code diagnostic, without an API key.
  const moduleUri = vscode.Uri.file(path.join(scratch, 'project/Module.bsl'));
  fs.writeFileSync(moduleUri.fsPath, 'Процедура Тест()\nКонецПроцедуры\n');
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(moduleUri));
  const markers = vscode.languages.createDiagnosticCollection('kent-test');
  try {
    const range = new vscode.Range(0, 0, 0, 9);
    const marker = new vscode.Diagnostic(range, 'Проверка правила', vscode.DiagnosticSeverity.Warning);
    marker.source = 'Кент AI';
    markers.set(moduleUri, [marker]);
    const actions = await vscode.commands.executeCommand('vscode.executeCodeActionProvider', moduleUri, range);
    assert.ok(actions.some(action => action.command?.command === 'mate1c.configureBackgroundAnalysis'),
      'Review rule editor should be offered on an AI diagnostic');
  } finally {
    markers.dispose();
  }

  const file = path.join(scratch, 'Проверка Кента.epf');
  execFileSync(bin, ['new-epf', 'ПроверкаКента', file], { windowsHide: true });
  for (const [name, match] of [
    ['cfInfo', 'внешняя обработка: ПроверкаКента'],
    ['cfTree', 'ПроверкаКента'],
    ['cfVerify', 'совпало записей'],
  ]) {
    await vscode.commands.executeCommand('mate1c.' + name, vscode.Uri.file(file));
    const doc = vscode.window.activeTextEditor?.document;
    assert.equal(doc?.uri.scheme, 'kent-cf', name);
    if (name === 'cfTree') assert.equal(doc.getText(), match);
    else assert.ok(doc.getText().includes(match), name);
  }
  fs.writeFileSync(path.join(scratch, 'passed.txt'), 'VS Code ' + vscode.version + ' — ' + ext.id);
};
