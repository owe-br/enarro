import { resolve } from "node:path";
import { dist, redirects, securityHeaders } from "./build.ts";
import { locales } from "../src/site.ts";

export function preview(port = 43128, useHostingHeaders = true): Bun.Server<undefined> {
  // The baseline used plain Bun responses. Keep that explicit mode for matched
  // performance comparisons; browser/security checks always use hosting headers.
  const headers = useHostingHeaders ? securityHeaders : { "X-Content-Type-Options": "nosniff" };
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(request) {
      const url = new URL(request.url);
      const redirect = redirects.get(url.pathname);
      if (redirect) return Response.redirect(url.origin + redirect, 302);
      let path: string;
      try {
        path = decodeURIComponent(url.pathname);
      } catch {
        return new Response("Invalid path", { status: 400 });
      }
      if (path.includes("\\") || path.includes("\0") || path.split("/").includes("..")) {
        return new Response("Invalid path", { status: 400 });
      }
      if (path.endsWith(".html") && !path.endsWith("404.html")) {
        return Response.redirect(`${url.origin}${path.slice(0, -5)}${url.search}`, 308);
      }
      if (path.endsWith("/") && path !== "/") {
        return Response.redirect(`${url.origin}${path.slice(0, -1)}${url.search}`, 308);
      }
      const relative = path.replace(/^\/+/, "");
      const candidate = path.includes(".") ? relative : `${relative}.html`;
      const is404 = /(?:^|\/)404(?:\.html)?$/.test(path);
      // Match Pages' flat clean URLs without ever falling back to a successful homepage response.
      if (!is404 && !relative.split("/").some((part) => part.startsWith("_"))) {
        const file = Bun.file(resolve(dist, candidate));
        if (await file.exists()) {
          return new Response(file, {
            headers,
          });
        }
      }
      const locale = locales.find((item) => path.startsWith(`/${item}/`));
      return new Response(Bun.file(resolve(dist, locale ? `${locale}/404.html` : "404.html")), {
        status: 404,
        headers: { ...headers, "X-Robots-Tag": "noindex", "Cache-Control": "no-store" },
      });
    },
  });
}

if (import.meta.main) {
  if (!(await Bun.file(resolve(dist, "404.html")).exists())) {
    throw new Error("Build the site first with bun run build, then run bun run preview.");
  }
  const server = preview();
  console.log(`Static site preview: ${server.url}`);
}
