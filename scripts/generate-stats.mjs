import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LOGIN = process.env.GH_LOGIN || "harshit-tiwari-codebase";
const OUT = process.env.OUT_DIR || "assets";
const TOKEN = process.env.GITHUB_TOKEN || "";
const UA = { "User-Agent": "github-profile-stats", "Accept-Language": "en-US" };
const COLORS = {
  bg: "#09090B",
  panel: "#18181B",
  border: "#27272A",
  accent: "#8B5CF6",
  accentLight: "#A78BFA",
  text: "#FAFAFA",
  muted: "#A1A1AA",
  palette: ["#8B5CF6", "#A78BFA", "#C4B5FD", "#7C3AED", "#6D28D9", "#52525B", "#3F3F46"],
};
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
const number = (value) => Number(value).toLocaleString("en-US");
const escape = (value) => String(value)
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&apos;");
const updated = () => new Date().toISOString().slice(0, 10);

const GRAPHQL_QUERY = `query($login:String!,$after:String){
  user(login:$login){
    followers{totalCount}
    contributionsCollection{
      totalCommitContributions
      totalPullRequestContributions
      totalPullRequestReviewContributions
      totalIssueContributions
      pullRequestContributionsByRepository(maxRepositories:100){
        repository{nameWithOwner isPrivate stargazerCount owner{login} primaryLanguage{name}}
        contributions{totalCount}
      }
      issueContributionsByRepository(maxRepositories:100){
        repository{nameWithOwner isPrivate stargazerCount owner{login} primaryLanguage{name}}
        contributions{totalCount}
      }
      commitContributionsByRepository(maxRepositories:100){
        repository{nameWithOwner isPrivate stargazerCount owner{login} primaryLanguage{name}}
        contributions{totalCount}
      }
      contributionCalendar{
        totalContributions
        weeks{contributionDays{date contributionCount}}
      }
    }
    repositories(first:50,after:$after,ownerAffiliations:[OWNER,COLLABORATOR],isFork:false){
      totalCount
      pageInfo{hasNextPage endCursor}
      nodes{
        stargazerCount
        languages(first:100,orderBy:{field:SIZE,direction:DESC}){
          edges{size node{name}}
          pageInfo{hasNextPage}
        }
      }
    }
  }
}`;

async function requestJson(url, headers = {}) {
  const response = await fetch(url, {
    headers: {
      ...UA,
      Accept: "application/vnd.github+json",
      ...headers,
    },
  });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.json();
}

async function requestGraphQL(after) {
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      ...UA,
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: GRAPHQL_QUERY,
      variables: { login: LOGIN, after },
    }),
  });
  if (!response.ok) throw new Error(`GraphQL returned HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.errors?.length) {
    throw new Error(`GraphQL errors: ${JSON.stringify(payload.errors).slice(0, 400)}`);
  }
  if (!payload.data?.user) throw new Error("GraphQL returned no user data");
  return payload.data.user;
}

function addLanguages(target, pairs) {
  for (const [name, bytes] of pairs) {
    target[name] = (target[name] || 0) + bytes;
  }
}

function mergeExternalRepoContributions(target, entries, field) {
  const loginLower = LOGIN.toLowerCase();
  for (const entry of entries || []) {
    const repo = entry.repository;
    if (!repo || repo.isPrivate || repo.owner?.login?.toLowerCase() === loginLower) continue;
    const key = repo.nameWithOwner;
    if (!target.has(key)) {
      target.set(key, {
        name: key,
        stars: repo.stargazerCount || 0,
        language: repo.primaryLanguage?.name || "",
        prs: 0,
        issues: 0,
        commits: 0,
      });
    }
    target.get(key)[field] += entry.contributions?.totalCount || 0;
  }
}

async function fromGraphQL() {
  let after = null;
  let userData;
  const repos = [];

  do {
    const user = await requestGraphQL(after);
    userData = userData || user;
    repos.push(...user.repositories.nodes);

    for (const repo of user.repositories.nodes) {
      if (repo.languages.pageInfo.hasNextPage) {
        throw new Error("A repository has more than 100 reported languages");
      }
    }

    const page = user.repositories.pageInfo;
    after = page.hasNextPage ? page.endCursor : null;
  } while (after);

  if (!userData) throw new Error("GraphQL returned no repository data");
  const langs = {};
  for (const repo of repos) {
    addLanguages(langs, repo.languages.edges.map(({ node, size }) => [node.name, size]));
  }

  const cc = userData.contributionsCollection;
  const calendar = cc.contributionCalendar;
  const externalMap = new Map();
  mergeExternalRepoContributions(externalMap, cc.pullRequestContributionsByRepository, "prs");
  mergeExternalRepoContributions(externalMap, cc.issueContributionsByRepository, "issues");
  mergeExternalRepoContributions(externalMap, cc.commitContributionsByRepository, "commits");

  const externalRepos = [...externalMap.values()].sort(
    (a, b) => (b.prs + b.issues + b.commits) - (a.prs + a.issues + a.commits) || b.stars - a.stars,
  );

  return {
    source: "GraphQL",
    followers: userData.followers.totalCount,
    repoCount: userData.repositories.totalCount,
    stars: repos.reduce((total, repo) => total + repo.stargazerCount, 0),
    total: calendar.totalContributions,
    totalPrs: cc.totalPullRequestContributions || 0,
    totalReviews: cc.totalPullRequestReviewContributions || 0,
    totalIssues: cc.totalIssueContributions || 0,
    externalPrs: externalRepos.reduce((sum, r) => sum + r.prs, 0),
    externalIssues: externalRepos.reduce((sum, r) => sum + r.issues, 0),
    externalCommits: externalRepos.reduce((sum, r) => sum + r.commits, 0),
    externalRepos,
    days: calendar.weeks.flatMap((week) => week.contributionDays),
    langs,
  };
}

async function fetchAllOwnedPublicRepos(headers) {
  const repos = [];
  for (let page = 1; ; page += 1) {
    const batch = await requestJson(
      `https://api.github.com/users/${LOGIN}/repos?type=owner&visibility=public&per_page=100&page=${page}`,
      headers,
    );
    if (!Array.isArray(batch)) throw new Error("GitHub returned an invalid repository list");
    repos.push(...batch.filter((repo) => !repo.fork));
    if (batch.length < 100) return repos;
  }
}

function parseContributionCalendar(html) {
  const heading = html.match(
    /<h2\b[^>]*id="js-contribution-activity-description"[^>]*>([\s\S]*?)<\/h2>/i,
  );
  const headingText = heading?.[1].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  const headingCount = headingText?.match(/([\d,]+)\s+contributions?/i);
  if (!headingCount) throw new Error("Could not read the public contribution total");
  const total = Number(headingCount[1].replace(/,/g, ""));

  const tooltipCounts = new Map();
  for (const match of html.matchAll(/<tool-tip\b([^>]*)>([\s\S]*?)<\/tool-tip>/gi)) {
    const target = match[1].match(/\bfor="([^"]+)"/i)?.[1];
    if (!target) continue;
    const text = match[2].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    const count = text.match(/^([\d,]+)\s+contributions?/i);
    tooltipCounts.set(target, count ? Number(count[1].replace(/,/g, "")) : 0);
  }

  const days = [];
  for (const match of html.matchAll(/<td\b([^>]*)>/gi)) {
    const attrs = match[1];
    const date = attrs.match(/\bdata-date="(\d{4}-\d{2}-\d{2})"/i)?.[1];
    if (!date) continue;
    const id = attrs.match(/\bid="([^"]+)"/i)?.[1];
    if (!id || !tooltipCounts.has(id)) {
      throw new Error(`Could not read the public contribution count for ${date}`);
    }
    days.push({ date, contributionCount: tooltipCounts.get(id) });
  }

  days.sort((a, b) => a.date.localeCompare(b.date));
  if (days.length === 0) throw new Error("The public contribution calendar contained no days");
  const dailyTotal = days.reduce((sum, day) => sum + day.contributionCount, 0);
  if (dailyTotal !== total) {
    throw new Error(`Public calendar total mismatch: heading=${total}, daily=${dailyTotal}`);
  }
  return { total, days };
}

function mergeSearchItems(target, items, field) {
  for (const item of items || []) {
    const repoName = item.repository_url?.replace("https://api.github.com/repos/", "");
    if (!repoName) continue;
    if (!target.has(repoName)) {
      target.set(repoName, { name: repoName, stars: 0, language: "", prs: 0, issues: 0, commits: 0 });
    }
    target.get(repoName)[field] += 1;
  }
}

async function fetchPublicOpenSourceStats(headers) {
  try {
    const [extPrs, extIssues, allPrs, allIssues] = await Promise.all([
      requestJson(`https://api.github.com/search/issues?q=author:${LOGIN}+type:pr+-user:${LOGIN}&per_page=100`, headers),
      requestJson(`https://api.github.com/search/issues?q=author:${LOGIN}+type:issue+-user:${LOGIN}&per_page=100`, headers),
      requestJson(`https://api.github.com/search/issues?q=author:${LOGIN}+type:pr&per_page=1`, headers),
      requestJson(`https://api.github.com/search/issues?q=author:${LOGIN}+type:issue&per_page=1`, headers),
    ]);
    const externalMap = new Map();
    mergeSearchItems(externalMap, extPrs.items, "prs");
    mergeSearchItems(externalMap, extIssues.items, "issues");
    const externalRepos = [...externalMap.values()].sort(
      (a, b) => (b.prs + b.issues) - (a.prs + a.issues),
    );
    return {
      totalPrs: allPrs.total_count || 0,
      totalReviews: 0,
      totalIssues: allIssues.total_count || 0,
      externalPrs: extPrs.total_count || 0,
      externalIssues: extIssues.total_count || 0,
      externalCommits: 0,
      externalRepos,
    };
  } catch (error) {
    console.warn(`Open-source search fallback unavailable (${error.message}).`);
    return {
      totalPrs: 0,
      totalReviews: 0,
      totalIssues: 0,
      externalPrs: 0,
      externalIssues: 0,
      externalCommits: 0,
      externalRepos: [],
    };
  }
}

async function fromPublicApis() {
  const headers = TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {};
  const [user, repos, openSource] = await Promise.all([
    requestJson(`https://api.github.com/users/${LOGIN}`, headers),
    fetchAllOwnedPublicRepos(headers),
    fetchPublicOpenSourceStats(headers),
  ]);
  const langs = {};

  for (const repo of repos) {
    const repoLanguages = await requestJson(
      `https://api.github.com/repos/${LOGIN}/${repo.name}/languages`,
      headers,
    );
    addLanguages(langs, Object.entries(repoLanguages));
  }

  const response = await fetch(`https://github.com/users/${LOGIN}/contributions`, {
    headers: { ...UA, Accept: "text/html" },
  });
  if (!response.ok) {
    throw new Error(`Public contribution page returned HTTP ${response.status}`);
  }
  const calendar = parseContributionCalendar(await response.text());

  return {
    source: "public REST + contributions page",
    followers: user.followers,
    repoCount: repos.length,
    stars: repos.reduce((sum, repo) => sum + repo.stargazers_count, 0),
    total: calendar.total,
    ...openSource,
    days: calendar.days,
    langs,
  };
}

async function loadStats() {
  if (TOKEN) {
    try {
      return await fromGraphQL();
    } catch (error) {
      console.warn(`GraphQL unavailable (${error.message}); trying public sources.`);
    }
  }
  return fromPublicApis();
}

function svgDocument(width, height, title, description, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title description">
  <title id="title">${escape(title)}</title>
  <desc id="description">${escape(description)}</desc>
  <rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="18" fill="${COLORS.panel}" stroke="${COLORS.border}" stroke-width="2"/>
  <g font-family="${FONT}">${body}</g>
</svg>
`;
}

function heading(title, date, width) {
  return `<text x="32" y="42" fill="${COLORS.text}" font-size="19" font-weight="700">${escape(title)}</text>
  <text x="${width - 32}" y="42" fill="${COLORS.muted}" font-size="12" text-anchor="end">updated ${date}</text>`;
}

function overviewSvg(data, date) {
  const metrics = [
    ["Public repositories", data.repoCount],
    ["Stars on owned public repos", data.stars],
    ["Followers", data.followers],
    ["Contributions · last year", data.total],
    ["Pull requests", data.totalPrs || 0],
    ["Issues & PR reviews", (data.totalIssues || 0) + (data.totalReviews || 0)],
  ];
  const cardWidth = 300;
  const gap = 18;
  const body = [
    heading("GitHub overview", date, 1000),
    ...metrics.map(([label, value], index) => {
      const col = index % 3;
      const row = Math.floor(index / 3);
      const x = 32 + col * (cardWidth + gap);
      const y = 102 + row * 76;
      return `<rect x="${x}" y="${y - 31}" width="${cardWidth}" height="58" rx="12" fill="${COLORS.bg}" stroke="${COLORS.border}"/>
  <text x="${x + 18}" y="${y - 3}" fill="${COLORS.text}" font-size="23" font-weight="700">${number(value)}</text>
  <text x="${x + 18}" y="${y + 17}" fill="${COLORS.muted}" font-size="12">${escape(label)}</text>`;
    }),
  ].join("\n");
  return svgDocument(
    1000,
    238,
    "GitHub overview",
    metrics.map(([label, value]) => `${label}: ${number(value)}`).join(". "),
    body,
  );
}

function openSourceSvg(data, date) {
  const summary = [
    ["External PRs", data.externalPrs || 0],
    ["External issues", data.externalIssues || 0],
    ["PR reviews", data.totalReviews || 0],
    ["External repos", (data.externalRepos || []).length],
  ];
  const cardWidth = 220;
  const gap = 18;
  let body = heading("Open-source contributions", date, 1000);

  summary.forEach(([label, value], index) => {
    const x = 32 + index * (cardWidth + gap);
    const y = 102;
    body += `\n<rect x="${x}" y="${y - 31}" width="${cardWidth}" height="58" rx="12" fill="${COLORS.bg}" stroke="${COLORS.border}"/>
  <text x="${x + 18}" y="${y - 3}" fill="${COLORS.accentLight}" font-size="23" font-weight="700">${number(value)}</text>
  <text x="${x + 18}" y="${y + 17}" fill="${COLORS.muted}" font-size="12">${escape(label)}</text>`;
  });

  const repos = (data.externalRepos || []).slice(0, 6);
  let height = 186;
  if (repos.length > 0) {
    const repoRows = Math.ceil(repos.length / 2);
    height = 166 + repoRows * 62;
    body += `\n  <text x="32" y="156" fill="${COLORS.muted}" font-size="12" font-weight="600">External repositories contributed to</text>`;
    repos.forEach((repo, index) => {
      const col = index % 2;
      const row = Math.floor(index / 2);
      const x = 32 + col * 477;
      const y = 170 + row * 62;
      const parts = [];
      if (repo.prs) parts.push(`${number(repo.prs)} PR${repo.prs === 1 ? "" : "s"}`);
      if (repo.issues) parts.push(`${number(repo.issues)} issue${repo.issues === 1 ? "" : "s"}`);
      if (repo.commits) parts.push(`${number(repo.commits)} commit${repo.commits === 1 ? "" : "s"}`);
      const detail = parts.join(" · ") || "Contributor";
      body += `\n<rect x="${x}" y="${y}" width="459" height="50" rx="10" fill="${COLORS.bg}" stroke="${COLORS.border}"/>
  <circle cx="${x + 18}" cy="${y + 25}" r="4" fill="${COLORS.accent}"/>
  <text x="${x + 32}" y="${y + 21}" fill="${COLORS.text}" font-size="13" font-weight="600">${escape(repo.name)}</text>
  <text x="${x + 32}" y="${y + 39}" fill="${COLORS.muted}" font-size="11">${escape(detail)}</text>`;
    });
  } else {
    body += `\n  <text x="32" y="162" fill="${COLORS.muted}" font-size="12">External PRs, issues, and repository contributions appear here automatically when recorded.</text>`;
  }

  return svgDocument(
    1000,
    height,
    "Open-source contributions",
    summary.map(([label, value]) => `${label}: ${number(value)}`).join(". "),
    body,
  );
}

function languagesSvg(data, date) {
  const entries = Object.entries(data.langs).sort((a, b) => b[1] - a[1]);
  const totalBytes = entries.reduce((sum, [, bytes]) => sum + bytes, 0);
  const shown = entries.slice(0, 8);
  const remaining = entries.slice(8).reduce((sum, [, bytes]) => sum + bytes, 0);
  if (remaining > 0) shown.push(["Other", remaining]);

  let body = heading("Languages across public repositories", date, 1000);
  if (totalBytes === 0) {
    body += `<text x="32" y="100" fill="${COLORS.muted}" font-size="15">No language bytes were reported by GitHub.</text>`;
    return svgDocument(1000, 132, "Language breakdown", "No language bytes were reported by GitHub.", body);
  }

  const barX = 32;
  const barY = 62;
  const barWidth = 936;
  let offset = 0;
  shown.forEach(([name, bytes], index) => {
    const segmentWidth = (bytes / totalBytes) * barWidth;
    body += `<rect x="${(barX + offset).toFixed(2)}" y="${barY}" width="${segmentWidth.toFixed(2)}" height="12" fill="${COLORS.palette[index % COLORS.palette.length]}"/>`;
    offset += segmentWidth;
  });
  shown.forEach(([name, bytes], index) => {
    const column = index % 3;
    const row = Math.floor(index / 3);
    const x = 36 + column * 314;
    const y = 112 + row * 31;
    const percent = ((bytes / totalBytes) * 100).toFixed(1);
    body += `<circle cx="${x}" cy="${y - 4}" r="5" fill="${COLORS.palette[index % COLORS.palette.length]}"/>
  <text x="${x + 14}" y="${y}" fill="${COLORS.text}" font-size="13">${escape(name)}</text>
  <text x="${x + 286}" y="${y}" fill="${COLORS.muted}" font-size="12" text-anchor="end">${percent}%</text>`;
  });

  const height = 130 + Math.ceil(shown.length / 3) * 31;
  return svgDocument(
    1000,
    height,
    "Language breakdown",
    shown.map(([name, bytes]) => `${name}: ${((bytes / totalBytes) * 100).toFixed(1)}%`).join(". "),
    body,
  );
}

function contributionsSvg(data, date) {
  const weeks = [];
  let week = [];
  for (const day of data.days) {
    const weekday = new Date(`${day.date}T00:00:00Z`).getUTCDay();
    if (weekday === 0 && week.length) {
      weeks.push(week);
      week = [];
    }
    week.push({ ...day, weekday });
  }
  if (week.length) weeks.push(week);

  const step = 16;
  const cell = 12;
  const gridX = 70;
  const gridY = 86;
  const max = Math.max(...data.days.map((day) => day.contributionCount));
  const fills = [COLORS.border, "#5B21B6", "#7C3AED", COLORS.accent, COLORS.accentLight];
  const opacities = [0.85, 0.75, 0.85, 0.95, 1];
  let body = `${heading("Contribution calendar · last year", date, 1000)}
  <text x="32" y="66" fill="${COLORS.muted}" font-size="12">${number(data.total)} contributions</text>`;
  [["Mon", 1], ["Wed", 3], ["Fri", 5]].forEach(([label, row]) => {
    body += `<text x="32" y="${gridY + row * step + 9}" fill="${COLORS.muted}" font-size="10">${label}</text>`;
  });

  let lastMonth = -1;
  weeks.forEach((days, index) => {
    const month = new Date(`${days[0].date}T00:00:00Z`).getUTCMonth();
    if (month !== lastMonth && index < weeks.length - 1) {
      body += `<text x="${gridX + index * step}" y="${gridY - 12}" fill="${COLORS.muted}" font-size="10">${new Date(Date.UTC(2020, month, 1)).toLocaleString("en-US", { month: "short", timeZone: "UTC" })}</text>`;
      lastMonth = month;
    }
    for (const day of days) {
      const level = day.contributionCount === 0 || max === 0
        ? 0
        : Math.min(4, Math.ceil((day.contributionCount / max) * 4));
      body += `<rect x="${gridX + index * step}" y="${gridY + day.weekday * step}" width="${cell}" height="${cell}" rx="3" fill="${fills[level]}" fill-opacity="${opacities[level]}"><title>${escape(day.date)}: ${number(day.contributionCount)}</title></rect>`;
    }
  });

  return svgDocument(
    1000,
    226,
    "Contribution calendar",
    `${number(data.total)} contributions in the last year. Each cell represents one day.`,
    body,
  );
}

async function main() {
  const data = await loadStats();
  const date = updated();
  const files = new Map([
    ["stats-overview.svg", overviewSvg(data, date)],
    ["stats-opensource.svg", openSourceSvg(data, date)],
    ["stats-languages.svg", languagesSvg(data, date)],
    ["stats-contributions.svg", contributionsSvg(data, date)],
  ]);

  mkdirSync(OUT, { recursive: true });
  for (const [name, content] of files) {
    writeFileSync(join(OUT, name), content, "utf8");
  }
  console.log(
    `source=${data.source} followers=${data.followers} publicRepos=${data.repoCount} stars=${data.stars} contributions=${data.total} externalPrs=${data.externalPrs || 0} externalIssues=${data.externalIssues || 0} externalRepos=${(data.externalRepos || []).length}`,
  );
  console.log(`languages=${Object.keys(data.langs).join(", ") || "none reported"}`);
  console.log(`updated=${date}`);
  console.log(`Generated ${files.size} SVGs in ${OUT}`);
}

main().catch((error) => {
  console.error(`Unable to generate live GitHub stats: ${error.message}`);
  process.exitCode = 1;
});
