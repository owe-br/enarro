import { PROOF_ORIGIN } from "../apps/extension/src/shared/fixture.ts";

const style = `
  :root{font-family:system-ui,sans-serif;color:#242831;background:#f7f8fa;line-height:1.5;color-scheme:light}
  body{margin:0}main{max-width:760px;margin:8vh auto;padding:32px}h1{font-size:42px;letter-spacing:-.03em;line-height:1.15}
  p{font-size:18px;max-width:60ch}header{font-size:15px;color:#5c6470;padding-bottom:24px;border-bottom:1px solid #a5aab2}
  a,button{display:inline-block;background:#a52639;color:white;border:0;border-radius:8px;padding:12px 20px;font:600 18px system-ui;text-decoration:none;cursor:pointer;margin-top:22px}
  label{display:block;font-weight:600;margin-top:24px}input{display:block;font:18px system-ui;padding:10px;border:1px solid #7c8490;border-radius:6px;margin-top:8px;min-width:260px}
  :root:has(.proof-first-tab){background:#fdb19a}
  :root:has(.proof-second-tab){background:#8abdf4}
  :focus-visible{outline:3px solid #176693;outline-offset:3px}.note{background:white;padding:18px;border-radius:8px;margin-top:28px}.step{color:#5c6470;font-size:14px}
`;

const pages: Record<string, { title: string; body: string }> = {
  "/start": {
    title: "Start the walkthrough",
    body: '<p class="step">Start page</p><h1>A short browser walkthrough</h1><p>This is a local example, not a real account. Enarro will follow three links and fill one masked test field.</p><a href="/details">Start the walkthrough</a>',
  },
  "/details": {
    title: "Test details",
    body: '<p class="step">Test details</p><h1>Keep typed secrets out of the log</h1><p>The test driver fills a fake password through its local credential resolver. The action log must never include the value.</p><form id="proof-form"><label for="test-password">Test password</label><input id="test-password" type="password" autocomplete="off" required /><button type="submit">Send test note</button></form>',
  },
  "/done": {
    title: "Test note sent",
    body: '<p class="step">Test result</p><h1>The test note is sent</h1><p>This page replaced the form. The recording should show both the click and the new page.</p><a href="/finish">Show result</a>',
  },
  // A sign-in in a new tab that ends on an app page in that tab, as an OAuth callback does.
  "/tabs": {
    title: "Connect a calendar",
    body: '<p class="step proof-first-tab">First tab</p><h1>Connect a test calendar</h1><p>The sign-in opens in a new tab, like a real sign-in with another site.</p><a href="/tabs/sign-in" target="_blank">Connect calendar</a>',
  },
  "/tabs/sign-in": {
    title: "Allow access",
    body: '<p class="step proof-second-tab">New tab</p><h1>Let the local example read the test calendar?</h1><p>Local example only. Nothing is shared.</p><a href="/tabs/callback?code=local-test">Allow</a>',
  },
  "/tabs/connected": {
    title: "Calendar connected",
    body: '<p class="step proof-second-tab">New tab</p><h1>Calendar connected</h1><p>The sign-in finished in this tab, and the tab stays open. Go back to the first tab to keep going.</p>',
  },
  "/browser-dialog": {
    title: "Local sign-in prompt",
    body: '<h1>Local sign-in prompt</h1><p>These buttons use test accounts in the disposable browser profile.</p><button id="saved-login">Open saved logins</button><button id="after-dialog">Continue on the page</button>',
  },
  "/passkey-dialog": {
    title: "Local passkey prompt",
    body: '<h1>Local passkey prompt</h1><label>Username <input autocomplete="username webauthn"></label><button id="passkey-modal">Open passkey prompt</button><button id="after-dialog">Continue on the page</button>',
  },
  "/finish": {
    title: "Walkthrough complete",
    body: '<p class="step">Finished</p><h1>Walkthrough complete</h1><p>The test crossed three page navigations and filled a masked field. Stop recording in Enarro to save and preview the video.</p><div class="note">Local example only. No accounts, messages or payments were changed.</div>',
  },
};

const script = `document.getElementById("proof-form")?.addEventListener("submit", (event) => { event.preventDefault(); location.assign("/done"); });
document.getElementById("fennel-id")?.addEventListener("submit", (event) => { event.preventDefault(); location.assign("/fennel/connected"); });
const savedLogin = document.getElementById("saved-login");
savedLogin?.addEventListener("click", () => {
  savedLogin.dataset.state = "pending";
  void navigator.credentials.get({ password: true, mediation: "optional" }).then(
    () => { savedLogin.dataset.state = "answered"; },
    () => { savedLogin.dataset.state = "cancelled"; },
  );
});
const passkey = document.getElementById("passkey-modal");
const publicKey = { challenge: new Uint8Array(32), timeout: 60_000 };
const conditional = new AbortController();
if (passkey && typeof PublicKeyCredential !== "undefined") {
  void navigator.credentials.get({ publicKey, mediation: "conditional", signal: conditional.signal }).catch(() => undefined);
  passkey.addEventListener("click", () => {
    conditional.abort();
    void navigator.credentials.get({ publicKey }).catch(() => undefined);
  });
}
document.getElementById("after-dialog")?.addEventListener("click", () => {
  const clicks = Number(sessionStorage.getItem("page-clicks") ?? "0");
  sessionStorage.setItem("page-clicks", String(clicks + 1));
});`;

// Fennel, the made-up team app from the site's film, for the site's real sample: a week view with
// a Connect calendar banner, the Fennel ID sign-in it opens, and the week with the calendar in.
const fennelStyle = `
  :root{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#1f2430;background:#f4f5f7;color-scheme:light}
  *{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;grid-template-columns:220px 1fr}
  aside{background:#fff;border-right:1px solid #e3e5ea;padding:20px 14px;display:flex;flex-direction:column;gap:4px}
  .logo{display:flex;align-items:center;gap:10px;font-weight:700;font-size:18px;margin:0 6px 18px}
  .logo i{display:grid;place-items:center;width:30px;height:30px;border-radius:8px;background:#3767a6;color:#fff;font-style:normal}
  aside a{color:#3d4352;text-decoration:none;padding:9px 10px;border-radius:8px;font-size:15px}aside a.on{background:#e7eef8;color:#1f2430;font-weight:600}
  .me{margin-top:auto;display:flex;align-items:center;gap:10px;padding:10px;font-size:14px}
  .avatar{display:inline-grid;place-items:center;width:30px;height:30px;border-radius:50%;background:#e7e9ee;font-size:12px;font-weight:700}
  main{padding:28px 32px}header{display:flex;justify-content:space-between;align-items:center}
  h1{margin:0;font-size:26px;letter-spacing:-.02em}.sub{margin:2px 0 0;color:#6b7180;font-size:14px}
  .team{display:flex}.team .avatar{margin-left:-6px;border:2px solid #f4f5f7}
  .banner{display:flex;align-items:center;gap:16px;margin:22px 0;padding:16px 18px;border-radius:14px;background:#fff;border:1px solid #e3e5ea}
  .banner.ok{background:#e9f5ec;border-color:#cfe6d6}.banner b{display:block;font-size:16px}.banner span{color:#5b6170;font-size:14px}
  .banner .grow{flex:1}.round{display:grid;place-items:center;width:40px;height:40px;border-radius:50%;background:#e7eef8;color:#3767a6;font-weight:700}
  .ok .round{background:#2f7a47;color:#fff}.chip{padding:6px 12px;border-radius:999px;background:#d7eedd;color:#22603a;font-weight:600;font-size:14px}
  .button{display:inline-block;border:0;border-radius:10px;padding:11px 18px;background:#3767a6;color:#fff;font:600 15px system-ui,sans-serif;text-decoration:none;cursor:pointer}
  .week{display:grid;grid-template-columns:repeat(5,1fr);gap:10px}.day{background:#fff;border:1px solid #e3e5ea;border-radius:12px;min-height:440px;padding:10px}
  .day h2{margin:0 0 10px;font-size:14px;color:#5b6170;font-weight:600}.event{border-left:3px solid #3767a6;background:#eef3fa;border-radius:6px;padding:8px 10px;margin-bottom:8px;font-size:14px}
  .event.mine{border-color:#b07d12;background:#fbf4e1}.event small{display:block;color:#5b6170}
  .center{grid-column:1/-1;display:grid;place-items:center}.card{width:380px;background:#fff;border:1px solid #e3e5ea;border-radius:16px;padding:28px}
  .card h1{font-size:22px}label{display:block;font-weight:600;font-size:14px;margin-top:16px}
  input{display:block;width:100%;font:16px system-ui,sans-serif;padding:10px 12px;border:1px solid #9aa0ab;border-radius:8px;margin-top:6px}
  .card .button{width:100%;margin-top:22px}:focus-visible{outline:3px solid #3767a6;outline-offset:2px}
`;

function fennelWeek(connected: boolean): string {
  const days: [string, [string, string, boolean][]][] = [
    [
      "Mon 2",
      [
        ["Standup", "9:30", false],
        ["Design sync", "11:00", false],
      ],
    ],
    [
      "Tue 3",
      [
        ["Sprint plan", "10:00", false],
        ["Noor lunch", "12:30", connected],
      ],
    ],
    ["Wed 4", connected ? [["Client call", "14:00", true]] : []],
    [
      "Thu 5",
      [
        ["Retro", "15:00", false],
        ...(connected ? [["Dentist", "17:30", true] as [string, string, boolean]] : []),
      ],
    ],
    ["Fri 6", connected ? [["Friday demo", "15:00", true]] : []],
  ];
  const banner = connected
    ? '<section class="banner ok" role="status"><span class="round">✓</span><div class="grow"><b>Calendar connected</b><span>Your meetings now show with the team\'s plans.</span></div><span class="chip">Connected</span></section>'
    : '<section class="banner"><span class="round">+</span><div class="grow"><b>Add your own calendar</b><span>See your meetings next to the team\'s plans.</span></div><a class="button" href="/fennel/id">Connect calendar</a></section>';
  return `<aside><div class="logo"><i>F</i>Fennel</div><a class="on" href="/fennel">Week</a><a href="/fennel">Projects</a><a href="/fennel">People</a><a href="/fennel">Settings</a><div class="me"><span class="avatar">MA</span>Maya</div></aside>
  <main><header><div><h1>Team week</h1><p class="sub">This week</p></div><div class="team"><span class="avatar">MA</span><span class="avatar">NO</span><span class="avatar">TH</span><span class="avatar">AN</span></div></header>
  ${banner}<div class="week">${days
    .map(
      ([day, events]) =>
        `<div class="day"><h2>${day}</h2>${events.map(([name, time, mine]) => `<div class="event${mine ? " mine" : ""}">${name}<small>${time}</small></div>`).join("")}</div>`,
    )
    .join("")}</div></main>`;
}

const fennelPages: Record<string, { title: string; body: string }> = {
  "/fennel": { title: "Team week", body: fennelWeek(false) },
  "/fennel/id": {
    title: "Sign in to Fennel ID",
    body: '<div class="center"><form class="card" id="fennel-id"><div class="logo"><i>F</i>Fennel ID</div><h1>Sign in</h1><p class="sub">to connect your calendar</p><label for="email">Email</label><input id="email" type="email" autocomplete="off" required /><label for="password">Password</label><input id="password" type="password" autocomplete="off" required /><button class="button" type="submit">Continue</button></form></div>',
  },
  "/fennel/connected": { title: "Team week", body: fennelWeek(true) },
};

export function createProofServer() {
  const url = new URL(PROOF_ORIGIN);
  return Bun.serve({
    hostname: "127.0.0.1",
    port: Number(url.port),
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/tabs/callback")
        return new Response(null, {
          status: 302,
          headers: { Location: "/tabs/connected", "Cache-Control": "no-store" },
        });
      if (path === "/fixture.js")
        return new Response(script, {
          headers: { "Content-Type": "text/javascript; charset=utf-8" },
        });
      const fennel = fennelPages[path];
      if (fennel)
        return new Response(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${fennel.title} | Fennel</title><style>${fennelStyle}</style><script src="/fixture.js" defer></script></head><body>${fennel.body}</body></html>`,
          { headers: htmlHeaders },
        );
      const page = pages[path];
      if (!page) return new Response("This local test page does not exist.", { status: 404 });
      return new Response(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${page.title} | Enarro local test</title><style>${style}</style><script src="/fixture.js" defer></script></head><body><main><header>Enarro browser recording check</header>${page.body}</main></body></html>`,
        { headers: htmlHeaders },
      );
    },
  });
}

const htmlHeaders = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

if (import.meta.main) {
  const server = createProofServer();
  console.log(`Local example available at ${PROOF_ORIGIN}/start (port ${server.port}).`);
}
