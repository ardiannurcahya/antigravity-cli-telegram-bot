import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { cleanLatexMath, escapeHtml, executeWithRetry, findReferencedMediaFiles, formatTelegramHtml, formatTelegramHtmlChunks, isAllowedLocalMediaPath, isRetryableNetworkError, sanitizeLatexExpressions, splitMessage, splitPreformattedHtml, TelegramApiError, TelegramClient } from "../src/telegram.js";
import { createMainKeyboard } from "../src/keyboards.js";

test("isAllowedLocalMediaPath permits tmp, var/tmp, brain, and agy-telegram state dirs", () => {
  const home = os.homedir();
  assert.equal(isAllowedLocalMediaPath(path.join(os.tmpdir(), "photo.png")), true);
  assert.equal(isAllowedLocalMediaPath("/var/tmp/chart.jpg"), true);
  assert.equal(isAllowedLocalMediaPath(path.join(home, ".gemini/antigravity-cli/brain/conv1/image.png")), true);
  assert.equal(isAllowedLocalMediaPath(path.join(home, ".local/state/agy-telegram/tmp/screen.png")), true);
  assert.equal(isAllowedLocalMediaPath("/var/lib/agy-telegram/uploads/file.png"), true);
  assert.equal(isAllowedLocalMediaPath("/etc/shadow"), false);
  assert.equal(isAllowedLocalMediaPath(path.join(home, ".ssh/id_rsa")), false);
});

test("splitPreformattedHtml preserves HTML tags without double escaping", () => {
  const html = "📊 <b>Models & Quota</b>\n\n<b>Account:</b> <code>user@example.com</code>\n\n• Weekly Limit: <b>94%</b>";
  const chunks = splitPreformattedHtml(html, 1000);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0], html);
  // Ensure tags are NOT escaped as &lt;b&gt;
  assert.ok(chunks[0].includes("<b>Models & Quota</b>"));
  assert.ok(!chunks[0].includes("&lt;b&gt;"));
});

test("splits Telegram messages near line boundaries", () => { const chunks = splitMessage("one\ntwo\nthree\nfour", 8); assert.deepEqual(chunks, ["one\ntwo", "three", "four"]); assert.ok(chunks.every((chunk) => chunk.length <= 8)); });

test("builds a persistent new session, stop, quota, and menu reply keyboard beside the input", () => {
  const keyboard = createMainKeyboard({ model: "gemini-3.6-flash-high", effort: "high", mode: "plan", sandbox: true, verbose: "detailed" });
  assert.deepEqual(keyboard.keyboard, [["✨ New", "🛑 Stop", "📊 Quota", "📋 Menu"]]);
  assert.equal(keyboard.resize_keyboard, true);
  assert.equal(keyboard.is_persistent, true);
  assert.equal("inline_keyboard" in keyboard, false);
});

test("formats AGY Markdown-like responses as safe Telegram HTML", () => {
  const html = formatTelegramHtml('# Summary\n\n- **Ready**\n- Run `npm test`\n\n```ts\nconst ok = true;\n```\n\n[Docs](https://example.com?a=1&b=2)\n\n[package.json](file:///var/lib/agybot/project/package.json#L1)');
  assert.match(html, /<b>Summary<\/b>/);
  assert.match(html, /• <b>Ready<\/b>/);
  assert.match(html, /<code>npm test<\/code>/);
  assert.match(html, /<pre><code class="language-ts">const ok = true;<\/code><\/pre>/);
  assert.match(html, /<a href="https:\/\/example.com\?a=1&amp;b=2">Docs<\/a>/);
  assert.match(html, /<code>package\.json<\/code>/);
  assert.doesNotMatch(html, /<script|<img/);
});

test("converts markdown tables to mobile-friendly structured cards in Telegram HTML", () => {
  const markdown = `Here is a table:

| Component / Service | Category | Status / Purpose |
| :--- | :--- | :--- |
| **API Gateway** | Networking | Entry point & routing |
| **Database** | Storage | State management & logs |
| **Worker Node** | Compute | Background job processor |

End of table.`;

  const html = formatTelegramHtml(markdown);
  assert.match(html, /Here is a table:/);
  assert.match(html, /🔹 <b>API Gateway<\/b>/);
  assert.match(html, /▫️ <i>Category:<\/i> Networking/);
  assert.match(html, /▫️ <i>Status \/ Purpose:<\/i> Entry point &amp; routing/);
  assert.match(html, /End of table\./);
  assert.doesNotMatch(html, /<pre><code/);
});

test("converts 2-column markdown tables to clean key-value lists in Telegram HTML", () => {
  const markdown = `| Key | Value |
| :--- | :--- |
| **CPU** | 8 Cores |
| **RAM** | 16 GB |`;

  const html = formatTelegramHtml(markdown);
  assert.match(html, /• <b>CPU:<\/b> 8 Cores/);
  assert.match(html, /• <b>RAM:<\/b> 16 GB/);
});

test("keeps long responses formatted while chunking under Telegram limits", () => {
  const chunks = formatTelegramHtmlChunks(`# Report\n\n${Array.from({ length: 120 }, (_, index) => `- **Item ${index}**: details`).join("\n")}`, 300);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 300));
  assert.ok(chunks.every((chunk) => !chunk.includes("###") && !chunk.includes("**")));
  assert.ok(chunks.some((chunk) => chunk.includes("<b>Item 0</b>")));
});

test("does not break a large code block when chunking", () => {
  const chunks = formatTelegramHtmlChunks("```text\n" + "line\n".repeat(2000) + "```", 300);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 300));
  assert.ok(chunks.every((chunk) => chunk.startsWith("<pre><code") && chunk.endsWith("</code></pre>")));
});

test("escapeHtml properly escapes reserved HTML characters", () => {
  assert.equal(escapeHtml("<script>alert('xss') & test</script>"), "&lt;script&gt;alert('xss') &amp; test&lt;/script&gt;");
  assert.equal(escapeHtml('Audit <Repo> & "Deploy"'), 'Audit &lt;Repo&gt; &amp; "Deploy"');
});

test("formatTelegramHtml preserves double quotes in code blocks without escaping to &quot;", () => {
  const markdown = '```python\nwith open("test.txt", "r", encoding="utf-8") as f:\n    data = f.read()\n```';
  const html = formatTelegramHtml(markdown);
  assert.ok(html.includes('<pre><code class="language-python">with open("test.txt", "r", encoding="utf-8") as f:'));
  assert.doesNotMatch(html, /&quot;/);
});

test("findReferencedMediaFiles detects markdown images and file paths", async () => {
  const tmpImg = path.join(os.tmpdir(), `test-img-${Date.now()}.png`);
  const tmpImg2 = path.join(os.tmpdir(), `test-img2-${Date.now()}.png`);
    const tmpImg3 = path.join(os.tmpdir(), `test-img3-${Date.now()}.png`);
    const tmpPdf = path.join(os.tmpdir(), `test-doc-${Date.now()}.pdf`);
    await fs.writeFile(tmpImg, "fake png content");
    await fs.writeFile(tmpImg2, "fake png content 2");
    await fs.writeFile(tmpImg3, "fake png content 3");
    await fs.writeFile(tmpPdf, "%PDF-1.4 fake pdf");
    try {
      const text = `Here is the architecture chart:\n\n![Arch](${tmpImg})\n\nAnd check file://${tmpImg}\n\nMEDIA:${tmpImg2}\n\nMEDIA:${tmpPdf}\n\nScreenshot saved to: ${tmpImg3}`;
      const media = await findReferencedMediaFiles(text);
      assert.equal(media.length, 4);
      assert.ok(media.includes(tmpImg));
      assert.ok(media.includes(tmpImg2));
      assert.ok(media.includes(tmpImg3));
      assert.ok(media.includes(tmpPdf));
    } finally {
      await fs.unlink(tmpImg).catch(() => undefined);
      await fs.unlink(tmpImg2).catch(() => undefined);
      await fs.unlink(tmpImg3).catch(() => undefined);
      await fs.unlink(tmpPdf).catch(() => undefined);
    }
});

test("findReferencedMediaFiles blocks private IP and localhost web images (SSRF protection)", async () => {
  const text = "Check ![Local](http://127.0.0.1:8080/secret.png) and ![Internal](http://192.168.1.50/admin.jpg) and ![Cloud](http://169.254.169.254/latest/meta-data.png) and ![IntIP](http://2130706433/img.png) and ![LocalHost](http://localhost/img.jpg) and ![Mapped](http://[::ffff:127.0.0.1]/test.jpg) and ![Dot](http://localhost./test.png)";
  const media = await findReferencedMediaFiles(text);
  assert.equal(media.length, 0);
});

test("formatTelegramHtmlChunks preserves paragraph empty lines between blocks", () => {
  const markdown = "**Header 1**\n• Item 1\n• Item 2\n\n**Header 2**\n• Item 3";
  const chunks = formatTelegramHtmlChunks(markdown, 1000);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0], "<b>Header 1</b>\n• Item 1\n• Item 2\n\n<b>Header 2</b>\n• Item 3");
});

test("formatTelegramHtmlChunks cleans local image markdown paths and formats captions", () => {
  const markdown = "Hier ist das Bild:\n\n![Henrik mit Führerausweis](/tmp/immich_sample.jpg)\n\nUnd hier ohne Caption:\n![](/tmp/another.jpg)\n\nUnd Web-Image:\n![Chart](https://example.com/chart.png)";
  const chunks = formatTelegramHtmlChunks(markdown, 1000);
  assert.equal(chunks.length, 1);
  assert.ok(!chunks[0].includes("/tmp/immich_sample.jpg"));
  assert.ok(!chunks[0].includes("/tmp/another.jpg"));
  assert.ok(chunks[0].includes("🖼 <i>Henrik mit Führerausweis</i>"));
  assert.ok(chunks[0].includes('🖼 <a href="https://example.com/chart.png">Chart</a>'));
});

test("formats blockquotes and GitHub-style alerts into native Telegram blockquotes", () => {
  const markdown = "> [!TIP]\n> This is a helpful tip\n> with multiple lines\n\n> [!WARNING]\n> High battery temperature\n\n> Standard quoted text";
  const html = formatTelegramHtml(markdown);
  assert.ok(html.includes("<blockquote>💡 <b>Tip</b>\nThis is a helpful tip\nwith multiple lines</blockquote>"));
  assert.ok(html.includes("<blockquote>⚠️ <b>Warning</b>\nHigh battery temperature</blockquote>"));
  assert.ok(html.includes("<blockquote>Standard quoted text</blockquote>"));
});

test("formats expandable blockquotes into native Telegram expandable blockquotes", () => {
  const markdown = "**> 🤖 Context & delegation:**\n**> I will delegate to research.\n\nFinal answer.";
  const html = formatTelegramHtml(markdown);
  assert.ok(html.includes("<blockquote expandable>🤖 Context &amp; delegation:\nI will delegate to research.</blockquote>"));
  assert.ok(html.includes("Final answer."));
});

test("preserves preformatted HTML expandable blockquotes and chunking", () => {
  const input = "<blockquote expandable>Expandable content</blockquote>\n\nOther text";
  const html = formatTelegramHtml(input);
  assert.ok(html.includes("<blockquote expandable>Expandable content</blockquote>"));

  const chunks = formatTelegramHtmlChunks("<blockquote expandable>" + "a".repeat(500) + "</blockquote>", 200);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.startsWith("<blockquote expandable>"));
    assert.ok(chunk.endsWith("</blockquote>"));
  }
});

test("sanitizes HTML injection and escapes reserved characters inside preformatted blockquotes", () => {
  const dangerous = '<blockquote expandable><script>alert("xss")</script>\n<a href="https://phishing.com">malicious</a>\nx < 10 & y > 20</blockquote>';
  const html = formatTelegramHtml(dangerous);

  assert.ok(html.startsWith("<blockquote expandable>"));
  assert.ok(html.endsWith("</blockquote>"));
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /<a href="https:\/\/phishing\.com">/);
  assert.ok(html.includes('&lt;script&gt;alert("xss")&lt;/script&gt;'));
  assert.ok(html.includes('&lt;a href="https://phishing.com"&gt;malicious&lt;/a&gt;'));
  assert.ok(html.includes("x &lt; 10 &amp; y &gt; 20"));
});

test("formats interactive checkboxes and hierarchical nested lists", () => {
  const markdown = "- [ ] Pending task\n- [x] Completed task\n- Top level bullet\n  - Sub bullet level 2\n    - Deep bullet level 3";
  const html = formatTelegramHtml(markdown);
  assert.match(html, /⬜ Pending task/);
  assert.match(html, /✅ Completed task/);
  assert.match(html, /• Top level bullet/);
  assert.match(html, /  ▫️ Sub bullet level 2/);
  assert.match(html, /    – Deep bullet level 3/);
});

test("formats markdown horizontal dividers into clean unicode dividers", () => {
  const markdown = "Section 1\n\n---\n\nSection 2";
  const html = formatTelegramHtml(markdown);
  assert.match(html, /Section 1\n\n───────────────\n\nSection 2/);
});

test("isRetryableNetworkError identifies transient network failures and 5xx / 429 errors", () => {
  assert.equal(isRetryableNetworkError(new TypeError("fetch failed")), true);
  assert.equal(isRetryableNetworkError(new Error("read ECONNRESET")), true);
  assert.equal(isRetryableNetworkError(new Error("connect ETIMEDOUT")), true);
  assert.equal(isRetryableNetworkError(new Error("getaddrinfo ENOTFOUND api.telegram.org")), true);
  assert.equal(isRetryableNetworkError(new Error("socket hang up")), true);
  assert.equal(isRetryableNetworkError(new TelegramApiError("Bad Gateway", 502)), true);
  assert.equal(isRetryableNetworkError(new TelegramApiError("Gateway Timeout", 504)), true);
  assert.equal(isRetryableNetworkError(new TelegramApiError("Too Many Requests", 429, 5)), true);

  // Non-retryable
  assert.equal(isRetryableNetworkError(new TelegramApiError("Bad Request: chat not found", 400)), false);
  assert.equal(isRetryableNetworkError(new TelegramApiError("Forbidden: bot was blocked by the user", 403)), false);
  assert.equal(isRetryableNetworkError(new Error("Something arbitrary")), false);
});

test("executeWithRetry succeeds on first attempt without retrying", async () => {
  let attempts = 0;
  const result = await executeWithRetry(async () => {
    attempts += 1;
    return "success";
  }, { initialDelayMs: 5 });
  assert.equal(result, "success");
  assert.equal(attempts, 1);
});

test("executeWithRetry retries on transient network error (fetch failed) and succeeds", async () => {
  let attempts = 0;
  const result = await executeWithRetry(async () => {
    attempts += 1;
    if (attempts < 3) {
      throw new TypeError("fetch failed");
    }
    return "recovered";
  }, { maxRetries: 3, initialDelayMs: 5 });
  assert.equal(result, "recovered");
  assert.equal(attempts, 3);
});

test("executeWithRetry throws immediately on non-retryable error without retrying", async () => {
  let attempts = 0;
  await assert.rejects(async () => {
    await executeWithRetry(async () => {
      attempts += 1;
      throw new TelegramApiError("Bad Request: message is not modified", 400);
    }, { maxRetries: 3, initialDelayMs: 5 });
  }, /message is not modified/);
  assert.equal(attempts, 1);
});

test("executeWithRetry stops after maxRetries if network error persists", async () => {
  let attempts = 0;
  await assert.rejects(async () => {
    await executeWithRetry(async () => {
      attempts += 1;
      throw new TypeError("fetch failed");
    }, { maxRetries: 2, initialDelayMs: 5 });
  }, /fetch failed/);
  assert.equal(attempts, 3); // initial attempt + 2 retries
});

test("executeWithRetry aborts immediately if AbortSignal is cancelled", async () => {
  const controller = new AbortController();
  controller.abort();
  let attempts = 0;
  await assert.rejects(async () => {
    await executeWithRetry(async () => {
      attempts += 1;
      return "done";
    }, { signal: controller.signal, initialDelayMs: 5 });
  }, /Request cancelled/);
  assert.equal(attempts, 0);
});

test("cleanLatexMath converts common LaTeX expressions, symbols, and formatting into clean Unicode text", () => {
  assert.equal(cleanLatexMath("22\\,\\%"), "22 %");
  assert.equal(cleanLatexMath("69{,}5\\,\\text{h}"), "69,5 h");
  assert.equal(cleanLatexMath("0{,}316\\,\\%"), "0,316 %");
  assert.equal(cleanLatexMath("\\rightarrow"), "→");
  assert.equal(cleanLatexMath("\\approx 15\\,\\text{km}"), "≈ 15 km");
  assert.equal(cleanLatexMath("E = mc^2"), "E = mc²");
  assert.equal(cleanLatexMath("\\frac{a + b}{c}"), "(a + b)/(c)");
  assert.equal(cleanLatexMath("\\sqrt{x^2 + y^2}"), "√(x² + y²)");
  assert.equal(cleanLatexMath("\\alpha + \\beta \\le \\gamma"), "α + β ≤ γ");
  assert.equal(cleanLatexMath("\\pm 5\\%"), "± 5%");
});

test("formatTelegramHtml cleans LaTeX math in LLM responses while preserving code and dollar amounts", () => {
  const markdown = `### 2. Das 22%-Budget über ~70 Stunden
Bei $22\\,\\%$ Restmenge über $69{,}5\\,\\text{h}$:
* **Erlaubter Verbrauch:** maximal $0{,}316\\,\\%$ pro Stunde (bzw. $7{,}6\\,\\%$ pro Tag).

| Scenario | Detail |
| :--- | :--- |
| **Sentry Mode** | Verbraucht ca. 5–10 % / Tag $\\rightarrow$ nach 2–3 Tagen leer. |

Preis liegt bei $10 und $20.
Inline code: \`$22\\,\\%\` und \`\\rightarrow\` bleiben unverändert.`;

  const html = formatTelegramHtml(markdown);

  assert.match(html, /<b>2\. Das 22%-Budget über ~70 Stunden<\/b>/);
  assert.match(html, /Bei 22 % Restmenge über 69,5 h:/);
  assert.match(html, /• <b>Erlaubter Verbrauch:<\/b> maximal 0,316 % pro Stunde \(bzw\. 7,6 % pro Tag\)\./);
  assert.match(html, /Verbraucht ca\. 5–10 % \/ Tag → nach 2–3 Tagen leer\./);
  assert.match(html, /Preis liegt bei \$10 und \$20\./);
  assert.match(html, /<code>\$22\\,\\%<\/code>/);
  assert.match(html, /<code>\\rightarrow<\/code>/);
  assert.doesNotMatch(html, /Bei \$22/);
  assert.doesNotMatch(html, /69\{,\}5/);
});

test("formatTelegramHtml handles nested code fences without premature closure", () => {
  const input = [
    "```markdown",
    "Here is an explanation:",
    "#### 2. Pluggable Adapter Pattern",
    "",
    "```typescript",
    "export interface TranscriptionResult {",
    "  text: string;",
    "  options?: { signal?: AbortSignal };",
    "}",
    "```",
    "",
    "Configured via environment variables.",
    "```",
  ].join("\n");

  const html = formatTelegramHtml(input);
  assert.ok(html.startsWith('<pre><code class="language-markdown">'));
  assert.ok(html.endsWith("</code></pre>"));
  assert.ok(html.includes("#### 2. Pluggable Adapter Pattern"));
  assert.ok(html.includes("export interface TranscriptionResult"));
  assert.ok(html.includes("options?: { signal?: AbortSignal };"));
  assert.ok(html.includes("Configured via environment variables."));
  const preCount = (html.match(/<pre>/g) || []).length;
  assert.equal(preCount, 1);
});

test("formatTelegramHtml handles 4-backtick code fences enclosing 3-backtick fences", () => {
  const input = [
    "````markdown",
    "Here is code:",
    "```typescript",
    "const ok = true;",
    "```",
    "````",
  ].join("\n");

  const html = formatTelegramHtml(input);
  assert.ok(html.startsWith('<pre><code class="language-markdown">'));
  assert.ok(html.endsWith("</code></pre>"));
  assert.ok(html.includes("const ok = true;"));
  const preCount = (html.match(/<pre>/g) || []).length;
  assert.equal(preCount, 1);
});

test("formatTelegramHtml handles multiple sequential code blocks properly", () => {
  const input = [
    "```typescript",
    "const a = 1;",
    "```",
    "",
    "Normal text in between.",
    "",
    "```bash",
    "npm test",
    "```",
  ].join("\n");

  const html = formatTelegramHtml(input);
  assert.ok(html.includes('<pre><code class="language-typescript">const a = 1;</code></pre>'));
  assert.ok(html.includes("Normal text in between."));
  assert.ok(html.includes('<pre><code class="language-bash">npm test</code></pre>'));
  const preCount = (html.match(/<pre>/g) || []).length;
  assert.equal(preCount, 2);
});

test("formatTelegramHtml preserves object and type curly braces in regular text", () => {
  const input = "Set the options parameter to { timeoutMs: 5000, signal?: AbortSignal } for safety.";
  const html = formatTelegramHtml(input);
  assert.ok(html.includes("{ timeoutMs: 5000, signal?: AbortSignal }"));
});

test("splitMessage splits at word boundaries when newline is not available", () => {
  const text = "transcode locally requires installing system-level ffmpeg and native C++ bindings for whisper.";
  const chunks = splitMessage(text, 40);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 40);
  }
  assert.equal(chunks[0], "transcode locally requires installing");
});


