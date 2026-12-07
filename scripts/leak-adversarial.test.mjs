// Adversarial review of the deploy guard and the store rules (assignment D).
// Each case is a way a revealed value could reach the static site or be
// bulk-read, written as a test that FAILS while the gap exists. The gaps are
// closed; it now runs in CI as part of `npm test -w web` and guards them.
//
//   node scripts/leak-adversarial.test.mjs
//
// Every value is fictional.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { collectStrings, scanForValues } from "./leak-scan.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "leak-adv-"));
let n = 0;
let gaps = 0;
const gap = (m) => {
  gaps++;
  console.log(`GAP: ${m}`);
};
const ok = (m) => console.log(`ok:  ${m}`);

/** Does the scanner see `value` when a build file holds `text` at `file`? */
function detects(value, text, file = "a.html") {
  const dir = join(tmp, `o${n++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), text);
  return scanForValues(dir, collectStrings(value)).length > 0;
}

// 1. Names shorter than MIN_VALUE_LENGTH (4) are never searched for.
detects("SAP", "<h1>SAP</h1>") ? ok("3-letter name found") : gap("a victim named with 3 letters is never searched for (MIN_VALUE_LENGTH = 4); real organisations have such names");

// 2. Next puts a second copy of every page's data in an RSC payload where &, <
//    and > are written & < >. In the static export the payload
//    also lives alone in index.txt / __next.*.txt files, which carry no HTML copy.
detects("Fictional & Sons Ltd", 'self.__next_f.push([1,"Fictional \\u0026 Sons Ltd"])', "page.txt")
  ? ok("ampersand in an RSC payload found")
  : gap("a name containing & (also < or >) is missed in the RSC payload spelling \\u0026; the .txt payload files have no HTML copy to catch it");

// 3. Derived forms: a page that shows only the host of a source URL, or an
//    upper-cased name, is invisible to a whole-string search.
detects("https://www.victim.example/news/story", "<a>www.victim.example</a>")
  ? ok("host derived from a URL found")
  : gap("only the whole URL is searched; a page that renders just its host (what HackDetail does) is not caught");
detects("Example Corp", "<h1>EXAMPLE CORP</h1>") ? ok("upper-cased found") : gap("the search is case-sensitive; a transformed name (toUpperCase, slug) escapes");

// 4. Images (an OG card rendered at build time) cannot be text-searched.
detects("Example Corp", "Example Corp", "og.png")
  ? ok("text in a PNG found")
  : gap("only text extensions are scanned; a generated PNG/ICO/woff2 with a name drawn into it is not (no such route exists yet: keep it that way or add a check)");

// 5. Rules: list on ledgerReveals means one request returns every reveal.
const rules = readFileSync(join(root, "firestore.rules"), "utf8");
const m = rules.match(/match \/ledgerReveals\/\{id\}\s*\{([^}]*)\}/);
if (!m) gap("no rule block for ledgerReveals");
else if (/allow\s+read\s*:\s*if\s+true/.test(m[1]) || /allow\s+[^;]*\blist\b[^;]*:\s*if\s+true/.test(m[1])) {
  gap("firestore.rules: `allow read` on ledgerReveals includes `list`, so anyone can pull every cleartext reveal (including ones for hidden, unpublished records) in one runQuery; the browser needs only `get` (document ids are hex of the commitment)");
} else ok("ledgerReveals is get-only");

// 6. The page must not show a reveal that a withdrawal record has withdrawn.
const reveal = readFileSync(join(root, "apps/web/components/hacks/Reveal.tsx"), "utf8");
const client = readFileSync(join(root, "apps/web/lib/ledger-client.ts"), "utf8");
const honoursWithdrawal =
  /withdrawals\.has\(/.test(reveal.split("export function RevealText")[1] ?? "") || /withdrawals?\b/.test(client);
honoursWithdrawal
  ? ok("a withdrawal record suppresses display even if the reveal doc reappears")
  : gap("RevealText renders any reveal that verifies and consults the withdrawal record only for the notice; a restored/stale/racing reveal document for a withdrawn field would be displayed");

// 7. The fetch of a reveal states no cache policy.
/cache\s*:\s*["']no-store["']/.test(client)
  ? ok("reveal fetch is no-store")
  : gap("fetchRevealDoc does not set cache: 'no-store'; it relies on Google's response headers (and an open tab keeps the value in memory until reload)");

console.log(`\n${gaps} gap(s)`);
process.exit(gaps ? 1 : 0);
