declare module "kody:runtime" {
  /** The scope of a credential: the organization or one person. */
  export type KodyCredentialScope = "org" | "personal";

  /** The kind of a credential. */
  export type KodyCredentialKind = "secret" | "oauth" | "url" | "login" | "mcp" | "signing";

  /**
   * An opaque client of one credential that the package declares in `kody.credentials`. The code never sees the
   * value. `fetch` sends a request with the value applied by Kody; the host of the request must be in `hosts`.
   */
  export interface KodyCredentialClient {
    readonly name: string;
    readonly scope: KodyCredentialScope;
    readonly kind: KodyCredentialKind;
    readonly hosts: ReadonlyArray<string>;
    readonly hint?: string;
    fetch(input: string | URL, init?: RequestInit): Promise<Response>;
    sign(input: unknown, init?: unknown): Promise<unknown>;
    callTool(name: string, args?: Record<string, unknown>): Promise<unknown>;
  }

  /** The client of one credential. The name must be a literal. */
  export function credential(name: string): Promise<KodyCredentialClient>;
  export namespace credential {
    /** The client of the credential with this exact name, of one scope. The name must be a literal. */
    function named(name: string, scope?: KodyCredentialScope): Promise<KodyCredentialClient>;
    /** The client of the credential of the visitor of the app. The name must be a literal. */
    function visitor(name: string): Promise<KodyCredentialClient>;
  }

  /** All clients of the credentials with this name. The name must be a literal. */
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
