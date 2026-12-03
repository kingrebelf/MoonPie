export interface FakeHubRepo {
  id: string;
  sha?: string;
  files: Record<string, Buffer>;
  gguf?: Record<string, unknown>;
  cardData?: Record<string, unknown>;
  gated?: boolean | string;
  readme?: string;
  downloads?: number;
  likes?: number;
  tags?: string[];
  pipeline_tag?: string;
}

export interface FakeHub {
  port: number;
  host: string;
  url: string;
  state: {
    requests: { path: string; search: string; host: string | undefined; auth: string | null; range: string | null }[];
    ranges: { path: string; start: number; end: number }[];
    authorized: string[];
  };
  repos: Map<string, FakeHubRepo & { sha: string }>;
  close(): Promise<void>;
}

export interface FakeHubAvatar {
  /** `org` (default) answers `/api/organizations/{name}/avatar`, `user` answers `/api/users/{name}/avatar`. */
  kind?: 'org' | 'user';
  /** The picture served at `/avatars/{name}` on `avatars.<host>`. */
  data?: Buffer;
  type?: string;
  /** Another `avatarUrl` to answer with. */
  url?: string;
}

export function startFakeHub(options: { repos: FakeHubRepo[]; port?: number; host?: string; token?: string; avatars?: Record<string, FakeHubAvatar> }): Promise<FakeHub>;
