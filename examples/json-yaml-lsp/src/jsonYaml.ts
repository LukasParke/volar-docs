import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type {
  CodeAction,
  CodeActionParams,
  CompletionList,
  DefinitionLink,
  Diagnostic,
  Hover,
  Position,
} from 'vscode-languageserver';
import { CodeActionKind } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import {
  getLanguageService as createJsonLanguageService,
  type JSONDocument,
  type LanguageSettings as JsonLanguageSettings,
} from 'vscode-json-languageservice';
import {
  getLanguageService as createYamlLanguageService,
  type LanguageSettings as YamlLanguageSettings,
} from 'yaml-language-server/lib/esm/languageservice/yamlLanguageService.js';

type SchemaFetcher = (uri: string) => Promise<string>;

interface ExtendedJsonSettings extends JsonLanguageSettings {
  defaultSchemaUri?: string;
}

export interface JsonYamlConfiguration {
  json?: ExtendedJsonSettings;
  yaml?: YamlLanguageSettings;
}

export interface JsonYamlServices {
  validateJson(document: TextDocument): Promise<Diagnostic[]>;
  validateYaml(document: TextDocument): Promise<Diagnostic[]>;
  completeJson(document: TextDocument, position: Position): Promise<CompletionList | null>;
  completeYaml(document: TextDocument, position: Position): Promise<CompletionList | null>;
  hoverJson(document: TextDocument, position: Position): Promise<Hover | null>;
  hoverYaml(document: TextDocument, position: Position): Promise<Hover | null>;
  configure(settings: JsonYamlConfiguration): void;
  definitionJson(document: TextDocument, position: Position): Promise<DefinitionLink[]>;
  definitionYaml(document: TextDocument, position: Position): Promise<DefinitionLink[] | undefined>;
  codeActionsJson(document: TextDocument, params: CodeActionParams): Promise<CodeAction[]>;
  codeActionsYaml(document: TextDocument, params: CodeActionParams): Promise<CodeAction[] | undefined>;
}

export interface JsonYamlOptions {
  resolveWorkspaceUri?(relativePath: string): string | undefined;
}

export function createJsonYamlServices(options: JsonYamlOptions = {}): JsonYamlServices {
  const schemaFetcher: SchemaFetcher = cacheSchemas((uri) => fetchSchema(uri, options.resolveWorkspaceUri));

  const jsonService = createJsonLanguageService({
    schemaRequestService: schemaFetcher,
    workspaceContext: {
      resolveRelativePath(relativePath, resource) {
        return resolveRelative(relativePath, resource, options.resolveWorkspaceUri);
      },
    },
    contributions: [],
  });

  const yamlService = createYamlLanguageService({
    schemaRequestService: schemaFetcher,
    workspaceContext: {
      resolveRelativePath(relativePath, resource) {
        return resolveRelative(relativePath, resource, options.resolveWorkspaceUri);
      },
    },
    telemetry: { send: () => {}, sendError: () => {}, sendTrack: () => {} },
    clientCapabilities: {},
  });

  const baseYamlSettings: YamlLanguageSettings = {
    hover: true,
    completion: true,
    validate: true,
    format: true,
    schemas: [],
  };
  yamlService.configure(baseYamlSettings);
  let defaultSchemaUri = './schema.json';

  return {
    async validateJson(document) {
      const jsonDocument = getJsonDocument(jsonService, document);
      return jsonService.doValidation(document, jsonDocument);
    },
    async validateYaml(document) {
      return yamlService.doValidation(document, false);
    },
    async completeJson(document, position) {
      const jsonDocument = getJsonDocument(jsonService, document);
      return jsonService.doComplete(document, position, jsonDocument);
    },
    async completeYaml(document, position) {
      return yamlService.doComplete(document, position, false);
    },
    async hoverJson(document, position) {
      const jsonDocument = getJsonDocument(jsonService, document);
      return jsonService.doHover(document, position, jsonDocument);
    },
    async hoverYaml(document, position) {
      return yamlService.doHover(document, position);
    },
    configure(settings = {}) {
      if (settings.json) {
        const { defaultSchemaUri: schemaUri, ...jsonLanguageSettings } = settings.json;
        if (schemaUri) {
          defaultSchemaUri = schemaUri;
        }
        jsonService.configure(jsonLanguageSettings);
      }
      yamlService.configure({
        ...baseYamlSettings,
        ...settings.yaml,
      });
    },
    async definitionJson(document, position) {
      const jsonDocument = getJsonDocument(jsonService, document);
      return jsonService.findDefinition(document, position, jsonDocument);
    },
    async definitionYaml(document, position) {
      return yamlService.doDefinition(document, {
        textDocument: { uri: document.uri },
        position,
      });
    },
    async codeActionsJson(document, params) {
      if (params.context.only && !params.context.only.includes(CodeActionKind.QuickFix)) {
        return [];
      }
      return buildSchemaQuickFix(document, defaultSchemaUri);
    },
    async codeActionsYaml(document, params) {
      return yamlService.getCodeAction(document, params) ?? [];
    },
  };
}

function cacheSchemas(fetcher: SchemaFetcher): SchemaFetcher {
  const cache = new Map<string, string>();
  return async (uri: string) => {
    if (cache.has(uri)) return cache.get(uri)!;
    const result = await fetcher(uri);
    cache.set(uri, result);
    return result;
  };
}

async function fetchSchema(uri: string, resolveWorkspaceUri?: (relativePath: string) => string | undefined): Promise<string> {
  const normalized = normalizeUri(uri, resolveWorkspaceUri);
  if (normalized.startsWith('file://')) {
    const filePath = fileURLToPath(normalized);
    return readFile(filePath, 'utf8');
  }

  const response = await fetch(normalized);
  if (!response.ok) {
    throw new Error(`Failed to fetch schema ${normalized}: ${response.status} ${response.statusText}`);
  }
  return response.text();
}

function getJsonDocument(service: ReturnType<typeof createJsonLanguageService>, document: TextDocument): JSONDocument {
  return service.parseJSONDocument(document);
}

function buildSchemaQuickFix(document: TextDocument, schemaUri: string): CodeAction[] {
  const content = document.getText();
  const trimmed = content.trimStart();
  if (!trimmed.startsWith('{') || content.includes('"$schema"')) {
    return [];
  }
  const firstBrace = content.indexOf('{');
  if (firstBrace === -1) {
    return [];
  }
  const insertOffset = firstBrace + 1;
  const postText = content.slice(insertOffset);
  const nextToken = postText.match(/[^\s]/)?.[0] ?? '}';
  const needsComma = nextToken !== '}';
  const insertText = `\n  "$schema": "${schemaUri}"${needsComma ? ',' : ''}`;
  const position = document.positionAt(insertOffset);
  const range = { start: position, end: position };
  return [
    {
      title: 'Add $schema reference',
      kind: CodeActionKind.QuickFix,
      edit: {
        changes: {
          [document.uri]: [{ range, newText: insertText }],
        },
      },
    },
  ];
}

function resolveRelative(
  relativePath: string,
  resource: string,
  resolveWorkspaceUri?: (relativePath: string) => string | undefined,
): string {
  try {
    const base = new URL(resource);
    return new URL(relativePath, base).toString();
  } catch {
    return resolveWorkspaceUri?.(relativePath) ?? relativePath;
  }
}

function normalizeUri(uri: string, resolveWorkspaceUri?: (relativePath: string) => string | undefined): string {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri)) {
    return uri;
  }
  const resolved = resolveWorkspaceUri?.(uri);
  if (resolved) {
    return resolved;
  }
  return uri.startsWith('/') ? `file://${uri}` : uri;
}
