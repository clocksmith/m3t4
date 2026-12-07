#!/usr/bin/env node
// Generate client/sitemap.xml and client/llms.txt from the hosted pages.
// Pages are discovered by following root-relative links in the static HTML
// from "/", the same files Firebase Hosting serves from client/. A link becomes
// a page when it resolves to a client/**/index.html whose canonical names that
// URL and which is not noindex, or to a Meta Duel route that firebase.json
// rewrites to the history shell. Legacy paths the router replaces (/watch ->
// /live) and routes that load the same mode module as an earlier route are
// aliases and are left out.
// lastmod is the last git commit touching the files that make up the page.
//   node tools/build-discovery.mjs          write both files
//   node tools/build-discovery.mjs --check  validate; fail if written files drift

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const clientDir = path.join(repoRoot, "client");
const SITE = "https://m3t4.ai";
const SHELL = "history/index.html";

const attr = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]*)"`, "i"))?.[1];
const decode = (text) => text.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
const escapeXml = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function shellRoutes() {
  const hosting = JSON.parse(fs.readFileSync(path.join(repoRoot, "firebase.json"), "utf8")).hosting;
  const rewrite = hosting.rewrites.find((row) => row.destination === `/${SHELL}` && row.source.startsWith("/{"));
  return new Set(rewrite.source.slice(2, -1).split(","));
}

function routeModules() {
  const source = fs.readFileSync(path.join(clientDir, "routes.js"), "utf8");
  const shared = Object.fromEntries([...source.matchAll(/const (\w+) = \(\) => import\("([^"]+)"\)/g)].map((m) => [m[1], m[2]]));
  const modules = {};
  for (const m of source.matchAll(/^\s+(\w+): (?:\(\) => import\("([^"]+)"\)|(\w+)),/gm)) {
    modules[m[1]] = m[2] ?? shared[m[3]];
  }
  return modules;
}

// The router replaces a legacy path (/live) with its target route (/watch).
function legacyPaths() {
  const source = fs.readFileSync(path.join(clientDir, "route-config.js"), "utf8");
  const body = source.match(/export const LEGACY_HASH = \{([\s\S]*?)\};/)[1];
  return Object.fromEntries([...body.matchAll(/(\w+): "(\w*)"/g)].map((m) => [m[1], m[2]]));
}

function readHtml(rel) {
  const html = fs.readFileSync(path.join(clientDir, rel), "utf8");
  const metaTags = html.match(/<meta\s[^>]*>/gi) ?? [];
  const meta = (name) => decode(attr(metaTags.find((tag) => attr(tag, "name") === name) ?? "", "content") ?? "");
  const canonicalTag = (html.match(/<link\s[^>]*>/gi) ?? []).find((tag) => attr(tag, "rel") === "canonical");
  const body = html.replace(/<head[\s\S]*?<\/head>/i, "").replace(/<(script|template)[\s\S]*?<\/\1>/gi, "");
  const links = [...body.matchAll(/<a\s[^>]*>([\s\S]*?)<\/a>/gi)].map((m) => ({
    href: attr(m[0], "href") ?? "",
    title: decode(attr(m[0], "title") ?? ""),
    text: decode(m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")),
  }));
  return {
    title: decode(html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? ""),
    description: meta("description"),
    noindex: /noindex/i.test(meta("robots")),
    canonical: canonicalTag ? attr(canonicalTag, "href") : null,
    links,
  };
}

function lastmod(files) {
  const date = execFileSync("git", ["log", "-1", "--format=%cs", "--", ...files], { cwd: repoRoot, encoding: "utf8" }).trim();
  return date || new Date().toISOString().slice(0, 10);
}

export function discoverPages() {
  const routes = shellRoutes();
  const modules = routeModules();
  const legacy = legacyPaths();
  const seenModules = new Map();
  const pages = new Map();
  const anchors = new Map();
  const allLinks = [];
  const queue = ["/"];
  const visited = new Set();

  while (queue.length) {
    const urlPath = queue.shift();
    if (visited.has(urlPath)) continue;
    visited.add(urlPath);
    const name = urlPath.replace(/^\/|\/$/g, "");
    const dirIndex = name ? `${name}/index.html` : "index.html";
    let page = null;
    if (fs.existsSync(path.join(clientDir, dirIndex))) {
      const html = readHtml(dirIndex);
      const loc = `${SITE}/${name ? `${name}/` : ""}`;
      for (const link of html.links) queueLink(link);
      if (html.noindex || html.canonical !== loc) continue;
      page = { loc, kind: name ? "page" : "home", title: html.title, description: html.description, files: [`client/${dirIndex}`] };
    } else if (routes.has(name) && legacy[name] && legacy[name] !== name) {
      anchors.set(name, legacy[name]);
      queue.unshift(`/${legacy[name]}`);
      continue;
    } else if (routes.has(name) && modules[name]) {
      const module = modules[name];
      if (seenModules.has(module)) {
        anchors.set(name, seenModules.get(module));
        continue;
      }
      seenModules.set(module, name);
      const html = readHtml(SHELL);
      for (const link of html.links) queueLink(link);
      if (html.noindex) continue;
      page = { loc: `${SITE}/${name}`, kind: "route", route: name, title: "", description: "",
        files: [`client/${SHELL}`, `client/${path.posix.normalize(module)}`] };
    } else {
      continue;
    }
    pages.set(page.loc, page);
  }

  // Route pages share one shell, so their names come from the shell's own links to
  // them (or to their aliases), falling back to any static link that opens them.
  for (const page of pages.values()) {
    if (page.kind !== "route") continue;
    const names = [page.route, ...[...anchors].filter(([, target]) => target === page.route).map(([alias]) => alias)];
    const shellLinks = readHtml(SHELL).links.filter((link) => names.includes(link.href.replace(/^\/|\/$/g, "")));
    const linksTo = shellLinks.length ? shellLinks : allLinks.filter((link) => names.includes(link.href.replace(/^\/|\/$/g, "")));
    page.title = linksTo.find((link) => link.text)?.text ?? page.route;
    page.title = page.title[0].toUpperCase() + page.title.slice(1);
    page.description = linksTo.find((link) => link.title)?.title ?? "";
  }
  for (const page of pages.values()) page.lastmod = lastmod(page.files);
  return [...pages.values()];

  function queueLink(link) {
    allLinks.push(link);
    if (/^\/(?!\/)/.test(link.href)) queue.push(link.href.split(/[?#]/)[0]);
  }
}

export function buildSitemap(pages) {
  const urls = pages.map((page) => `  <url>\n    <loc>${escapeXml(page.loc)}</loc>\n    <lastmod>${page.lastmod}</lastmod>\n  </url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
}

export function buildLlms(pages) {
  const home = pages.find((page) => page.kind === "home");
  const line = (page) => `- [${page.title}](${page.loc})${page.description ? `: ${page.description}` : ""}`;
  return [
    `# ${home.title}`,
    "",
    `> ${home.description}`,
    "",
    "m3t4.ai is fighter-first. Meta Duel is the homepage game: play it at /duel or watch matches at /watch. "
      + "Meta Muzil, a simulated-phone game about finishing what you opened your phone to do, is in the archive.",
    "",
    "## Meta Duel",
    "",
    ...pages.filter((page) => page.kind === "route").map(line),
    "",
    "## Archive",
    "",
    ...pages.filter((page) => page.kind === "page").map(line),
    "",
    "## Optional",
    "",
    "- [D4DA](https://d4da.com): Producer of m3t4.ai",
    "- [256.one](https://256.one): Writing by the author",
    "",
  ].join("\n");
}

export function validate(pages, robots) {
  const errors = [];
  if (!pages.some((page) => page.kind === "home")) errors.push("home page missing");
  for (const page of pages) {
    if (!page.title) errors.push(`${page.loc}: no title`);
    if (!page.description) errors.push(`${page.loc}: no description`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(page.lastmod)) errors.push(`${page.loc}: bad lastmod`);
    for (const rule of robots.match(/^Disallow: (.+)$/gm) ?? []) {
      if (new URL(page.loc).pathname.startsWith(rule.slice(10))) errors.push(`${page.loc}: disallowed by robots.txt`);
    }
  }
  if (!robots.trimEnd().endsWith(`Sitemap: ${SITE}/sitemap.xml`)) errors.push("robots.txt must end with the sitemap");
  if (/crawl-delay/i.test(robots)) errors.push("robots.txt has a Crawl-delay");
  return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const checkOnly = process.argv.includes("--check");
  const pages = discoverPages();
  const errors = validate(pages, fs.readFileSync(path.join(clientDir, "robots.txt"), "utf8"));
  const outputs = { "sitemap.xml": buildSitemap(pages), "llms.txt": buildLlms(pages) };
  for (const [file, content] of Object.entries(outputs)) {
    const target = path.join(clientDir, file);
    const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
    if (existing === content) process.stdout.write(`discovery ok: client/${file}\n`);
    else if (checkOnly && existing !== null) errors.push(`client/${file} is stale; run npm run sync:discovery`);
    else if (!checkOnly) {
      fs.writeFileSync(target, content);
      process.stdout.write(`wrote client/${file} (${pages.length} pages)\n`);
    }
  }
  if (errors.length) {
    process.stderr.write(`${errors.join("\n")}\n`);
    process.exit(1);
  }
}
