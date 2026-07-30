import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const distIndexPage = path.join(repoRoot, "dist", "index.html");
const distNotificationsPage = path.join(repoRoot, "dist", "notifications", "index.html");
const notificationsDataPath = path.join(repoRoot, "src", "data", "notifications.json");
const distDir = path.join(repoRoot, "dist");

function findBuiltStylesheet(dir) {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findBuiltStylesheet(entryPath);
      if (found) return found;
    } else if (entry.isFile() && entry.name.endsWith(".css")) {
      return entryPath;
    }
  }
  return undefined;
}

function findBuiltHtmlPages(dir) {
  const pages = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      pages.push(...findBuiltHtmlPages(entryPath));
    } else if (entry.isFile() && entry.name.endsWith(".html")) {
      pages.push(entryPath);
    }
  }
  return pages;
}

describe("notifications page build output", () => {
  let html;
  let indexHtml;
  let notifications;
  let css;

  before(() => {
    execFileSync("npm", ["run", "build"], {
      cwd: repoRoot,
      stdio: "inherit",
    });

    html = readFileSync(distNotificationsPage, "utf-8");
    indexHtml = readFileSync(distIndexPage, "utf-8");
    notifications = JSON.parse(readFileSync(notificationsDataPath, "utf-8"));

    const cssPath = findBuiltStylesheet(distDir);
    assert.ok(cssPath, "expected a built .css file under dist/");
    css = readFileSync(cssPath, "utf-8");
  });

  it("builds dist/notifications/index.html", () => {
    assert.ok(html.length > 0, "expected dist/notifications/index.html to have content");
  });

  it("contains one .notification-item per notification record", () => {
    const matches = html.match(/class="[^"]*\bnotification-item\b[^"]*"/g) ?? [];
    assert.equal(matches.length, notifications.length);
  });

  it("renders each record's title text", () => {
    for (const record of notifications) {
      assert.ok(
        html.includes(record.title),
        `expected dist/notifications/index.html to contain title: ${record.title}`
      );
    }
  });

  it("includes a notifications nav link on the home page", () => {
    assert.match(
      indexHtml,
      /<a href="[^"]*notifications\/">Notifications<\/a>/,
      "expected dist/index.html to contain a nav link to notifications/"
    );
  });

  it("includes a notifications nav link on the notifications page itself", () => {
    assert.match(
      html,
      /<a href="[^"]*notifications\/">Notifications<\/a>/,
      "expected dist/notifications/index.html to contain a nav link to notifications/"
    );
  });

  it("emits the notification-item CSS rules in the built stylesheet", () => {
    assert.match(css, /\.notification-item\s*\{/, "expected .notification-item rule in built CSS");
    assert.match(
      css,
      /\.notification-item\s+\.notification-time\s*\{/,
      "expected .notification-item .notification-time rule in built CSS"
    );
  });

  it("emits the is-unread state class in the built stylesheet", () => {
    assert.match(
      css,
      /\.notification-item\.is-unread\s*\{/,
      "expected .notification-item.is-unread rule in built CSS"
    );
  });

  it("references exactly one bundled script on the notifications page", () => {
    const scriptTags = html.match(/<script\b[^>]*>/g) ?? [];
    assert.equal(
      scriptTags.length,
      1,
      `expected exactly one <script> tag in dist/notifications/index.html, found ${scriptTags.length}`
    );
  });

  it("emits no <script> tag on any other built HTML page", () => {
    const allPages = findBuiltHtmlPages(distDir);
    const otherPages = allPages.filter((p) => p !== distNotificationsPage);
    assert.ok(otherPages.length > 0, "expected to find other built HTML pages to check");

    for (const pagePath of otherPages) {
      const pageHtml = readFileSync(pagePath, "utf-8");
      const scriptTags = pageHtml.match(/<script\b[^>]*>/g) ?? [];
      assert.equal(
        scriptTags.length,
        0,
        `expected no <script> tag in ${path.relative(repoRoot, pagePath)}, found ${scriptTags.length}`
      );
    }
  });

  it("renders item ids matching the notifications data ids", () => {
    const idMatches = [...html.matchAll(/data-notification-id="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(idMatches, notifications.map((record) => record.id));
  });
});
