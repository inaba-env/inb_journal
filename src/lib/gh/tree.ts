/* eslint-disable @typescript-eslint/no-explicit-any -- GitHub の GraphQL の応答は型を付けずに読む */
import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { GqlCounter, gql, ownerOf, q } from "./github";
import { claudeReason } from "./sync";

/**
 * リポジトリのブランチの木（右側のペイン用）の取り直し。gh_request_tree が pg_net で起動する。
 * - ブランチ一覧・開いている PR・最近マージされた PR は 1 回の GraphQL で取る
 * - ahead/behind（既定のブランチと比べた進み・遅れ）は重いので保存し、ブランチか既定のブランチの先頭が動いたものだけ取り直す
 */

const MERGED_DAYS = 14;
const STALE_DAYS = 30; // これより古いブランチは ahead/behind を取らない（画面でも薄く・折りたたむ）

type Branch = { name: string; oid: string; date: string; ci: string | null };
type Pr = {
  number: number; title: string; url: string; head: string; base: string; state: "OPEN" | "MERGED";
  draft?: boolean; ci?: string | null; merged_at?: string | null; claude?: string | null;
};
export type TreeData = { default: string; default_oid: string; branches: Branch[]; prs: Pr[] };

export async function refreshTree(repo: string): Promise<void> {
  const db = createAdminClient();
  const started = Date.now();
  const owner = ownerOf(repo);
  const [, name] = repo.split("/");
  const counter = new GqlCounter();
  const rows: { branch: string; head_oid: string; base_oid: string; ahead: number; behind: number }[] = [];
  let error: string | null = null;
  try {
    if (!owner) throw new Error(`${repo} は対象の owner ではありません`);
    const since = Date.now() - MERGED_DAYS * 86_400_000;
    const d: any = await gql(owner, `query { rateLimit { cost remaining resetAt }
      repository(owner: ${q(owner)}, name: ${q(name)}) {
        defaultBranchRef { name target { oid } }
        refs(refPrefix: "refs/heads/", first: 100, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
          nodes { name target { ... on Commit { oid committedDate statusCheckRollup { state } } } } }
        open: pullRequests(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes { number title url headRefName baseRefName isDraft body labels(first: 10) { nodes { name } }
            commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } }
        merged: pullRequests(states: MERGED, first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes { number title url headRefName baseRefName mergedAt } }
      } }`, counter);
    const r = d.repository;
    if (!r) throw new Error(`${repo} が見つかりません`);
    const data: TreeData = {
      default: r.defaultBranchRef?.name ?? "main",
      default_oid: r.defaultBranchRef?.target?.oid ?? "",
      branches: (r.refs?.nodes ?? []).map((n: any) => ({ name: n.name, oid: n.target?.oid ?? "", date: n.target?.committedDate ?? "", ci: n.target?.statusCheckRollup?.state ?? null })),
      prs: [
        ...(r.open?.nodes ?? []).map((n: any) => ({
          number: n.number, title: n.title, url: n.url, head: n.headRefName, base: n.baseRefName, state: "OPEN" as const,
          draft: n.isDraft, ci: n.commits?.nodes?.at(-1)?.commit?.statusCheckRollup?.state ?? null,
          claude: claudeReason({ body: n.body, labels: (n.labels?.nodes ?? []).map((l: any) => l.name), headRef: n.headRefName }),
        })),
        ...(r.merged?.nodes ?? []).filter((n: any) => Date.parse(n.mergedAt) >= since).map((n: any) => ({
          number: n.number, title: n.title, url: n.url, head: n.headRefName, base: n.baseRefName, state: "MERGED" as const, merged_at: n.mergedAt,
        })),
      ],
    };
    // まずブランチと PR を保存する（画面はここで木を出せる）。返り値は保存済みの ↑↓ の先頭
    const { data: known, error: e1 } = await db.rpc("gh_save_tree", { p_repo: repo, p_data: data });
    if (e1) throw new Error(e1.message);
    const k = (known ?? {}) as Record<string, { head_oid: string; base_oid: string }>;

    // ahead/behind：先頭が動いたブランチだけ、エイリアスでまとめて取る（50 本ずつ）
    const staleLine = Date.now() - STALE_DAYS * 86_400_000;
    const need = data.branches.filter((b) => b.name !== data.default && b.oid && Date.parse(b.date) >= staleLine &&
      !(k[b.name] && k[b.name].head_oid === b.oid && k[b.name].base_oid === data.default_oid));
    for (let i = 0; i < need.length && data.default_oid; i += 50) {
      const chunk = need.slice(i, i + 50);
      const c: any = await gql(owner, `query { rateLimit { cost remaining resetAt }
        repository(owner: ${q(owner)}, name: ${q(name)}) { defaultBranchRef {
          ${chunk.map((b, j) => `c${j}: compare(headRef: ${q(b.name)}) { aheadBy behindBy }`).join("\n")} } } }`, counter);
      chunk.forEach((b, j) => {
        const x = c.repository?.defaultBranchRef?.[`c${j}`];
        if (x) rows.push({ branch: b.name, head_oid: b.oid, base_oid: data.default_oid, ahead: x.aheadBy, behind: x.behindBy });
      });
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  if (!error && counter.warnings.size) error = [...counter.warnings].join(" / ");
  const { error: e2 } = await db.rpc("gh_save_compare", {
    p_repo: repo, p_rows: rows, p_ms: Date.now() - started, p_requests: counter.requests, p_error: error,
  });
  if (e2) throw new Error(e2.message);
}
