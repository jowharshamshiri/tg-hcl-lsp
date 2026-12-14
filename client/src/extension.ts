import * as path from 'path';
import {
	workspace as Workspace, window as Window, commands as Commands, languages as Languages, ExtensionContext, TextDocument,
	OutputChannel, WorkspaceFolder, Uri, FileSystemWatcher, RelativePattern
} from 'vscode';

import {
	CancellationToken, ExecuteCommandRequest, LanguageClient, LanguageClientOptions, MessageSignature, TransportKind
} from 'vscode-languageclient/node';
import { DependencyTreeViewProvider } from './dependencyTreeHandler';
import type { DependencyGraphNode } from './dependencyTreeHandler';
import { EvaluatedValueUnderlines } from './evaluatedValues';
import type { WireRange } from './evaluatedValues';
import { HostApprovals, RegistryTokens } from './remoteModules';

// Terragrunt's own file names (terragrunt.hcl, root.hcl and the rest) are a language of their own, which carries
// the extension's file icon; every other .hcl file is `terragrunt`. The server serves both alike.
const TERRAGRUNT_LANGUAGES = ['terragrunt', 'terragrunt-config'];

function isTerragrunt(document: TextDocument): boolean {
	return TERRAGRUNT_LANGUAGES.includes(document.languageId);
}

let defaultClient: LanguageClient | undefined;
const clients = new Map<string, LanguageClient>();
let underlines: EvaluatedValueUnderlines;
let approvals: HostApprovals;
let tokens: RegistryTokens;

function runningClients(): LanguageClient[] {
	return [defaultClient, ...clients.values()].filter((client): client is LanguageClient => client?.isRunning() === true);
}

let _sortedWorkspaceFolders: string[] | undefined;
function sortedWorkspaceFolders(): string[] {
	if (_sortedWorkspaceFolders === void 0) {
		_sortedWorkspaceFolders = Workspace.workspaceFolders ? Workspace.workspaceFolders.map(folder => {
			let result = folder.uri.toString();
			if (result.charAt(result.length - 1) !== '/') {
				result = result + '/';
			}
			return result;
		}).sort(
			(a, b) => {
				return a.length - b.length;
			}
		) : [];
	}
	return _sortedWorkspaceFolders;
}

function getOuterMostWorkspaceFolder(folder: WorkspaceFolder): WorkspaceFolder {
	const sorted = sortedWorkspaceFolders();
	for (const element of sorted) {
		let uri = folder.uri.toString();
		if (uri.charAt(uri.length - 1) !== '/') {
			uri = uri + '/';
		}
		if (uri.startsWith(element)) {
			return Workspace.getWorkspaceFolder(Uri.parse(element))!;
		}
	}
	return folder;
}

// The client serving a document: its outermost workspace folder's, or the rootless one for anything outside them.
function clientFor(document: TextDocument): LanguageClient | undefined {
	const folder = Workspace.getWorkspaceFolder(document.uri);
	return folder ? clients.get(getOuterMostWorkspaceFolder(folder).uri.toString()) : defaultClient;
}

// Whether a message is about a document inside a workspace folder: one whose parameters name such a document.
function insideWorkspaceFolder(params: unknown): boolean {
	const uri = (params as { textDocument?: { uri?: unknown } } | undefined)?.textDocument?.uri;
	return typeof uri === 'string' && Workspace.getWorkspaceFolder(Uri.parse(uri)) !== undefined;
}

function createClientOptions(context: ExtensionContext, outputChannel: OutputChannel, folder?: WorkspaceFolder): LanguageClientOptions {
	// The server clears the problems of a configuration deleted from disk, which VS Code leaves open in its editor.
	// Deleting a folder is reported for the folder alone, not for the files in it, so deletions of anything are
	// watched and the server works out which open configurations went with it.
	// The client stops listening when it stops; the watcher itself lives until the extension is deactivated.
	let fileEvents: FileSystemWatcher | undefined;
	if (folder) {
		fileEvents = Workspace.createFileSystemWatcher(new RelativePattern(folder, '**'), true, true, false);
		context.subscriptions.push(fileEvents);
	}
	return {
		initializationOptions: { isWorkspaceTrusted: Workspace.isTrusted },
		synchronize: { fileEvents },
		// A document selector can say which files a client takes but not which it leaves, so the rootless client's
		// also matches every file inside a workspace folder, which that folder's own client serves. Left alone, both
		// servers answer for such a file and each of its problems is reported twice. What the rootless client would
		// send about a document inside a folder is stopped here instead.
		middleware: folder ? undefined : {
			sendNotification: (type, next, params) => insideWorkspaceFolder(params) ? Promise.resolve() : next(type, params),
			sendRequest: <P, R>(type: string | MessageSignature, param: P | undefined, token: CancellationToken | undefined, next: (type: string | MessageSignature, param?: P, token?: CancellationToken) => Promise<R>) =>
				insideWorkspaceFolder(param) ? Promise.resolve(null as R) : next(type, param, token)
		},
		documentSelector: TERRAGRUNT_LANGUAGES.flatMap(language => folder
			? [{ scheme: 'file', language, pattern: `${folder.uri.fsPath}/**/*.hcl` }]
			: [
				{ scheme: 'file', language, pattern: '**/*.hcl' },
				{ scheme: 'untitled', language }
			]),
		diagnosticCollectionName: 'tg-hcl-lsp',
		workspaceFolder: folder,
		outputChannel: outputChannel
	};
}

export function activate(context: ExtensionContext) {
	const module = context.asAbsolutePath(path.join('dist', 'server', 'server.js'));
	const outputChannel: OutputChannel = Window.createOutputChannel('tg-hcl-lsp');
	context.subscriptions.push(outputChannel);
	underlines = new EvaluatedValueUnderlines(context);
	approvals = new HostApprovals(context);
	tokens = new RegistryTokens(context);

	function didOpenTextDocument(document: TextDocument): void {
		// We are only interested in terragrunt/HCL files
		if (!isTerragrunt(document) || (document.uri.scheme !== 'file' && document.uri.scheme !== 'untitled')) {
			return;
		}

		const uri = document.uri;
		let folder = Workspace.getWorkspaceFolder(uri);
		// Untitled and standalone files use a rootless client so language features
		// do not depend on first adding the document's directory as a workspace.
		if (!folder && !defaultClient) {
			const serverOptions = {
				run: { module, transport: TransportKind.ipc },
				debug: { module, transport: TransportKind.ipc }
			};
			defaultClient = new LanguageClient(
				'tg-hcl-lsp',
				'Terragrunt HCL Language Server',
				serverOptions,
				createClientOptions(context, outputChannel)
			);
			const client = defaultClient;
			void startClient(client, context, outputChannel, () => {
				if (defaultClient === client) defaultClient = undefined;
			});
		}

		if (!folder) {
			return;
		}

		folder = getOuterMostWorkspaceFolder(folder);

		if (!clients.has(folder.uri.toString())) {
			const serverOptions = {
				run: { module, transport: TransportKind.ipc },
				debug: { module, transport: TransportKind.ipc }
			};
			const client = new LanguageClient(
				'tg-hcl-lsp',
				'Terragrunt HCL Language Server',
				serverOptions,
				createClientOptions(context, outputChannel, folder)
			);
			clients.set(folder.uri.toString(), client);
			const folderUri = folder.uri.toString();
			void startClient(client, context, outputChannel, () => {
				if (clients.get(folderUri) === client) clients.delete(folderUri);
			});
		}
	}

	// The graph comes from the server for the configuration in the active editor.
	context.subscriptions.push(Commands.registerCommand('terragrunt.dependencyTree', async () => {
		const document = Window.activeTextEditor?.document;
		const client = document && isTerragrunt(document) ? clientFor(document) : undefined;
		if (!client) {
			void Window.showInformationMessage('Open a Terragrunt configuration to show its lineage graph.');
			return;
		}
		try {
			await client.sendRequest(ExecuteCommandRequest.type, { command: 'terragrunt.dependencyTree', arguments: [] });
		} catch (error) {
			void Window.showErrorMessage(`The lineage graph could not be built: ${formatError(error)}`);
		}
	}));

	// Every server clears the one cache they share. One at a time, each waiting for its own modules to be fetched
	// again, so no server deletes files another is still writing.
	context.subscriptions.push(Commands.registerCommand('terragrunt.clearRemoteModuleCache', async () => {
		try {
			let root: string | undefined;
			for (const client of runningClients()) {
				root = await client.sendRequest<string>('terragrunt/clearRemoteModuleCache');
			}
			void Window.showInformationMessage(root ? `The remote module cache at ${root} is cleared.` : 'No Terragrunt language server is running.');
		} catch (error) {
			void Window.showErrorMessage(`The remote module cache could not be cleared: ${formatError(error)}`);
		}
	}));
	// A quick fix passes the host the registry refused; from the Command Palette the host is asked for.
	context.subscriptions.push(Commands.registerCommand('terragrunt.setRegistryToken', (host?: unknown) =>
		tokens.set(typeof host === 'string' ? host : undefined)));
	context.subscriptions.push(Commands.registerCommand('terragrunt.removeRegistryToken', () => tokens.remove()));

	// A changed token may change what a host answers, so hosts denied this session are asked about again. Retrying
	// does the same on request: the servers forget their refused hosts and failed fetches, and fetch again.
	const remoteModulesChanged = () => {
		approvals.forgetSession();
		for (const client of runningClients()) {
			void client.sendNotification('terragrunt/remoteModulesChanged');
		}
	};
	context.subscriptions.push(tokens.onDidChange(remoteModulesChanged));
	context.subscriptions.push(Commands.registerCommand('terragrunt.retryRemoteModules', remoteModulesChanged));
	// A quick fix on a denied host passes the host; from the Command Palette a host with a remembered answer is picked.
	context.subscriptions.push(Commands.registerCommand('terragrunt.forgetModuleHost', async (host?: unknown) => {
		if (await approvals.forget(typeof host === 'string' ? host : undefined)) remoteModulesChanged();
	}));

	context.subscriptions.push(Workspace.onDidOpenTextDocument(didOpenTextDocument));
	context.subscriptions.push(Workspace.onDidGrantWorkspaceTrust(() => {
		for (const client of [defaultClient, ...clients.values()]) {
			client?.sendNotification('terragrunt/workspaceTrustChanged', { isTrusted: true });
		}
	}));
	context.subscriptions.push(Workspace.onDidChangeWorkspaceFolders(() => {
		_sortedWorkspaceFolders = undefined;
	}));
	Workspace.textDocuments.forEach(didOpenTextDocument);
	context.subscriptions.push(Workspace.onDidChangeWorkspaceFolders((event) => {
		for (const folder of event.removed) {
			const client = clients.get(folder.uri.toString());
			if (client) {
				clients.delete(folder.uri.toString());
				void client.stop().catch(error => {
					outputChannel.appendLine(`Failed to stop language client: ${formatError(error)}`);
				});
			}
		}
	}));
}

export function deactivate(): Thenable<void> {
	const promises: Thenable<void>[] = [];
	if (defaultClient) {
		promises.push(defaultClient.stop());
	}
	for (const client of clients.values()) {
		promises.push(client.stop());
	}
	return Promise.all(promises).then(() => undefined);
}

async function startClient(
	client: LanguageClient,
	context: ExtensionContext,
	outputChannel: OutputChannel,
	onFailure: () => void
): Promise<void> {
	// A server asks about hosts and tokens as soon as it opens a unit with a remote source, so these are answered from
	// the start; a request nothing answers would refuse the host.
	context.subscriptions.push(
		client.onRequest('terragrunt/approveHost', (params: { host: string; kind: 'git' | 'registry' }) =>
			approvals.approve(params.host, params.kind)),
		client.onRequest('terragrunt/registryToken', async (params: { host: string }) => await tokens.tokenFor(params.host) ?? null)
	);
	try {
		await client.start();
		setupClientHandlers(client, context);
	} catch (error) {
		onFailure();
		const message = `Terragrunt language server failed to start: ${formatError(error)}`;
		outputChannel.appendLine(message);
		void Window.showErrorMessage(message);
		await client.dispose().catch(disposeError => {
			outputChannel.appendLine(`Failed to dispose language client: ${formatError(disposeError)}`);
		});
	}
}

function setupClientHandlers(client: LanguageClient, context: ExtensionContext): void {
	context.subscriptions.push(
		client.onNotification('terragrunt/evaluatableRanges', (params: { uri: string; version: number; ranges: WireRange[] }) => {
			underlines.publish(params.uri, params.version, params.ranges);
		}),
		// The editor asks for a document's links when it opens or changes, and cannot be told they changed otherwise. A
		// link provider registered and dropped again makes it ask once more, for every open editor.
		client.onNotification('terragrunt/linksChanged', () => {
			Languages.registerDocumentLinkProvider(TERRAGRUNT_LANGUAGES.map(language => ({ language })), { provideDocumentLinks: () => [] }).dispose();
		}),
		client.onNotification('terragrunt/dependencyTreeStatus', () => {
			DependencyTreeViewProvider.createOrShow(context.extensionUri);
		}),

		client.onNotification('terragrunt/dependencyTreeResult', (params: { rootNode?: DependencyGraphNode, result?: string }) => {
			DependencyTreeViewProvider.createOrShow(context.extensionUri);

			// Update the webview with the tree data
			if (DependencyTreeViewProvider.currentPanel) {
				if (params.result) DependencyTreeViewProvider.currentPanel.showError(params.result);
				else DependencyTreeViewProvider.currentPanel.updateTreeData(params.rootNode);
			}
		})
	);
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
