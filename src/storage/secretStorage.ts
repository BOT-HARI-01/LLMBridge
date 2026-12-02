import * as vscode from 'vscode';
import * as crypto from 'crypto';

export class SecretStorage {
  private readonly secrets: vscode.SecretStorage;
  private readonly MCP_TOKEN_KEY = 'llmbridge.mcp.token';
  private readonly NGROK_AUTH_TOKEN_KEY = 'llmbridge.ngrok.authtoken';
  private readonly CLOUDFLARE_TOKEN_KEY = 'llmbridge.cloudflare.tunnelToken';

  constructor(secrets: vscode.SecretStorage) {
    this.secrets = secrets;
  }

  async getMcpToken(): Promise<string | undefined> {
    let token = await this.secrets.get(this.MCP_TOKEN_KEY);
    if (!token) {
      token = this.generateToken();
      await this.secrets.store(this.MCP_TOKEN_KEY, token);
    }
    return token;
  }

  async regenerateMcpToken(): Promise<string> {
    const token = this.generateToken();
    await this.secrets.store(this.MCP_TOKEN_KEY, token);
    return token;
  }

  async getNgrokAuthtoken(): Promise<string | undefined> {
    return this.secrets.get(this.NGROK_AUTH_TOKEN_KEY);
  }

  async setNgrokAuthtoken(token: string): Promise<void> {
    await this.secrets.store(this.NGROK_AUTH_TOKEN_KEY, token);
  }

  async getCloudflareToken(): Promise<string | undefined> {
    return this.secrets.get(this.CLOUDFLARE_TOKEN_KEY);
  }

  async setCloudflareToken(token: string): Promise<void> {
    await this.secrets.store(this.CLOUDFLARE_TOKEN_KEY, token);
  }

  async deleteCloudflareToken(): Promise<void> {
    await this.secrets.delete(this.CLOUDFLARE_TOKEN_KEY);
  }

  private generateToken(): string {
    return `local_${crypto.randomBytes(24).toString('hex')}`;
  }
}
