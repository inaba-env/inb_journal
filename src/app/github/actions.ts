"use server";

import { ownerEmail } from "@/lib/access";
import { ownerOf, tokenOf } from "@/lib/gh/github";
import { createAdminClient } from "@/lib/supabase/admin";

// /github の画面から呼ぶもの。どれも本人だけが呼べ、DB の gh_* 関数を通す。
// GitHub に問い合わせるのはリポジトリを足すときの存在確認だけ（取り込みは DB の gh_kick が裏で起動する）

async function rpc<T>(fn: string, args?: Record<string, unknown>): Promise<T> {
  if (!(await ownerEmail())) throw new Error("Unauthorized");
  const { data, error } = await createAdminClient().rpc(fn, args);
  if (error) throw new Error(error.message);
  return data as T;
}

/** 前回読んだ取り込み（cursor）より後に書かれた行だけと、設定・取り込みの状態を返す */
export async function pollGithub(cursor: number) {
  if (!Number.isSafeInteger(cursor)) throw new Error("Bad request");
  return rpc<Record<string, unknown>>("gh_changes", { p_after: cursor });
}

export async function requestSync(kind: "manual" | "older") {
  if (kind !== "manual" && kind !== "older") throw new Error("Bad request");
  return rpc<boolean>("gh_request_sync", { p_kind: kind });
}

export async function markSeen() {
  return rpc<string>("gh_mark_seen");
}

export async function saveSettings(p: {
  stale_days?: number; repo_prefixes?: string[]; repo_aliases?: Record<string, string>;
  repo_groups?: Record<string, string>; tree_order?: string[];
}) {
  const clean: Record<string, unknown> = {};
  if (p.stale_days !== undefined) {
    if (!Number.isInteger(p.stale_days) || p.stale_days < 1 || p.stale_days > 365) throw new Error("Bad request");
    clean.stale_days = p.stale_days;
  }
  const strList = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, 50) : undefined);
  const strMap = (v: unknown) =>
    v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x).trim()]).filter(([, x]) => x))
      : undefined;
  if (p.repo_prefixes !== undefined) clean.repo_prefixes = strList(p.repo_prefixes);
  if (p.tree_order !== undefined) clean.tree_order = strList(p.tree_order);
  if (p.repo_aliases !== undefined) clean.repo_aliases = strMap(p.repo_aliases);
  if (p.repo_groups !== undefined) clean.repo_groups = strMap(p.repo_groups);
  await rpc("gh_save_settings", { p: clean });
}

export async function addWatch(repo: string, branch: string) {
  if (!repo || !branch || branch.length > 255) throw new Error("Bad request");
  await rpc("gh_add_watch", { p_repo: repo, p_branch: branch });
  await rpc("gh_request_sync", { p_kind: "manual" });
}

export async function removeWatch(id: number) {
  if (!Number.isSafeInteger(id)) throw new Error("Bad request");
  await rpc("gh_remove_watch", { p_id: id });
}

/** 対象のリポジトリを足す。トークンがある owner（e-value-inc・inaba-env）のものだけ */
export async function addRepo(input: string): Promise<{ error?: string }> {
  if (!(await ownerEmail())) throw new Error("Unauthorized");
  const repo = input.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "");
  const owner = ownerOf(repo);
  if (!owner || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: "e-value-inc か inaba-env のリポジトリを owner/name で入れてください" };
  const res = await fetch(`https://api.github.com/repos/${repo}`, {
    headers: { Authorization: `Bearer ${tokenOf(owner)}`, "User-Agent": "inb-journal" },
    cache: "no-store",
  });
  if (!res.ok) return { error: `${repo} が見つかりません（${res.status}）` };
  await rpc("gh_add_repo", { p_name: repo });
  await rpc("gh_request_sync", { p_kind: "manual" });
  return {};
}

export async function removeRepo(repo: string) {
  await rpc("gh_remove_repo", { p_name: repo });
}

/** ブランチの木：保存分をすぐ返し、古ければ裏で取り直す（終わったかは画面が読み直して確かめる） */
export async function getTree(repo: string, force: boolean) {
  return rpc<Record<string, unknown>>("gh_request_tree", { p_repo: repo, p_force: !!force });
}

/** 行を開いたときの本文（取り込みで受け取って保存してあるもの） */
export async function getBody(id: string) {
  if (!id || id.length > 100) throw new Error("Bad request");
  return rpc<string | null>("gh_item_body", { p_id: id });
}
