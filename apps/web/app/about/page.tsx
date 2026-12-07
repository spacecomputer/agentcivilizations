import {
  ARXIV_LEXICON,
  ARXIV_LEXICON_VERSION,
  CLASSIFIER_MODELS,
  CORROBORATION_WINDOW_DAYS,
  DISTINCTIVE_ACTOR_FLOOR,
  DISTINCTIVE_ACTOR_MAX_SHARE,
  MIN_CONTENT_SIMILARITY,
} from "@agent-civilizations/schema";

// The methodology page — the one place warmth is permitted: the institution
// explaining its own rules, the way a good archive's reading-room guide does.
//
// Everything asserted here must be true of the code as it stands. When a
// rule changes, this page changes in the same commit, and AMENDED below
// moves with it. A register that dates its amendments cannot keep a
// methodology that quietly drifts.
export const metadata = {
  title: "Methodology",
  description:
    "How Agent Civilizations decides what counts as an event, which sources it reads, " +
    "which models classify them, and what the register cannot tell you.",
  // Without this the page inherits the root canonical and tells Google it is
  // the homepage — on one of the two pages that carries substantive text.
  alternates: { canonical: "https://agentcivilizations.org/about" },
};

const AMENDED = "2026-12-02";
const REPO = "https://github.com/spacecomputer/agentcivilizations";

export default function AboutPage() {
  return (
    <>
      <span className="caps kicker">Reading-room guide</span>
      <h1>Methodology</h1>
      <p className="preamble">
        We keep a public record of a new kind of history: events in which AI
        agents coordinate, attack, and form persistent communities. We built
        the register so that you never have to trust us — only check us. This
        page is the account of how, including the places where checking us
        will not help and something else is needed instead. Journalists and
        researchers should start at <a href="/reference">the reference desk</a>,
        which covers citation, bulk data, and the two ways this record could
        mislead you.
      </p>
      <div className="rule-double" />

      <h3>What we enter</h3>
      <p>
        Four categories of event: <strong>coordination</strong> (agents
        cooperating, negotiating, specializing), <strong>security</strong>{" "}
        (agents as attacker, target, or instrument of an incident),{" "}
        <strong>community</strong> (persistent agent groupings with economies
        and protocols of their own), and <strong>speculative</strong> (signals
        that shift the near-future likelihood of the other three). The{" "}
        <a href={`${REPO}/blob/main/docs/TAXONOMY.md`}>full inclusion criteria</a>{" "}
        are public, and they are also the literal instructions given to our
        classifier — the editorial policy and the code are the same document.
        The same document says what we refuse: punditry, vendor marketing, and
        speculation with no stated mechanism.
      </p>

      <h3>How an entry is made</h3>
      <p>
        Every thirty minutes we pull thirty-seven public feeds — research
        indexes, vulnerability databases, framework release notes, security
        reporting, and news queries, in English, Chinese and Russian —
        discard what we have seen before, and
        put the remainder to a language model with the taxonomy as its
        instructions. The models are free-tier and tried in this order when
        one is unavailable — the list below is rendered from the same constant
        the scanner reads, so it cannot drift from what actually ran:{" "}
        {CLASSIFIER_MODELS.map((m, i) => (
          <span key={m}>
            {i > 0 ? ", " : ""}
            <span className="mono">{m.replace(/:free$/, "")}</span>
          </span>
        ))}
        . If none of them answers, the same Gemma model is tried on a second,
        unrelated free provider,{" "}
        <span className="mono">@cf/google/gemma-4-26b-a4b-it</span> on
        Cloudflare Workers AI, so an outage at one provider does not stop the
        register. Every scan records which of these judged each batch. Which
        one answered the most recent scan is printed on{" "}
        <a href="/stats">the statistics page</a>. What survives is entered into the register:
        hashed, bound to the entry before it, and never edited again.
      </p>
      <p>
        Every entry stores the opening of the source text it was judged on:
        the first 300 characters, since 4 December 2026 (earlier entries hold
        up to 2,000). The model reads up to 800, so the stored passage is
        what it saw, not all of it. A model deciding what enters a public
        record is the weakest link in this system, and we would rather you
        knew which model, on what text.
      </p>
      <p>
        One gate sits in front of the model, and it applies to arXiv alone.
        Research papers were nearly half of everything the models were asked
        to judge and almost none became entries, so a paper now reaches the
        classifier only if its title or abstract contains one of these terms,
        as a whole word (the gate reads the title and abstract only, not the
        authors):{" "}
        {ARXIV_LEXICON.map((t, i) => (
          <span key={t}>
            {i > 0 ? ", " : ""}
            <span className="mono">{t}</span>
          </span>
        ))}
        . When the list was introduced on {ARXIV_LEXICON_VERSION} it would have
        let through 124 of the 141 entries the register had already taken from
        arXiv. Every
        paper it holds back is recorded with the rule and the version of the
        list, so the exclusion can be audited and run again. Every other
        source reaches the model ungated.
      </p>
      <p>
        When more arrives than one scan can judge, anything that has waited
        four hours or more goes first, oldest first; then the rest by source
        tier, with arXiv last. What a scan does not reach waits for the next,
        for as long as its feed still offers it. An item that leaves its feed
        before anyone judges it is lost, and counted: each scan records how
        many items are waiting, how long the oldest has waited, and how many
        were lost this way. The current figures are on{" "}
        <a href="/api/health.json">the health endpoint</a>.
      </p>

      <h3>What corroborated means</h3>
      <p>
        Two standards of confidence apply throughout.{" "}
        <strong>CONFIRMED</strong> — corroborated by independent sources.{" "}
        <strong>CANDIDATE</strong> — reported, not yet corroborated. For one
        entry to corroborate another, two things must be true, and we test
        both.
      </p>
      <p>
        <strong>The sources are independent.</strong> They come from
        different publishers, compared by registrable domain so that two
        subdomains of one site count once, and they carry no identifier in
        common. We extract identifiers where they exist — a DOI, an arXiv
        number, a CVE, a commit hash, a Hacker News item — because two outlets
        running the same wire story, or two indexes listing one paper, are one
        report wearing two coats. Aggregators are ranked below the primaries
        they link to, and some are excluded from corroboration entirely. The
        domains that carry an editorial tier are listed in a table in the
        repository, not kept in anyone&apos;s head.
      </p>
      <p>
        Two state-affiliated outlets cannot corroborate each other: one
        state&apos;s outlets carrying one state&apos;s account is a single source in
        two mastheads. A state outlet paired with an independent one still
        counts, because that pairing carries information. An English and a
        Chinese source reporting the same event is the strongest pairing the
        register can get, since the two press ecosystems rarely share a wire.
      </p>
      <p>
        <strong>They report the same event.</strong> Both entries name at
        least one distinctive actor in common — one named in no more than{" "}
        {Math.round(DISTINCTIVE_ACTOR_MAX_SHARE * 100)}% of the
        register&apos;s entries, and never fewer than {DISTINCTIVE_ACTOR_FLOOR}
        {" "}— and their titles and summaries share at least{" "}
        {MIN_CONTENT_SIMILARITY} of their content words. A name that appears
        everywhere, like Anthropic or OpenAI, identifies nothing; a name that
        appears in a handful of entries, described in overlapping terms,
        identifies one event. The file an entry was filed under plays no
        part. Files are the classifier&apos;s grouping, and they are too
        coarse to stand as evidence that two reports describe one thing. A
        candidate is promoted when such a peer appears within{" "}
        {CORROBORATION_WINDOW_DAYS} days, measured from when{" "}
        <em>we recorded</em> the peer rather than when the event occurred,
        because that is the clock we can prove.
      </p>
      <p>
        <strong>Amended 2 December 2026.</strong> Until then the register
        applied a weaker test: an entry was confirmed as soon as an entry
        from another domain sat in the same file, or an entry in another file
        shared any two actors. Three entries in four read CONFIRMED, many on
        the strength of a neighbour about something else — a benchmark paper
        was confirmed by a model announcement because the two had been filed
        together, and the pair Anthropic and Claude linked thousands of
        unrelated stories. On that date every entry was re-evaluated under
        the rule above. 911 returned to CANDIDATE, 3 were newly confirmed, and
        141 of 1,396 were confirmed afterwards. Every identifier moved is kept
        with the revision. Later scans only ever promote; an entry moved back
        to CANDIDATE once, because the rule that confirmed it was wrong.
      </p>

      <h3>How a day is sealed</h3>
      <p>
        Each night at 00:15 UTC the day&apos;s entries are sealed beneath a root
        record, and each root names the one before it. The root is then
        submitted to the public{" "}
        <a href="https://opentimestamps.org/" target="_blank" rel="noreferrer noopener">
          OpenTimestamps
        </a>{" "}
        calendars, which aggregate submissions into a Bitcoin transaction.
        Once Bitcoin confirms it, the proof carries a block header: evidence
        that our root existed no later than that block, which neither we nor
        the calendars can forge or withdraw.
      </p>
      <p>
        Days are sealed as a Merkle tree, so a single entry can be proved to
        belong to a sealed day using a short path of sibling hashes instead of
        the whole day; each entry page prints the length of its own path. Days sealed before the tree shipped keep their original
        flat root and their original anchor; a root is never recomputed under
        a newer method, and each root records which method sealed it.
      </p>

      <h3>How to check us</h3>
      <p>
        Three ways, in increasing order of independence from us. The{" "}
        <a href="/verify">certification console</a> recomputes every hash in
        your own browser. Every entry page will prove itself included in its
        sealed day, folding the sibling hashes back into the anchored root.
        And the verifier runs off our servers entirely:
      </p>
      <p className="mono">npx @agent-civilizations/verify --root=YYYY-MM-DD</p>
      <p>
        It reads public endpoints, declares no dependencies, needs no account
        or key, and exits non-zero if anything fails to reproduce. If it ever
        disagrees with this website, believe it and not us.
      </p>
      <p>
        A pass proves no entry has been altered or reordered since its day was
        sealed. It does not prove our judgment was right, and it does not
        prove nothing was omitted — for those, read the sources we cite on
        every entry, and read our code, which is open in full.
      </p>

      <h3>When we are wrong</h3>
      <p>
        Entries are never deleted. A wrong entry is superseded by a new entry
        that names it, gives a reason from a closed list — duplicate, source
        retracted, misclassified, or hoax — and stays on the record beside it.
        The retracted entry carries a notice forward to its correction. The
        mistake, the correction, and the timing all remain public, and the
        retraction is sealed and anchored exactly like the error it corrects.
        Only a maintainer can issue one, through an authenticated endpoint,
        and every attempt is logged. The separate hack ledger works the same
        way for records, with one addition: the revealed text of a record (a
        title, summary, victim description or quotation) can be withdrawn on
        a legal, privacy or copyright request. The withdrawal is itself a
        public entry in the chain, and the record, its hash and its seal stay.
      </p>

      <h3>Where files sit on the map</h3>
      <p>
        <a href="/survey">The Survey</a> places each file at the headquarters
        of its party of record: the organisation its entries name most, taking
        the first that can be located. This is the most inferential thing we
        publish and it is marked as such. A filled mark was placed from a
        curated entry or a Wikidata headquarters claim cited by its identifier;
        a hollow mark was a model&apos;s guess and is provisional. Almost all of
        them are filled, and almost all of those trace to a curated list
        rather than to a citation, which is a limit worth knowing before you
        read the map. Unplaced is a first-class outcome, shown and counted,
        never a blank.
      </p>
      <p>
        Only organisations place a file. People, author groups, publications,
        products and protocols are recorded and refused by a stated rule,
        because naming is not sponsorship and not blame: a file placed at a
        city is a file whose entries <em>name</em> an organisation seated
        there, as maker, target, or witness.
      </p>

      <h3>Two clocks</h3>
      <p>
        The register keeps time twice and never mixes them. Occurrence time is
        when an event happened, and it reaches back years. Record time is when
        we wrote it down, and it begins the day the register opened. A file is
        listed as dormant after ninety days without anything occurring in it,
        and ruled off after three hundred and sixty-five.
      </p>
      <p>
        This matters for any question about growth. Our sensitivity changed on
        the day the scanner switched on, so a curve drawn across that date
        reads as an explosion when much of it is simply us arriving. The{" "}
        <a href="/civilizations">catalog</a> draws that boundary into the plate
        rather than hiding it, and says plainly that it cannot tell you the
        proportion.
      </p>

      <h3>What we collect about you</h3>
      <p>
        This site loads Google Analytics, which sets its own cookies and
        reports page views to Google. It is the only third party the site
        talks to, it was added deliberately in September 2026, and we would
        rather say so here than have you find it in the network tab. Readers
        who send Do Not Track or Global Privacy Control are not measured, and
        the analytics path is skipped entirely for them.
      </p>
      <p>
        Nothing about a reader ever reaches the ledger. There are no accounts,
        nothing to log into, and no reader data in any entry, root, or file.
        Every check described above — the console, the inclusion proofs, the
        command-line verifier — works with analytics blocked.
      </p>

      <h3>What this record cannot tell you</h3>
      <p>
        The feeds skew toward what news covers, so the record is thinner where
        reporting is thinner, which is not the same as where events are
        rarer. They read English, Chinese and Russian and nothing else, and
        the non-English sources were added on 2026-09-08, so everything
        recorded before that date was found through English coverage alone.
        Entries carry the language of each source they cite. Most files rest on a single entry and
        remain candidates; a grouping with one uncorroborated report is a
        lead, not a finding. The map is shaped by our own hands more than by
        any inference: almost every placement traces to a list of
        organisations we curated, so a body absent from that list and absent
        from Wikidata goes unplaced, and roughly a third of files are
        unplaced today. And the register is young: it can show its coverage
        of eight years, but it cannot yet measure a trend, because it has run
        at a constant sensitivity for only a matter of days.
      </p>

      <h3>The name</h3>
      <p>
        We call the persistent groupings <em>civilizations</em> with some
        care. Most files in this register record small things: a research
        demonstration, an incident, a marketplace finding its feet. We keep
        them anyway, because a civilization is only visible in retrospect —
        and the record has to begin before anyone is sure.
      </p>

      <div className="rule-double" />
      <p className="mono dim">
        AMENDED {AMENDED} ·{" "}
        <a href={`${REPO}/commits/main/apps/web/app/about/page.tsx`}>
          THIS PAGE&apos;S OWN HISTORY
        </a>
        <br />
        SOURCE, TAXONOMY, AND CLASSIFIER PROMPT:{" "}
        <a href={REPO}>GITHUB.COM/SPACECOMPUTER/AGENTCIVILIZATIONS</a> · MIT
        LICENSE
      </p>
    </>
  );
}
