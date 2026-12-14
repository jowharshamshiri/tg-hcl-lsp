import * as assert from 'assert';
import * as vscode from 'vscode';
import { ensureActive, openFixture, waitFor } from './helpers';

function render(hovers: vscode.Hover[]): string {
	return hovers.flatMap(hover => hover.contents.map(content => typeof content === 'string' ? content : content.value)).join('\n');
}

async function hoverAt(document: vscode.TextDocument, word: string): Promise<string> {
	const offset = document.getText().indexOf(word);
	assert.ok(offset >= 0, `fixture is missing ${word}`);
	const position = document.positionAt(offset + 1);
	const hovers = await waitFor(
		() => vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', document.uri, position),
		answer => answer.length > 0
	);
	return render(hovers);
}

suite('Hover', () => {
	suiteSetup(ensureActive);

	test('a block shows its documentation', async () => {
		const document = await openFixture('app/terragrunt.hcl');
		assert.match(await hoverAt(document, 'dependency'), /## dependency Block/);
	});

	test('an attribute shows its documentation', async () => {
		const document = await openFixture('app/terragrunt.hcl');
		assert.match(await hoverAt(document, 'config_path'), /## config_path Attribute/);
	});

	// The value comes once the server has evaluated the unit, so the hover is asked again until it shows one.
	for (const [name, text] of [['fraction', '0.1'], ['large', '12345678901234567890']]) {
		test(`a number such as ${text} shows inline as its exact decimal text`, async () => {
			const document = await openFixture('numbers/terragrunt.hcl');
			const position = document.positionAt(document.getText().indexOf(`local.${name}`) + 'local.'.length);
			const hovers = await waitFor(
				() => vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', document.uri, position),
				answer => render(answer).includes('⚡')
			);
			assert.strictEqual(render(hovers).split('\n')[0], `⚡ \`${text}\``);
		});
	}
});
