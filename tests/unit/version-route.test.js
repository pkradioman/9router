import { describe, expect, it } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import { GET } from "../../src/app/api/version/route.js";

describe("api/version (fork contract)", () => {
  it("never advertises an upstream npm update", async () => {
    const body = await (await GET()).json();
    expect(body.currentVersion).toBe(pkg.version);
    // Upstream npm 9router is a different product line (0.6.x > fork 0.5.x);
    // polling it once offered to replace the fork via `npm i -g 9router@latest`.
    expect(body.hasUpdate).toBe(false);
    expect(body.latestVersion).toBeNull();
  });
});
