// A stand-in for Sentry's MCP server for the end-to-end suite: OAuth (registration, consent,
// tokens) and the few MCP tools Buli calls. The consent page always agrees.
import http from "node:http";

const issue = (id, title, extra = {}) => ({
  shortId: id,
  title,
  url: `https://acme.sentry.test/issues/${id}`,
  status: "unresolved",
  substatus: "new",
  issueCategory: "error",
  occurrences: 3,
  usersImpacted: 2,
  firstSeen: "2026-10-30T21:00:00Z",
  lastSeen: new Date().toISOString(),
  ...extra,
});

export function startFakeSentry(port) {
  let issued = 0;
  let valid = "";
  let revoked = false;
  const issues = [issue("WEB-1", "Error: write after end", { substatus: "regressed", occurrences: 42, usersImpacted: 12 }), issue("WEB-2", "User feedback: the export button does nothing", { issueCategory: "feedback", occurrences: 1, usersImpacted: 1 })];

  const json = (res, body, status = 200, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const read = (req) =>
    new Promise((resolve) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => resolve(data));
    });
  const tokens = () => {
    valid = `at-${++issued}`;
    return { access_token: valid, refresh_token: `rt-${issued}`, token_type: "Bearer", expires_in: 3600 };
  };

  const tools = {
    find_organizations: () => ({ organizations: [{ slug: "acme", regionUrl: "https://us.sentry.test" }], nextCursor: null }),
    find_projects: () => ({ projects: [{ slug: "web" }, { slug: "api" }], nextCursor: null }),
    search_issues: (a) => ({ issues: a.query === "is:resolved" ? [] : issues }),
    get_issue_details: (a) => ({
      issue: { shortId: a.issueId },
      event: {
        exceptions: [{ type: "Error", value: "write after end", stacktrace: { frames: [{ filename: "/app/build/main.js", function: "flush", lineNo: 12, colNo: 3 }] } }],
        tags: [{ key: "release", value: "v1.0.1" }],
      },
    }),
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const base = `http://127.0.0.1:${port}`;
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return json(res, { issuer: base, authorization_endpoint: `${base}/oauth/authorize`, token_endpoint: `${base}/oauth/token`, registration_endpoint: `${base}/oauth/register` });
    if (url.pathname === "/oauth/register") return json(res, { client_id: "client-e2e" });
    if (url.pathname === "/oauth/authorize") {
      res.writeHead(302, { location: `${url.searchParams.get("redirect_uri")}?code=ok&state=${url.searchParams.get("state")}` });
      return res.end();
    }
    if (url.pathname === "/oauth/token") {
      const form = new URLSearchParams(await read(req));
      if (form.get("grant_type") === "refresh_token" && revoked) return json(res, { error: "invalid_grant" }, 400);
      return json(res, tokens());
    }
    // Test controls: the sign-in is revoked on Sentry's side, or works again.
    if (url.pathname === "/control/revoke") {
      revoked = true;
      valid = "";
      return json(res, {});
    }
    if (url.pathname === "/control/restore") {
      revoked = false;
      return json(res, {});
    }
    if (url.pathname === "/mcp" && req.method === "POST") {
      if (!valid || req.headers.authorization !== `Bearer ${valid}`) {
        res.writeHead(401);
        return res.end();
      }
      const body = JSON.parse(await read(req));
      const reply = (result) => ({ jsonrpc: "2.0", id: body.id, result });
      if (body.method === "initialize") return json(res, reply({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake-sentry", version: "1" } }), 200, { "mcp-session-id": "e2e" });
      if (body.method === "notifications/initialized") {
        res.writeHead(202);
        return res.end();
      }
      if (body.method === "tools/list")
        return json(res, reply({ tools: Object.keys(tools).map((name) => ({ name, annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: name === "search_issues" ? { organizationSlug: {}, projectSlugOrId: {}, query: {}, limit: {}, period: {}, sort: {}, regionUrl: {} } : {} } })) }));
      if (body.method === "tools/call") {
        const tool = tools[body.params.name];
        if (!tool) return json(res, reply({ isError: true, content: [{ type: "text", text: "unknown tool" }] }));
        return json(res, reply({ content: [{ type: "text", text: JSON.stringify(tool(body.params.arguments ?? {})) }] }));
      }
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(port, "127.0.0.1");
  return server;
}
