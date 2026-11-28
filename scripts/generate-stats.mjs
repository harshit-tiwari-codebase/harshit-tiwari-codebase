// Generates assets/github-stats.svg, assets/languages.svg and assets/contributions.svg
// from REAL GitHub data. It never invents numbers: if no data source works,
// it exits with an error and leaves the existing SVGs untouched.
//
// Source order:
//   1. GraphQL API (needs a token; includes private contributions if the token is a PAT)
//   2. Public fallback: REST API (repos + languages) + the public contribution calendar page
import { writeFileSync, mkdirSync } from "node:fs";

const LOGIN = process.env.GH_LOGIN || "harshit-tiwari-codebase";
const OUT = process.env.OUT_DIR || "assets";
const TOKEN = process.env.GITHUB_TOKEN || "";
const UA = { "User-Agent": "profile-stats" };
const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const C = { bg: "#18181B", border: "#27272A", acc: "#8B5CF6", acc2: "#A78BFA", txt: "#FAFAFA", mut: "#A1A1AA" };
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const fmt = (n) => Number(n).toLocaleString("en-US");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const QUERY = `query($login:String!){
  user(login:$login){
    followers{ totalCount }
    repositories(first:100, ownerAffiliations:OWNER, isFork:false, privacy:PUBLIC){
      totalCount
      nodes{ stargazerCount languages(first:10, orderBy:{field:SIZE,direction:DESC}){ edges{ size node{ name } } } }
    }
    pullRequests{ totalCount }
    contributionsCollection{
      totalCommitContributions
      contributionCalendar{ totalContributions weeks{ contributionDays{ date contributionCount } } }
    }
  }
}`;

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers: { ...UA, Accept: "application/vnd.github+json", ...headers } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

// ---------- Source 1: GraphQL ----------
async function viaGraphQL() {
  if (!TOKEN) throw new Error("no token");
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { ...UA, Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: QUERY, variables: { login: LOGIN } }),
  });
  if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors) throw new Error("GraphQL errors: " + JSON.stringify(json.errors).slice(0, 300));
  if (!json.data?.user) throw new Error("GraphQL returned no user");
  const u = json.data.user;
  const nodes = u.repositories.nodes;
  return {
    source: "graphql",
    followers: u.followers.totalCount,
    repoCount: u.repositories.totalCount,
    stars: nodes.reduce((a, r) => a + r.stargazerCount, 0),
    prs: u.pullRequests.totalCount,
    commits: u.contributionsCollection.totalCommitContributions,
    total: u.contributionsCollection.contributionCalendar.totalContributions,
    days: u.contributionsCollection.contributionCalendar.weeks.flatMap((w) => w.contributionDays),
    langs: sumLangs(nodes.flatMap((r) => (r.languages?.edges || []).map((e) => [e.node.name, e.size]))),
  };
}

// ---------- Source 2: public data ----------
async function viaPublic() {
  const auth = TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {};
  const user = await getJson(`https://api.github.com/users/${LOGIN}`, auth);
  const repos = (await getJson(`https://api.github.com/users/${LOGIN}/repos?per_page=100&type=owner`, auth)).filter((r) => !r.fork);
  const pairs = [];
  for (const r of repos) {
    try {
      const l = await getJson(`https://api.github.com/repos/${LOGIN}/${r.name}/languages`, auth);
      pairs.push(...Object.entries(l));
    } catch (e) { console.warn("languages failed for", r.name, e.message); }
  }
  let prs = 0;
  try {
    const s = await getJson(`https://api.github.com/search/issues?q=author:${LOGIN}+type:pr&per_page=1`, auth);
    prs = s.total_count || 0;
  } catch (e) { console.warn("PR count failed:", e.message); }

  const html = await (await fetch(`https://github.com/users/${LOGIN}/contributions`, { headers: UA })).text();
  const days = parseCalendar(html);
  if (!days.length) throw new Error("could not parse contribution calendar");
  const total = days.reduce((a, d) => a + d.contributionCount, 0);
  return {
    source: "public",
    followers: user.followers,
    repoCount: repos.length,
    stars: repos.reduce((a, r) => a + r.stargazers_count, 0),
    prs,
    commits: null, // not available without GraphQL
    total,
    days,
    langs: sumLangs(pairs),
  };
}

function parseCalendar(html) {
  const counts = {};
  for (const m of html.matchAll(/<tool-tip[^>]*\sfor="([^"]+)"[^>]*>\s*([^<]*?)\s*<\/tool-tip>/g)) {
    const n = m[2].match(/^(\d[\d,]*)\s+contribution/);
    counts[m[1]] = n ? parseInt(n[1].replace(/,/g, ""), 10) : 0;
  }
  const days = [];
  for (const m of html.matchAll(/<td[^>]*data-date="(\d{4}-\d{2}-\d{2})"[^>]*id="([^"]+)"[^>]*>/g)) {
    days.push({ date: m[1], contributionCount: counts[m[2]] ?? 0 });
  }
  return days.sort((a, b) => a.date.localeCompare(b.date));
}

function sumLangs(pairs) {
  const t = {};
  for (const [n, s] of pairs) t[n] = (t[n] || 0) + s;
  return t;
}

async function load() {
  try { return await viaGraphQL(); }
  catch (e) { console.warn("GraphQL unavailable (" + e.message + "), using public data"); }
  return viaPublic(); // throws on failure -> job fails loudly, no fake numbers
}

// ---------- helpers ----------
const wrap = (w, h, title, desc, body) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-labelledby="t d">
<title id="t">${esc(title)}</title>
<desc id="d">${esc(desc)}</desc>
<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="10" fill="${C.bg}" stroke="${C.border}"/>
<g font-family="${SANS}">
${body}
</g>
</svg>
`;

function streaks(days) {
  let longest = 0, run = 0;
  for (const d of days) { run = d.contributionCount > 0 ? run + 1 : 0; longest = Math.max(longest, run); }
  let i = days.length - 1;
  if (days[i] && days[i].contributionCount === 0) i--; // today may not be committed yet
  let current = 0;
  while (i >= 0 && days[i].contributionCount > 0) { current++; i--; }
  return { current, longest };
}

const stamp = () => new Date().toISOString().slice(0, 10);

function statsSvg(d) {
  const { current, longest } = streaks(d.days);
  const plural = (n) => `${n} ${n === 1 ? "day" : "days"}`;
  const cells = [
    [fmt(d.total), "Contributions, last year"],
    [d.commits == null ? fmt(d.days.filter((x) => x.contributionCount > 0).length) : fmt(d.commits), d.commits == null ? "Active days, last year" : "Commits, last year"],
    [plural(current), "Current streak"],
    [plural(longest), "Longest streak"],
    [fmt(d.prs), "Pull requests"],
    [fmt(d.repoCount), "Public repositories"],
  ];
  const W = 880, cw = 280;
  let b = `<text x="32" y="44" font-size="16" font-weight="700" fill="${C.txt}">GitHub Activity Overview</text>
<text x="848" y="44" font-size="12" fill="${C.mut}" text-anchor="end">Live from GitHub · updated ${stamp()}</text>`;
  cells.forEach(([v, l], i) => {
    const x = 32 + (i % 3) * cw, y = 92 + Math.floor(i / 3) * 62;
    b += `\n<text x="${x}" y="${y}" font-size="22" font-weight="700" fill="${i === 2 || i === 3 ? C.acc2 : C.txt}">${esc(v)}</text><text x="${x}" y="${y + 20}" font-size="12.5" fill="${C.mut}">${esc(l)}</text>`;
  });
  return wrap(W, 195, "GitHub Activity Overview", cells.map(([v, l]) => `${l}: ${v}`).join(". "), b);
}

function languagesSvg(d) {
  const tot = d.langs;
  const sum = Object.values(tot).reduce((a, b) => a + b, 0) || 1;
  const list = Object.entries(tot).sort((a, b) => b[1] - a[1]);
  const top = list.slice(0, 6);
  const rest = list.slice(6).reduce((a, [, s]) => a + s, 0);
  if (rest) top.push(["Other", rest]);
  const shades = ["#8B5CF6", "#A78BFA", "#C4B5FD", "#6D28D9", "#71717A", "#52525B", "#3F3F46"];
  const W = 880, bx = 32, bw = 816;
  let b = `<text x="32" y="44" font-size="16" font-weight="700" fill="${C.txt}">Language Breakdown</text>
<text x="848" y="44" font-size="12" fill="${C.mut}" text-anchor="end">By bytes across public repositories · updated ${stamp()}</text>
<clipPath id="bar"><rect x="${bx}" y="64" width="${bw}" height="10" rx="5"/></clipPath><g clip-path="url(#bar)">`;
  let x = bx;
  top.forEach(([, s], i) => { const w = (s / sum) * bw; b += `<rect x="${x.toFixed(1)}" y="64" width="${w.toFixed(1)}" height="10" fill="${shades[i]}"/>`; x += w; });
  b += "</g>";
  top.forEach(([n, s], i) => {
    const col = i % 4, row = Math.floor(i / 4);
    const lx = 32 + col * 204, ly = 110 + row * 26;
    b += `\n<circle cx="${lx + 5}" cy="${ly - 4}" r="4" fill="${shades[i]}"/><text x="${lx + 18}" y="${ly}" font-size="12.5" fill="${C.txt}">${esc(n)} <tspan fill="${C.mut}">(${((s / sum) * 100).toFixed(1)}%)</tspan></text>`;
  });
  const H = 110 + Math.floor((top.length - 1) / 4) * 26 + 26;
  return wrap(W, H, "Language Breakdown", top.map(([n, s]) => `${n} ${((s / sum) * 100).toFixed(1)}%`).join(", "), b);
}

function contributionsSvg(d) {
  // rebuild week columns (Sun-first) from the flat day list
  const weeks = [];
  let cur = [];
  for (const day of d.days) {
    const dow = new Date(day.date + "T00:00:00Z").getUTCDay();
    if (dow === 0 && cur.length) { weeks.push(cur); cur = []; }
    cur.push({ ...day, dow });
  }
  if (cur.length) weeks.push(cur);

  const max = Math.max(1, ...d.days.map((x) => x.contributionCount));
  const level = (n) => (n === 0 ? 0 : Math.min(4, Math.ceil((n / max) * 4)));
  const fills = [C.border, "#8B5CF6", "#8B5CF6", "#8B5CF6", "#A78BFA"];
  const ops = [0.8, 0.35, 0.6, 0.85, 1];
  const step = 15, size = 11, gx = 60, gy = 80;
  let b = `<text x="32" y="44" font-size="16" font-weight="700" fill="${C.txt}">Annual Contribution Calendar</text>
<text x="848" y="44" font-size="12" fill="${C.mut}" text-anchor="end">${fmt(d.total)} contributions in the last year</text>`;
  [["Mon", 1], ["Wed", 3], ["Fri", 5]].forEach(([n, r]) => { b += `\n<text x="32" y="${gy + r * step + 9}" font-size="10.5" fill="${C.mut}">${n}</text>`; });
  let lastMonth = -1;
  weeks.forEach((w, wi) => {
    const m = new Date(w[0].date + "T00:00:00Z").getUTCMonth();
    if (m !== lastMonth && wi < weeks.length - 2) {
      b += `\n<text x="${gx + wi * step}" y="${gy - 10}" font-size="10.5" fill="${C.mut}">${MONTHS[m]}</text>`;
      lastMonth = m;
    }
    w.forEach((day) => {
      const l = level(day.contributionCount);
      b += `\n<rect x="${gx + wi * step}" y="${gy + day.dow * step}" width="${size}" height="${size}" rx="2.5" fill="${fills[l]}" fill-opacity="${ops[l]}"><title>${esc(day.date)}: ${day.contributionCount}</title></rect>`;
    });
  });
  const ly = gy + 7 * step + 16;
  b += `\n<text x="${848 - 5 * 16 - 60}" y="${ly + 8}" font-size="10.5" fill="${C.mut}">Less</text>`;
  for (let l = 0; l < 5; l++) b += `<rect x="${848 - 5 * 16 - 28 + l * 16}" y="${ly}" width="11" height="11" rx="2.5" fill="${fills[l]}" fill-opacity="${ops[l]}"/>`;
  b += `<text x="848" y="${ly + 8}" font-size="10.5" fill="${C.mut}" text-anchor="end">More</text>`;
  return wrap(880, ly + 26, "Annual Contribution Calendar", `${d.total} contributions in the last year.`, b);
}

const data = await load();
console.log(`source=${data.source} total=${data.total} repos=${data.repoCount} prs=${data.prs} langs=${Object.keys(data.langs).join(",")}`);
mkdirSync(OUT, { recursive: true });
writeFileSync(`${OUT}/github-stats.svg`, statsSvg(data));
writeFileSync(`${OUT}/languages.svg`, languagesSvg(data));
writeFileSync(`${OUT}/contributions.svg`, contributionsSvg(data));
console.log("Generated stats SVGs in", OUT);
