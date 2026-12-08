import * as vscode from 'vscode';
import { apiKeySecretKey, type ConnectionConfig } from './connections.js';

const API_KEY_SECRET = 'ollamaCloud.apiKey';
const DEFAULT_BASE_URL = 'https://ollama.com/v1';

export class AuthManager {
  constructor(private readonly context: vscode.ExtensionContext) {}

  async getApiKey(): Promise<string | undefined> {
    const secret = await this.context.secrets.get(API_KEY_SECRET);
    if (secret?.trim()) {
      return secret.trim();
    }

    const configured = vscode.workspace
      .getConfiguration('ollamaCloud')
      .get<string>('apiKey');
    if (configured?.trim()) {
      return configured.trim();
    }

    const fromEnv = process.env.OLLAMA_API_KEY;
    if (fromEnv?.trim()) {
      return fromEnv.trim();
    }

    return undefined;
  }

  async setApiKey(apiKey: string): Promise<void> {
    await this.context.secrets.store(API_KEY_SECRET, apiKey);
  }

  async deleteApiKey(): Promise<void> {
    await this.context.secrets.delete(API_KEY_SECRET);
  }

  async hasApiKey(): Promise<boolean> {
    const apiKey = await this.getApiKey();
    return typeof apiKey === 'string' && apiKey.length > 0;
  }

  /**
   * Returns the API key for a specific connection. Cloud connection
   * uses the legacy `ollamaCloud.apiKey` secret (via `getApiKey`).
   * Non-cloud connections use `ollamaCloud.apiKey.<connectionId>`.
   *
   * For non-cloud connections with `requiresApiKey === false` (e.g.
   * local Ollama), returns `undefined` — no key is sent.
   */
  async getApiKeyForConnection(
    connection: ConnectionConfig,
  ): Promise<string | undefined> {
    if (!connection.requiresApiKey) {
      return undefined;
    }
    if (connection.id === 'cloud') {
      return this.getApiKey();
    }
    const key = apiKeySecretKey(connection.id);
    const secret = await this.context.secrets.get(key);
    return secret?.trim() || undefined;
  }

  /**
   * Stores an API key for a specific connection. Cloud connection
   * uses the legacy `ollamaCloud.apiKey` secret.
   */
  async setApiKeyForConnection(
    connectionId: string,
    apiKey: string,
  ): Promise<void> {
    const key = apiKeySecretKey(connectionId);
    await this.context.secrets.store(key, apiKey);
  }

  /**
   * Deletes the API key for a specific connection.
   */
  async deleteApiKeyForConnection(connectionId: string): Promise<void> {
    const key = apiKeySecretKey(connectionId);
    await this.context.secrets.delete(key);
  }

  /**
   * Returns true when the connection has an API key set (or does not
   * require one). Used by the provider to decide whether a connection's
   * models should be selectable.
   */
  async connectionHasApiKey(
    connection: ConnectionConfig,
  ): Promise<boolean> {
    if (!connection.requiresApiKey) {
      return true;
    }
    const apiKey = await this.getApiKeyForConnection(connection);
    return typeof apiKey === 'string' && apiKey.length > 0;
  }

  async promptForApiKey(): Promise<boolean> {
    const existingApiKey = (await this.context.secrets.get(API_KEY_SECRET))?.trim();
    const value = await vscode.window.showInputBox({
      prompt: existingApiKey
        ? 'Update your Ollama Cloud API key'
        : 'Enter your Ollama Cloud API key',
      value: existingApiKey,
      valueSelection: existingApiKey ? [0, existingApiKey.length] : undefined,
      password: true,
      ignoreFocusOut: true,
      validateInput: (input) => {
        if (!input.trim()) {
          return 'API key cannot be empty.';
        }
        return undefined;
      },
    });

    if (!value) {
      return false;
    }

    await this.setApiKey(value.trim());
    vscode.window.showInformationMessage('Ollama Cloud API key saved.');
    return true;
  }

  /**
   * Prompts for an API key for a SPECIFIC connection and stores it under
   * the per-connection SecretStorage key (`ollamaCloud.apiKey.<id>`).
   * Cloud keeps the legacy shared key path. Returns the connection id
   * when a key was saved, undefined when the user cancelled.
   */
  async promptForApiKeyForConnection(
    connections: readonly ConnectionConfig[],
  ): Promise<string | undefined> {
    const eligible = connections.filter((c) => c.id !== 'cloud');
    if (eligible.length === 0) {
      vscode.window.showInformationMessage(
        'No non-cloud connections configured.',
      );
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      eligible.map((c) => ({
        label: c.label || c.id,
        description: c.id,
        connection: c,
      })),
      { placeHolder: 'Choose a connection to set its API key' },
    );
    if (!picked) {
      return undefined;
    }
    const secretKey = apiKeySecretKey(picked.connection.id);
    const existingApiKey = (await this.context.secrets.get(secretKey))?.trim();
    const value = await vscode.window.showInputBox({
      prompt: existingApiKey
        ? `Update the API key for "${picked.connection.id}"`
        : `Enter the API key for "${picked.connection.id}"`,
      password: true,
      ignoreFocusOut: true,
      validateInput: (input) => {
        if (!input.trim()) {
          return 'API key cannot be empty.';
        }
        return undefined;
      },
    });
    if (!value) {
      return undefined;
    }
    await this.setApiKeyForConnection(picked.connection.id, value.trim());
    vscode.window.showInformationMessage(
      `API key for "${picked.connection.id}" saved to SecretStorage.`,
    );
    return picked.connection.id;
  }

  /**
   * Prompts for a connection and deletes that connection's stored key.
   * The cloud legacy key is not reachable here (use Clear API Key).
   */
  async deleteApiKeyForConnectionPicked(
    connections: readonly ConnectionConfig[],
  ): Promise<string | undefined> {
    const eligible = connections.filter((c) => c.id !== 'cloud');
    const picked = await vscode.window.showQuickPick(
      eligible.map((c) => ({
        label: c.label || c.id,
        description: c.id,
        connection: c,
      })),
      { placeHolder: 'Choose a connection to clear its API key' },
    );
    if (!picked) {
      return undefined;
    }
    await this.deleteApiKeyForConnection(picked.connection.id);
    vscode.window.showInformationMessage(
      `API key for "${picked.connection.id}" removed.`,
    );
    return picked.connection.id;
  }

  getBaseUrl(): string {
    const configured = vscode.workspace
      .getConfiguration('ollamaCloud')
      .get<string>('baseUrl');
    return normalizeBaseUrl(configured || DEFAULT_BASE_URL);
  }

  getRootUrl(): string {
    const baseUrl = this.getBaseUrl();

    try {
      const url = new URL(baseUrl);
      url.pathname = url.pathname.replace(/\/v1\/?$/, '') || '/';
      return url.toString().replace(/\/$/, '');
    } catch {
      return baseUrl.replace(/\/v1\/?$/, '');
    }
  }
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, '');
}
