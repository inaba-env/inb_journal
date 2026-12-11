/* eslint-disable @typescript-eslint/no-explicit-any -- GitHub の GraphQL の応答は型を付けずに読む */
import "server-only";

// GitHub の GraphQL の呼び出しと、エイリアスでまとめたページ送り（取り込みとブランチの木だけが使う。画面を開いたときには呼ばない）

export const GH_OWNERS = ["e-value-inc", "inaba-env"] as const;
export type GhOwner = (typeof GH_OWNERS)[number];

// fine-grained PAT は Resource owner ごとにしか作れないので、owner ごとに別の環境変数から読む
const TOKEN_ENV: Record<GhOwner, string> = {
  "e-value-inc": "GITHUB_TOKEN_ORG",
  "inaba-env": "GITHUB_TOKEN_USER",
};

export function ownerOf(repo: string): GhOwner | null {
  const owner = repo.split("/")[0];
  return (GH_OWNERS as readonly string[]).includes(owner) ? (owner as GhOwner) : null;
}

export function tokenOf(owner: GhOwner): string {
  const token = process.env[TOKEN_ENV[owner]];
  if (!token) throw new Error(`環境変数 ${TOKEN_ENV[owner]} がありません`);
  return token;
}

export type RateLimit = { cost: number; remaining: number; resetAt: string };

/** 1 回の取り込みで使ったリクエスト数・レート制限・一部だけ取れなかったときの理由（owner をまたいで足す） */
export class GqlCounter {
  requests = 0;
  cost = 0;
  rates = new Map<GhOwner, RateLimit>();
  warnings = new Set<string>();
  get rate(): RateLimit | null {
    let min: RateLimit | null = null;
    for (const r of this.rates.values()) if (!min || r.remaining < min.remaining) min = r;
    return min;
  }
}

type GqlError = { message: string; type?: string; path?: (string | number)[] };

/** トークンの権限が足りないときの GitHub のエラーを、足す権限が分かる文にする */
function describeError(owner: GhOwner, e: GqlError): string {
  const msg = e.message ?? "";
  if (e.type === "FORBIDDEN" || /not accessible by (personal access|integration)/i.test(msg)) {
    // どの列で断られたかは path 全体で見る（PR のコミットは commits.nodes の要素ごと null になる）
    const path = (e.path ?? []).filter((p): p is string => typeof p === "string");
    const need = path.includes("statusCheckRollup") ? "Commit statuses の Read（CI の結果）"
      : path.some((p) => ["commits", "commit", "history", "target", "ref", "refs", "compare", "defaultBranchRef"].includes(p)) ? "Contents の Read（ブランチ・コミット・CI）"
      : `「${path.at(-1) ?? "?"}」を読む権限`;
    return `${TOKEN_ENV[owner]}（${owner}）の権限が足りない：${need}`;
  }
  return `${owner}: ${msg.slice(0, 200)}`;
}

export async function gql<T = any>(owner: GhOwner, query: string, counter: GqlCounter): Promise<T> {
  counter.requests++;
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${tokenOf(owner)}`, "Content-Type": "application/json", "User-Agent": "inb-journal" },
    body: JSON.stringify({ query }),
    cache: "no-store",
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || (json.errors && !json.data)) {
    const errs: GqlError[] = json.errors ?? [{ message: json.message ?? res.statusText }];
    throw new Error(`GitHub ${res.status}: ${errs.map((e) => describeError(owner, e)).join(" / ").slice(0, 500)}`);
  }
  // ref が消えたブランチ・権限が足りない列は部分エラーになるが data は返るので続ける（権限は警告に残す）
  for (const e of (json.errors ?? []) as GqlError[]) {
    if (e.type === "NOT_FOUND") continue;
    counter.warnings.add(describeError(owner, e));
  }
  if (json.data?.rateLimit) {
    counter.rates.set(owner, json.data.rateLimit);
    counter.cost += json.data.rateLimit.cost;
  }
  return json.data as T;
}

/**
 * ページ送りが要る問い合わせを、エイリアスでまとめて 1 リクエストずつ進める（owner ごと）。
 * 1 巡目は全タスクを 1 回で問い合わせ、次のページが要るタスクだけを 2 巡目以降にまとめて取る。
 */
export type PagedTask = {
  alias: string;
  build: (after: string | null) => string; // `alias: field(...) { ... }` を返す
  page: (data: any) => { nodes: any[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } | null;
  onNodes: (nodes: any[], data: any) => void;
  /** 重いタスク（初回・さかのぼり）は、同じ値どうしを 1 リクエストにまとめ、値ごとに別のリクエストで並べて走らせる */
  heavy?: string;
  repo?: string;
};

export async function runPaged(owner: GhOwner, tasks: PagedTask[], counter: GqlCounter, maxRounds = 20): Promise<void> {
  // 重いタスク（初回・さかのぼり）はリポジトリ・ウォッチごとに別リクエストにして並べて走らせ、待ち時間を縮める。
  // 軽いタスク（ふだんの差分）は全部を 1 リクエストにまとめる。
  const heavy = new Map<string, PagedTask[]>();
  for (const t of tasks) if (t.heavy) heavy.set(t.heavy, [...(heavy.get(t.heavy) ?? []), { ...t, heavy: undefined }]);
  const light = tasks.filter((t) => !t.heavy);
  if (heavy.size) {
    await Promise.all([runPaged(owner, light, counter, maxRounds), ...[...heavy.values()].map((g) => runPaged(owner, g, counter, maxRounds))]);
    return;
  }
  let pending = tasks.map((t) => ({ t, after: null as string | null }));
  for (let round = 0; pending.length > 0 && round < maxRounds; round++) {
    const body = pending.map((p) => p.t.build(p.after)).join("\n");
    const data = await gql(owner, `query { rateLimit { cost remaining resetAt }\n${body}\n}`, counter);
    const next: typeof pending = [];
    for (const p of pending) {
      const d = data[p.t.alias];
      const pg = p.t.page(d);
      if (!pg) {
        p.t.onNodes([], d);
        continue;
      }
      p.t.onNodes(pg.nodes, d);
      if (pg.pageInfo.hasNextPage) next.push({ t: p.t, after: pg.pageInfo.endCursor });
    }
    pending = next;
  }
}

export const q = (s: string) => JSON.stringify(s);
