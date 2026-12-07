import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildLlms, buildSitemap, discoverPages, validate } from "../../tools/build-discovery.mjs";

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const robots = fs.readFileSync(path.join(clientDir, "robots.txt"), "utf8");

test("robots.txt opens every public path to named AI crawlers and keeps private Disallows", () => {
  const groups = robots.split(/\n\s*\n/).filter((group) => /^User-agent:/m.test(group));
  const agents = groups.map((group) => group.match(/^User-agent: (.+)$/m)[1]);
  for (const agent of ["*", "GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "Claude-SearchBot", "Claude-User",
    "anthropic-ai", "Google-Extended", "PerplexityBot", "Perplexity-User", "Applebot-Extended", "CCBot", "meta-externalagent"]) {
    assert.ok(agents.includes(agent), `missing group for ${agent}`);
  }
  for (const group of groups) {
    assert.match(group, /^Allow: \/$/m);
    for (const privatePath of ["/api/", "/compute/public/receipt-log/", "/compute/public/contact-map/", "/compute/admin/"]) {
      assert.ok(group.split("\n").includes(`Disallow: ${privatePath}`), `${group.split("\n")[0]} lacks ${privatePath}`);
    }
  }
  assert.doesNotMatch(robots, /crawl-delay/i);
  assert.match(robots.trimEnd(), /Sitemap: https:\/\/m3t4\.ai\/sitemap\.xml$/);
});

test("sitemap and llms.txt list the public pages discovered from the hosted HTML", () => {
  const pages = discoverPages();
  assert.deepEqual(validate(pages, robots), []);
  const locs = pages.map((page) => page.loc);
  for (const loc of ["https://m3t4.ai/", "https://m3t4.ai/live", "https://m3t4.ai/duel", "https://m3t4.ai/archive/", "https://m3t4.ai/muzil/"]) {
    assert.ok(locs.includes(loc), `${loc} missing`);
  }
  for (const excluded of ["https://m3t4.ai/watch", "https://m3t4.ai/history/", "https://m3t4.ai/mandate-2038/"]) {
    assert.ok(!locs.includes(excluded), `${excluded} must stay out (legacy path, non-canonical shell or noindex)`);
  }
  assert.equal(new Set(locs).size, locs.length);

  const sitemap = buildSitemap(pages);
  assert.equal(sitemap.match(/<url>/g).length, pages.length);
  assert.match(sitemap, /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);

  const llms = buildLlms(pages);
  assert.match(llms, /^# m3t4\.ai\n\n> .+\n\n.+\n\n## /);
  for (const loc of locs.filter((loc) => loc !== "https://m3t4.ai/")) assert.ok(llms.includes(`](${loc})`), `${loc} not in llms.txt`);
});

test("public pages carry canonical, Open Graph and one JSON-LD block", () => {
  for (const rel of ["index.html", "archive/index.html", "muzil/index.html", "history/index.html"]) {
    const html = fs.readFileSync(path.join(clientDir, rel), "utf8");
    assert.match(html, /<meta name="description" content="[^"]+">/, rel);
    assert.match(html, /<link rel="canonical" href="https:\/\/m3t4\.ai\/[^"]*">/, rel);
    assert.match(html, /<meta property="og:title"/, rel);
    const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    assert.equal(blocks.length, 1, rel);
    JSON.parse(blocks[0][1]);
  }
});
