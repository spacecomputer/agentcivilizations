import type { Metadata } from "next";
import "@/components/hacks/hacks.css";
import {
  AGENT_COUNT_METHOD,
  AGENT_RULE,
  AI_GRADES,
  AI_GRADE_RULE,
  GRADE_DEFINITION,
  GRADE_LABEL,
  INCLUSION_RULE,
  LEDGER_CAP,
  SOURCE_POLICY,
} from "@agent-civilizations/schema";

export const metadata: Metadata = {
  title: "How the hack ledger works",
  description:
    "The rules behind the hack ledger: what is recorded, how claims about AI involvement are graded, how names and quotations can be withdrawn, and how to check any record yourself.",
  alternates: { canonical: "https://agentcivilizations.org/hacks/method" },
  robots: { index: false, follow: false },
};

export default function HackMethodPage() {
  const sources = SOURCE_POLICY.filter((s) => !s.excluded);
  return (
    <>
      <span className="caps kicker">Hack ledger</span>
      <h1>How the hack ledger works</h1>
      <p className="preamble">
        The ledger records a small number of significant cyber incidents, and what others have publicly claimed about
        AI involvement in them. It records the claims. It does not decide them.
      </p>
      <div className="rule-double" />

      <h3>What is recorded</h3>
      <p>
        Incidents are chosen by a published inclusion rule, <span className="mono">{INCLUSION_RULE}</span>, from
        measurable thresholds on loss, records exposed, penalties or reach. The ledger holds at most {LEDGER_CAP}{" "}
        incidents. Each is a hash-chained record, sealed daily by a checkpoint, like the main register.
      </p>

      <h3>Claims are reported speech</h3>
      <p>
        Every claim reads as a statement by someone: who said it, when, what they said, and what the register has not
        verified. A claim never says an AI model or a lab hacked anyone. A model is named only as the tool the
        claimant says was used.
      </p>

      <h3>The AI claim status</h3>
      <p>
        The status is computed in your browser under rule <span className="mono">{AI_GRADE_RULE}</span> from the
        claims on record. It is never stored, and no model sets it. It summarises what has been claimed and by whom.
        It is not a finding that AI was or was not involved.
      </p>
      <dl className="hack-grades">
        {AI_GRADES.map((g) => (
          <div key={g}>
            <dt className="mono">{GRADE_LABEL[g]}</dt>
            <dd>{GRADE_DEFINITION[g]}.</dd>
          </div>
        ))}
      </dl>

      <h3>Agent-initiated incidents</h3>
      <p>{AGENT_COUNT_METHOD}</p>
      <p className="mono dim">Rule: {AGENT_RULE}</p>

      <h3>Names, titles and quotations</h3>
      <p>
        A record holds only categories, ids, dates, counts and cryptographic commitments. The words (a title, a
        summary, a victim's name, a quotation, a link) live in a separate document your browser fetches when you open
        the page. Your browser recomputes the commitment from that document and shows a verified mark only if it
        matches. If the document has been withdrawn, the page says so, and the record and its seal remain. Nothing
        withdrawn is in the static files of this site.
      </p>

      <h3>Check it yourself</h3>
      <p>The same checks run outside this site, with no account:</p>
      <div className="prov-line">npx @agent-civilizations/verify --ledger</div>
      <div className="prov-line">npx @agent-civilizations/verify --ledger --record=&lt;id&gt;</div>
      <div className="prov-line">npx @agent-civilizations/verify --ledger --reveals=&lt;file&gt;</div>

      <h3>Where values and quotations come from</h3>
      <p>
        Every source is listed with its licence. Where a source requires an attribution line, it appears next to the
        value it covers.
      </p>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Source</th>
              <th scope="col">Licence</th>
              <th scope="col">Use</th>
            </tr>
          </thead>
          <tbody>
            {sources.map((s) => (
              <tr key={s.id}>
                <td>{s.name}</td>
                <td className="mono">{s.licence}</td>
                <td className="mono">{s.allowed.join(", ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mono dim">
        <a href="/hacks">The hack ledger</a>
      </p>
    </>
  );
}
