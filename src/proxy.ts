import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { clientIp, isAllowedIp } from "@/lib/access";

// /api/github/sync は DB（pg_net）から呼ばれる取り込みの入口。合言葉はルートの側で確かめる
const PUBLIC_PATHS = ["/login", "/api/github/sync"];
// 本人（OWNER_EMAIL）だけが開けるページ。チームの IP から来ても通さない
const OWNER_ONLY_PATHS = ["/github"];

export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });

  // セッション Cookie の更新
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    },
  );
  const { data } = await supabase.auth.getClaims();

  const { pathname } = request.nextUrl;
  if (PUBLIC_PATHS.some((p) => pathname.startsWith(p))) return response;

  const isOwner =
    typeof data?.claims?.email === "string" &&
    data.claims.email.toLowerCase() === process.env.OWNER_EMAIL?.toLowerCase();
  const ownerOnly = OWNER_ONLY_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  if (isOwner || (!ownerOnly && isAllowedIp(clientIp(request.headers)))) return response;

  const url = request.nextUrl.clone();
  url.pathname = "/login";
  url.search = "";
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"],
};
