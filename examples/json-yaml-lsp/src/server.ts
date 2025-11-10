import type {
  CodeAction,
  CodeActionParams,
  CompletionList,
  DefinitionLink,
  Diagnostic,
  Hover,
  InitializeParams,
  InitializeResult,
  WorkspaceDocumentDiagnosticReport,
} from 'vscode-languageserver/node';
import { CodeActionKind, DocumentDiagnosticReportKind } from 'vscode-languageserver/node';
import { createConnection, createServer } from '@volar/language-server/node';
import { createSimpleProject } from '@volar/language-server/lib/project/simpleProject';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import { URI, Utils } from 'vscode-uri';
import { createJsonYamlServices, type JsonYamlConfiguration } from './jsonYaml.js';

const connection = createConnection();
const server = createServer(connection);
const project = createSimpleProject([]);
const languageServicePlugins: [] = [];

const structuredServices = createJsonYamlServices({
  resolveWorkspaceUri: (relativePath) => {
    const [root] = server.workspaceFolders.all;
    if (!root) {
      return undefined;
    }
    return Utils.joinPath(root, relativePath).toString();
  },
});
const pendingValidation = new Map<string, ReturnType<typeof setTimeout>>();
const VALIDATION_DELAY = 200;

server.onInitialize((capabilities) => {
  capabilities.completionProvider = {
    triggerCharacters: ['.', '"', '/', '<', ':'],
  };
  capabilities.hoverProvider = true;
  capabilities.definitionProvider = true;
  capabilities.codeActionProvider = {
    codeActionKinds: [CodeActionKind.QuickFix],
  };
});

connection.onInitialize((params: InitializeParams): InitializeResult => {
  return server.initialize(params, project, languageServicePlugins);
});

connection.onInitialized(async () => {
  server.initialized();
  await applyConfiguration();
  server.configurations.onDidChange(applyConfiguration);
  server.documents.all().forEach((document) => queueValidation(document.uri));
});

connection.onShutdown(() => {
  server.shutdown();
});

server.documents.onDidOpen(({ document }) => {
  queueValidation(document.uri);
});

server.documents.onDidChangeContent(({ document }) => {
  queueValidation(document.uri);
});

server.documents.onDidClose(({ document }) => {
  cancelQueuedValidation(document.uri);
  connection.sendDiagnostics({ uri: document.uri, diagnostics: [] });
});

connection.onCompletion(async (params, token): Promise<CompletionList | null> => {
  if (token.isCancellationRequested) {
    return null;
  }

  const document = getDocument(params.textDocument.uri);
  if (!document) {
    return null;
  }

  const backend = pickBackend(document);
  if (backend === 'json') {
    const result = await structuredServices.completeJson(document, params.position);
    return token.isCancellationRequested ? null : result;
  }
  if (backend === 'yaml') {
    const result = await structuredServices.completeYaml(document, params.position);
    return token.isCancellationRequested ? null : result;
  }

  return null;
});

connection.onHover(async (params, token): Promise<Hover | null> => {
  if (token.isCancellationRequested) {
    return null;
  }

  const document = getDocument(params.textDocument.uri);
  if (!document) {
    return null;
  }

  const backend = pickBackend(document);
  if (backend === 'json') {
    const result = await structuredServices.hoverJson(document, params.position);
    return token.isCancellationRequested ? null : result;
  }
  if (backend === 'yaml') {
    const result = await structuredServices.hoverYaml(document, params.position);
    return token.isCancellationRequested ? null : result;
  }

  return null;
});

connection.onDefinition(async (params, token): Promise<DefinitionLink[] | null> => {
  if (token.isCancellationRequested) {
    return null;
  }
  const document = getDocument(params.textDocument.uri);
  if (!document) {
    return null;
  }
  const backend = pickBackend(document);
  if (backend === 'json') {
    const result = await structuredServices.definitionJson(document, params.position);
    return token.isCancellationRequested ? null : result;
  }
  if (backend === 'yaml') {
    const result = await structuredServices.definitionYaml(document, params.position);
    return token.isCancellationRequested ? null : result ?? null;
  }
  return null;
});

connection.onCodeAction(async (params, token): Promise<CodeAction[] | null> => {
  if (token.isCancellationRequested) {
    return null;
  }
  const document = getDocument(params.textDocument.uri);
  if (!document) {
    return null;
  }
  const backend = pickBackend(document);
  if (backend === 'json') {
    const result = await structuredServices.codeActionsJson(document, params);
    return token.isCancellationRequested ? null : result;
  }
  if (backend === 'yaml') {
    const result = await structuredServices.codeActionsYaml(document, params);
    return token.isCancellationRequested ? null : result ?? null;
  }
  return null;
});

connection.languages.diagnostics.onWorkspace(async (_params, token) => {
  const items: WorkspaceDocumentDiagnosticReport[] = [];
  for (const doc of server.documents.all()) {
    if (token.isCancellationRequested) {
      break;
    }
    items.push({
      uri: doc.uri,
      kind: DocumentDiagnosticReportKind.Full,
      version: doc.version ?? null,
      items: await collectDiagnostics(doc),
    });
  }
  return { items };
});

async function validateDocument(document: TextDocument) {
  const diagnostics = await collectDiagnostics(document);

  const latest = getDocument(document.uri);
  if (!latest || latest.version !== document.version) {
    return;
  }

  connection.sendDiagnostics({
    uri: document.uri,
    diagnostics,
  });
}

function queueValidation(uri: string) {
  cancelQueuedValidation(uri);
  const timer = setTimeout(() => {
    pendingValidation.delete(uri);
    const document = getDocument(uri);
    if (document) {
      validateDocument(document);
    }
  }, VALIDATION_DELAY);
  pendingValidation.set(uri, timer);
}

function cancelQueuedValidation(uri: string) {
  const handle = pendingValidation.get(uri);
  if (handle) {
    clearTimeout(handle);
    pendingValidation.delete(uri);
  }
}

async function collectDiagnostics(document: TextDocument) {
  const backend = pickBackend(document);
  if (backend === 'json') {
    return structuredServices.validateJson(document);
  }
  if (backend === 'yaml') {
    return structuredServices.validateYaml(document);
  }
  return [];
}

async function applyConfiguration() {
  const config =
    (await server.configurations.get<JsonYamlConfiguration>('volarJsonYaml', undefined)) ?? {};
  structuredServices.configure(config);
  await server.languageFeatures.requestRefresh(false);
  server.documents.all().forEach((document) => queueValidation(document.uri));
}

type Backend = 'json' | 'yaml' | 'other';

function pickBackend(document: TextDocument): Backend {
  if (document.languageId === 'json' || document.uri.endsWith('.json')) {
    return 'json';
  }
  if (
    document.languageId === 'yaml' ||
    document.uri.endsWith('.yaml') ||
    document.uri.endsWith('.yml')
  ) {
    return 'yaml';
  }
  return 'other';
}

function getDocument(uri: string): TextDocument | undefined {
  return server.documents.get(URI.parse(uri)) as TextDocument | undefined;
}

connection.listen();
