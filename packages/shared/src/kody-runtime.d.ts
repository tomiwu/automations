declare module "kody:runtime" {
  /**
   * A scoped client of one Kody credential, as the Kody runtime declares it. The code never sees the value: `fetch`
   * sends the request with the credential. A key credential adds its header; a URL credential adds the relative path
   * to its stored URL.
   */
  export interface KodyCredentialClient {
    readonly name: string;
    readonly scope: "org" | "personal";
    readonly kind: "secret" | "oauth" | "url" | "login" | "mcp" | "signing";
    readonly hosts: ReadonlyArray<string>;
    readonly hint?: string;
    fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
    sign(input: unknown, init?: unknown): Promise<unknown>;
    callTool(name: string, args?: unknown): Promise<unknown>;
  }

  /**
   * The client of a credential need that the package declares in `kody.credentials`. The need name must be a literal.
   * It does NOT return the value of the credential.
   */
  export function credential(name: string): Promise<KodyCredentialClient>;
  export namespace credential {
    function named(name: string): Promise<KodyCredentialClient>;
    function visitor(name: string): Promise<KodyCredentialClient>;
  }

  /** All the clients of one credential need. */
  export function credentials(name: string): Promise<ReadonlyArray<KodyCredentialClient>>;

  /** Durable key-value storage of the calling package. */
  export function packageStorage(): {
    get(key: string): Promise<unknown>;
    set(key: string, value: string): Promise<unknown>;
  };

  /** Mount path of the package app. Present when the module runs as the app. */
  export const packageContext:
    | {
        readonly hostedUrl?: string;
        readonly appBasePath?: string;
        readonly assetBasePath?: string;
        readonly clientModuleUrl?: string;
      }
    | undefined;
}
