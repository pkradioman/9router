import pkg from "../../../../package.json" with { type: "json" };

// Fork builds ship only through this fork's build/install pipeline (AGENTS.md).
// The upstream npm `9router` package is a different product line: once upstream
// passes the fork build number (it has — 0.6.x vs 0.5.x) the npm poll advertised
// it as an update, and the sidebar's install command would replace the fork with
// upstream. Never check upstream; report no update.
export async function GET() {
  return Response.json({
    currentVersion: pkg.version,
    latestVersion: null,
    hasUpdate: false,
  });
}
