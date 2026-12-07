import { TrieRouter } from "hono/router/trie-router";
import { getPath } from "hono/utils/url";
import type { ApiRoute } from "./shared/context";

export function createRouteQueryParams(routes: readonly ApiRoute[]) {
  const router = new TrieRouter<ReadonlySet<string>>();
  for (const { route } of routes) {
    if (route.method !== "get") continue;
    const query = route.request?.query;
    if (query && !("shape" in query)) {
      throw new Error(`Cannot determine query inputs for ${route.path}`);
    }
    router.add(
      "GET",
      route.path.replaceAll(/\/{(.+?)}/g, "/:$1"),
      new Set(Object.keys(query?.shape ?? {})),
    );
  }
  return (request: Request) => router.match("GET", getPath(request))[0][0]?.[0];
}
