import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { EXTENSION_ID, ensureActive, fixtureUri, openFixture, waitFor } from './helpers';

interface ContributedLanguage {
	id: string;
	icon?: { light: string; dark: string };
}

// VS Code shows a language's icon on every file of that language, so a file's icon is the one its language carries.
function iconFiles(document: vscode.TextDocument): string[] {
	const extension = vscode.extensions.getExtension(EXTENSION_ID)!;
	const languages = (extension.packageJSON as { contributes: { languages: ContributedLanguage[] } }).contributes.languages;
	const icon = languages.find(language => language.id === document.languageId)?.icon;
	return icon ? [icon.light, icon.dark].map(file => path.join(extension.extensionPath, file)) : [];
}

function lineageGraphIsOpen(): boolean {
	return vscode.window.tabGroups.all.some(group => group.tabs.some(tab => tab.label === 'Terragrunt Lineage Graph'));
}

suite('File icon', () => {
	suiteSetup(ensureActive);

	for (const name of ['app/terragrunt.hcl', 'shared-root/root.hcl', 'stack/terragrunt.stack.hcl', 'stack/terragrunt.values.hcl', 'stack/terragrunt.autoinclude.hcl']) {
		test(`${path.basename(name)} carries the Terragrunt file icon, in light and dark themes`, async () => {
			const document = await vscode.workspace.openTextDocument(fixtureUri(name));
			assert.strictEqual(document.languageId, 'terragrunt-config');
			const files = iconFiles(document);
			assert.strictEqual(files.length, 2);
			for (const file of files) assert.match(fs.readFileSync(file, 'utf8'), /^<svg /);
		});
	}

	test('another .hcl file keeps the theme\'s icon, and is served as Terragrunt', async () => {
		const document = await openFixture('shared/common.hcl');
		assert.strictEqual(document.languageId, 'terragrunt');
		assert.deepStrictEqual(iconFiles(document), []);
		const hovers = await waitFor(
			() => vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', document.uri, new vscode.Position(0, 1)),
			answer => answer.length > 0
		);
		assert.ok(hovers.length > 0);
	});

	test('both languages format with the extension by default', () => {
		for (const languageId of ['terragrunt', 'terragrunt-config']) {
			assert.strictEqual(vscode.workspace.getConfiguration('editor', { languageId }).get('defaultFormatter'), EXTENSION_ID);
		}
	});

	test('the lineage graph opens for a file that carries the icon', async () => {
		await openFixture('app/terragrunt.hcl');
		await vscode.commands.executeCommand('terragrunt.dependencyTree');
		assert.ok(await waitFor(async () => lineageGraphIsOpen(), open => open));
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});
});
