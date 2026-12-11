/* eslint-disable @typescript-eslint/no-explicit-any -- GitHub の GraphQL の応答は型を付けずに読む */
import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { GH_OWNERS, type GhOwner, GqlCounter, gql, ownerOf, type PagedTask, q, runPaged } from "./github";

// 取り込み本体。pg_cron → pg_net → /api/github/sync から呼ばれる（画面を開いたときには呼ばない）。
// 読み書きはすべて gh_* 関数を通す（gh_begin_sync で始め、gh_finish_sync で 1 回で書く）

const DAY = 86_400_000;
const WINDOW_DAYS = 14;
const OVERLAP_MS = 60_000; // 前回時刻ちょうどの取りこぼしを防ぐための重なり
const BASE_DELAY_MS = 2 * 60_000;

const iso = (d: Date | number) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");

export type SyncKind = "auto" | "manual" | "older";

type ItemRow = {
  id: string; repo: string; number: number; kind: "issue" | "pr"; title: string; state: string; is_draft: boolean;
  author: string | null; created_at: string; updated_at: string; closed_at: string | null; merged_at: string | null;
  head_ref: string | null; base_ref: string | null; labels: string[]; ci_state: string | null; claude: string | null;
  commit_count: number | null; body: string | null;
};
type CommitRow = {
  repo: string; branch: string; oid: string; headline: string; committed_at: string; author: string | null;
  ci_state: string | null; claude: string | null;
};
type WatchIn = { id: number; repo: string; branch: string; synced_at: string | null; pending_since: string | null };
type RepoIn = { name: string; synced_at: string | null; oldest_loaded: string | null };
type SyncInput = {
  sync_id: number; started_at: string; repos: RepoIn[]; watches: WatchIn[];
  missing_commit_count: { id: string; repo: string }[];
};

// ---------- 🤖 判定 ----------
export function claudeReason(o: { body?: string | null; labels?: string[]; headRef?: string | null; messages?: string[] }): string | null {
  if (o.body && /Generated with \[?Claude Code/i.test(o.body)) return "本文";
  if (o.labels?.some((l) => l.toLowerCase() === "claude")) return "ラベル";
  if (o.headRef?.startsWith("claude/")) return "ブランチ名";
  if (o.messages?.some((m) => /Co-Authored-By:\s*Claude/i.test(m))) return "コミット";
  return null;
}

// ---------- GraphQL の断片 ----------
const ISSUE_FIELDS = `
  __typename id number title state createdAt updatedAt closedAt author { login } body
  labels(first: 20) { nodes { name } } repository { nameWithOwner }`;
const PR_FIELDS = `
  __typename id number title state isDraft createdAt updatedAt closedAt mergedAt author { login } body
  headRefName baseRefName labels(first: 20) { nodes { name } } repository { nameWithOwner }
  commits(last: 1) { totalCount nodes { commit { message statusCheckRollup { state } } } }`;

// 開いている PR の CI・draft だけを軽く取り直す（CI の完了では updatedAt が動かないため）
const PR_LIGHT_FIELDS = `id isDraft commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;

function toItem(n: any): ItemRow | null {
  if (!n?.id || !n.repository) return null;
  const labels: string[] = (n.labels?.nodes ?? []).map((l: any) => l.name);
  const commits: any[] = n.commits?.nodes ?? [];
  const isPr = n.__typename === "PullRequest";
  return {
    id: n.id, repo: n.repository.nameWithOwner, number: n.number, kind: isPr ? "pr" : "issue",
    title: n.title, state: n.state, is_draft: !!n.isDraft, author: n.author?.login ?? null,
    created_at: n.createdAt, updated_at: n.updatedAt, closed_at: n.closedAt ?? null, merged_at: n.mergedAt ?? null,
    head_ref: n.headRefName ?? null, base_ref: n.baseRefName ?? null, labels,
    ci_state: commits.at(-1)?.commit?.statusCheckRollup?.state ?? null,
    commit_count: n.commits?.totalCount ?? null,
    body: n.body ?? null,
    claude: claudeReason({ body: n.body, labels, headRef: n.headRefName, messages: commits.map((c) => c?.commit?.message ?? "") }),
  };
}

/**
 * リポジトリの Issue か PR を、更新の新しい順に since（〜until）の分だけ取る。
 * 検索（search）は fine-grained PAT だと private リポジトリが 1 件も返らないので使わず、リポジトリごとの一覧を読む。
 * 同じ owner のリポジトリはエイリアスで 1 リクエストにまとめる（runPaged）
 */
function repoTask(alias: string, repo: string, conn: "issues" | "pullRequests", o: { since?: string; until?: string; open?: boolean; fields?: string; first?: number }, onNodes: (nodes: any[]) => void): PagedTask {
  const [owner, name] = repo.split("/");
  const filter = [
    o.open ? "states: OPEN" : "",
    conn === "issues" && o.since ? `filterBy: { since: ${q(o.since)} }` : "",
    o.open ? "" : "orderBy: { field: UPDATED_AT, direction: DESC }",
  ].filter(Boolean).join(", ");
  // PR は本文・コミットを持つので小さめに
  const first = o.first ?? (conn === "issues" ? 100 : 50);
  return {
    alias,
    repo,
    build: (after) => `${alias}: repository(owner: ${q(owner)}, name: ${q(name)}) {
      c: ${conn}(first: ${first}${filter ? `, ${filter}` : ""}${after ? `, after: ${q(after)}` : ""}) {
        pageInfo { hasNextPage endCursor } nodes { ${o.fields ?? (conn === "issues" ? ISSUE_FIELDS : PR_FIELDS)} } } }`,
    page: (d) => {
      const c = d?.c;
      if (!c) return null;
      const all: any[] = (c.nodes ?? []).filter(Boolean);
      const nodes = o.open ? all : all.filter((x) => (!o.since || x.updatedAt >= o.since) && (!o.until || x.updatedAt <= o.until));
      // 更新の新しい順なので、since より古いものが出たらそこで止める
      const done = !o.open && !!o.since && all.some((x) => x.updatedAt < o.since!);
      return { nodes, pageInfo: { hasNextPage: c.pageInfo.hasNextPage && !done, endCursor: c.pageInfo.endCursor } };
    },
    onNodes,
  };
}

const LONG_LIVED = new Set(["main", "master", "develop", "development", "staging", "production"]);

function watchTask(alias: string, w: WatchIn, since: string, until: string | null, onCommits: (c: CommitRow[]) => void, meta: Map<number, any>): PagedTask {
  const [owner, name] = w.repo.split("/");
  return {
    alias,
    build: (after) => `${alias}: repository(owner: ${q(owner)}, name: ${q(name)}) {
      defaultBranchRef { name }
      ref(qualifiedName: ${q("refs/heads/" + w.branch)}) {
        branchProtectionRule { id }
        associatedPullRequests(first: 10, states: [OPEN, MERGED]) { nodes { state mergedAt } }
        target { ... on Commit { oid committedDate
          history(first: 100, since: ${q(since)}${until ? `, until: ${q(until)}` : ""}${after ? `, after: ${q(after)}` : ""}) {
            pageInfo { hasNextPage endCursor }
            nodes { oid messageHeadline message committedDate author { name user { login } } statusCheckRollup { state } }
          } } }
      } }`,
    page: (d) => d?.ref?.target?.history ?? null,
    onNodes: (nodes, d) => {
      if (!meta.has(w.id)) meta.set(w.id, d ?? null);
      onCommits(nodes.map((n) => ({
        repo: w.repo, branch: w.branch, oid: n.oid, headline: n.messageHeadline, committed_at: n.committedDate,
        author: n.author?.user?.login ?? n.author?.name ?? null, ci_state: n.statusCheckRollup?.state ?? null,
        claude: claudeReason({ messages: [n.message] }),
      })));
    },
  };
}

/** マージ済み・削除済みのブランチはウォッチから外す */
function removalReason(w: WatchIn, d: any): string | null {
  if (!d) return d === null ? "リポジトリが見つからない" : null;
  if (!d.ref) return "ブランチが削除された";
  if (d.defaultBranchRef?.name === w.branch || d.ref.branchProtectionRule || LONG_LIVED.has(w.branch)) return null;
  const prs: any[] = d.ref.associatedPullRequests?.nodes ?? [];
  if (prs.some((p) => p.state === "OPEN")) return null;
  const head = Date.parse(d.ref.target?.committedDate ?? 0);
  if (prs.some((p) => p.state === "MERGED" && Date.parse(p.mergedAt) >= head)) return "マージ済み";
  return null;
}

/** レート制限の残りが減ったら間隔を延ばす。ふつうは null（pg_cron の 2 分おきに任せる） */
export function nextSyncAt(remaining: number | null, resetAt: string | null): string | null {
  if (remaining == null) return null;
  let delay = BASE_DELAY_MS;
  if (remaining < 100 && resetAt) delay = Math.max(BASE_DELAY_MS, Date.parse(resetAt) - Date.now() + 5_000);
  else if (remaining < 500) delay = 15 * 60_000;
  else if (remaining < 1500) delay = 5 * 60_000;
  // pg_cron の起動が少し早くても飛ばされないよう 30 秒手前にする
  return delay > BASE_DELAY_MS ? iso(Date.now() + delay - 30_000) : null;
}

function dedupe<T>(list: T[], key: (x: T) => string): T[] {
  return [...new Map(list.map((x) => [key(x), x])).values()];
}

function cannotReadBranches(counter: GqlCounter, repo: string): boolean {
  const owner = ownerOf(repo);
  return [...counter.warnings].some((w) => w.includes(`（${owner}）`) && w.includes("Contents"));
}

function byOwner<T>(list: T[], repoOf: (x: T) => string): Map<GhOwner, T[]> {
  const m = new Map<GhOwner, T[]>();
  for (const x of list) {
    const o = ownerOf(repoOf(x));
    if (o) m.set(o, [...(m.get(o) ?? []), x]);
  }
  return m;
}

export type SyncResult = { skipped: true } | { skipped: false; sync_id: number; ms: number; requests: number; items: number; commits: number; error?: string; warning?: string };

/** 取り込み。ほかの取り込み中・自動の間隔待ちなら何もしない */
export async function sync(kind: SyncKind): Promise<SyncResult> {
  const db = createAdminClient();
  const { data: input, error: beginError } = await db.rpc("gh_begin_sync", { p_kind: kind });
  if (beginError) throw new Error(beginError.message);
  if (!input) return { skipped: true };
  const inp = input as SyncInput;
  const started = Date.now();
  const startedAt = Date.parse(inp.started_at);
  const counter = new GqlCounter();
  const items: ItemRow[] = [];
  const commits: CommitRow[] = [];
  const light: { id: string; is_draft: boolean; ci_state: string | null }[] = [];
  const backfill: { id: string; commit_count: number }[] = [];
  const watchMeta = new Map<number, any>();
  let error: string | undefined;
  try {
    if (kind === "older") await collectOlder(inp, counter, items, commits, watchMeta);
    else await collectDelta(inp, startedAt, counter, items, commits, light, backfill, watchMeta);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const rate = counter.rate;
  const payload = {
    kind, started_at: inp.started_at, ms: Date.now() - started, requests: counter.requests,
    rate_remaining: rate?.remaining ?? null, rate_reset: rate?.resetAt ?? null, rate_cost: counter.cost,
    next_sync_at: error ? null : nextSyncAt(rate?.remaining ?? null, rate?.resetAt ?? null),
    error: error ?? null, warning: counter.warnings.size ? [...counter.warnings].join(" / ").slice(0, 1000) : null,
    // 初回は「直近 14 日」と「開いているもの」で同じ行が 2 回来るので、1 つにする（同じ行を 1 回の upsert で 2 度書けない）
    items: error ? [] : dedupe(items, (i) => i.id), commits: error ? [] : dedupe(commits, (c) => `${c.repo}:${c.branch}:${c.oid}`),
    light: dedupe(light, (l) => l.id), backfill: dedupe(backfill, (b) => b.id),
    watches: kind === "older" ? [] : inp.watches.filter((w) => watchMeta.has(w.id)).map((w) => ({
      id: w.id,
      // ブランチを読む権限が無いと ref が null になるので、そのときは「削除された」とみなさない
      reason: cannotReadBranches(counter, w.repo) ? null : removalReason(w, watchMeta.get(w.id)),
    })),
  };
  const { error: finishError } = await db.rpc("gh_finish_sync", { p_sync_id: inp.sync_id, p: payload });
  if (finishError) {
    // 書き込みに失敗しても、取り込み中の印は外す（外さないと 5 分間次の取り込みが動かない）
    await db.rpc("gh_finish_sync", { p_sync_id: inp.sync_id, p: { ...payload, error: `保存に失敗：${finishError.message}`, items: [], commits: [], light: [], backfill: [], watches: [] } });
    throw new Error(finishError.message);
  }
  return { skipped: false, sync_id: inp.sync_id, ms: payload.ms, requests: counter.requests, items: items.length, commits: commits.length, error, warning: payload.warning ?? undefined };
}

async function collectDelta(
  inp: SyncInput, started: number, counter: GqlCounter, items: ItemRow[], commits: CommitRow[],
  light: { id: string; is_draft: boolean; ci_state: string | null }[], backfill: { id: string; commit_count: number }[],
  watchMeta: Map<number, any>,
) {
  const collect = (nodes: any[]) => { for (const x of nodes) { const it = toItem(x); if (it) items.push(it); } };
  const oldestOf = (repo: string) => inp.repos.find((r) => r.name === repo)?.oldest_loaded ?? iso(started - WINDOW_DAYS * DAY);
  const reposBy = byOwner(inp.repos, (r) => r.name);
  const watchesBy = byOwner(inp.watches, (w) => w.repo);

  // owner ごとにトークンが違うので、owner ごとに 1 リクエストにまとめて並べて走らせる
  await Promise.all(GH_OWNERS.map(async (owner) => {
    const repos = reposBy.get(owner) ?? [];
    const watches = watchesBy.get(owner) ?? [];
    if (!repos.length && !watches.length) return;
    const tasks: PagedTask[] = [];
    let n = 0;
    // 前回の取り込み時刻ごとにまとめる（ふつうは全リポジトリが同じ時刻なので 1 グループ）
    const groups = new Map<string, string[]>();
    for (const r of repos) {
      const since = r.synced_at ? iso(Date.parse(r.synced_at) - OVERLAP_MS) : "NEW";
      groups.set(since, [...(groups.get(since) ?? []), r.name]);
    }
    for (const [since, names] of groups) {
      for (const repo of names) {
        if (since === "NEW") {
          // 初回：直近 14 日に動いたもの + 開いているもの全部（「何日も動きがない」を出すため）
          const from = iso(started - WINDOW_DAYS * DAY);
          for (const conn of ["issues", "pullRequests"] as const) {
            tasks.push({ ...repoTask(`r${n++}`, repo, conn, { since: from }, collect), heavy: repo });
            tasks.push({ ...repoTask(`r${n++}`, repo, conn, { open: true }, collect), heavy: repo });
          }
        } else {
          // Issue は since で絞れるので 10 件ずつ。PR は絞れず更新の新しい順に読むだけなので、本文ごと読む数を 3 件にする（3 件とも新しければ次へ進む）
          for (const conn of ["issues", "pullRequests"] as const) tasks.push(repoTask(`r${n++}`, repo, conn, { since, first: conn === "issues" ? 10 : 3 }, collect));
          // 開いている PR の CI・draft を軽く取り直す
          tasks.push(repoTask(`r${n++}`, repo, "pullRequests", { open: true, fields: PR_LIGHT_FIELDS }, (nodes) => {
            for (const x of nodes) if (x?.id) light.push({ id: x.id, is_draft: !!x.isDraft, ci_state: x.commits?.nodes?.at(-1)?.commit?.statusCheckRollup?.state ?? null });
          }));
        }
      }
    }
    for (const w of watches) {
      let since = w.synced_at ? Date.parse(w.synced_at) - OVERLAP_MS : Date.parse(oldestOf(w.repo));
      // CI がまだ終わっていないコミットがあれば、その時刻から取り直して結果を拾う
      if (w.pending_since) since = Math.min(since, Date.parse(w.pending_since) - 1000);
      tasks.push({ ...watchTask(`w${w.id}`, w, iso(since), null, (c) => commits.push(...c), watchMeta), heavy: w.synced_at ? undefined : `w${w.id}` });
    }
    if (tasks.length) await runPaged(owner, tasks, counter);
  }));

  // コミット数を取っていない PR を一度だけまとめて埋める（100 件ずつ）
  const fetched = new Set(items.map((i) => i.id));
  const missing = inp.missing_commit_count.filter((m) => !fetched.has(m.id));
  for (const [owner, list] of byOwner(missing, (m) => m.repo)) {
    for (let i = 0; i < list.length; i += 100) {
      const ids = list.slice(i, i + 100).map((m) => m.id);
      const d: any = await gql(owner, `query { rateLimit { cost remaining resetAt } nodes(ids: ${JSON.stringify(ids)}) { ... on PullRequest { id commits { totalCount } } } }`, counter);
      for (const x of d.nodes ?? []) if (x?.id) backfill.push({ id: x.id, commit_count: x.commits.totalCount });
    }
  }
}

/** 「さらに読み込む」：今持っている一番古い時刻から、さらに 14 日さかのぼって取る */
async function collectOlder(inp: SyncInput, counter: GqlCounter, items: ItemRow[], commits: CommitRow[], watchMeta: Map<number, any>) {
  const collect = (nodes: any[]) => { for (const x of nodes) { const it = toItem(x); if (it) items.push(it); } };
  const repos = inp.repos.filter((r) => r.oldest_loaded);
  const reposBy = byOwner(repos, (r) => r.name);
  const watchesBy = byOwner(inp.watches, (w) => w.repo);
  await Promise.all(GH_OWNERS.map(async (owner) => {
    const tasks: PagedTask[] = [];
    let n = 0;
    const groups = new Map<string, string[]>();
    for (const r of reposBy.get(owner) ?? []) groups.set(r.oldest_loaded!, [...(groups.get(r.oldest_loaded!) ?? []), r.name]);
    for (const [to, names] of groups) {
      const from = iso(Date.parse(to) - WINDOW_DAYS * DAY);
      for (const repo of names) {
        for (const conn of ["issues", "pullRequests"] as const) tasks.push(repoTask(`r${n++}`, repo, conn, { since: from, until: iso(Date.parse(to)) }, collect));
      }
    }
    for (const w of watchesBy.get(owner) ?? []) {
      const to = repos.find((r) => r.name === w.repo)?.oldest_loaded;
      if (!to) continue;
      tasks.push(watchTask(`w${w.id}`, w, iso(Date.parse(to) - WINDOW_DAYS * DAY), iso(Date.parse(to)), (c) => commits.push(...c), watchMeta));
    }
    // さかのぼりは量が多いので、リポジトリ（ウォッチ）ごとに別のリクエストにして並べて走らせる
    if (tasks.length) await runPaged(owner, tasks.map((t) => ({ ...t, heavy: t.alias.startsWith("w") ? t.alias : (t as any).repo ?? t.alias })), counter);
  }));
}
