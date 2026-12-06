import { createHash } from 'crypto';

export const PAGE_STYLE = `
  :root { color-scheme: light dark; }
  body { font: 17px/1.5 system-ui, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; }
  main { max-width: 24rem; padding: 2rem 1.5rem; text-align: center; }
  a { display: block; margin: 1.25rem 0; padding: 1.1rem 1rem; border-radius: 0.8rem; background: #1f6feb; color: #fff; text-decoration: none; font-size: 1.15rem; font-weight: 700; }
  a.secondary { background: transparent; color: inherit; border: 1px solid currentColor; opacity: 0.82; font-size: 1rem; font-weight: 600; padding: 0.85rem 1rem; }
  p { opacity: 0.8; }
  [hidden] { display: none; }
`;

export const inlineHash = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

/**
 * A page a DMed link opens, which hands the one-time value in its fragment to Finish-Line Desk or the mobile app. The
 * fragment never reaches the host, and the page spends nothing, so a link preview fetching it costs the person nothing.
 */
function linkPage(page: {
  title: string;
  deskLabel?: string;
  deskHash?: string;
  deepLink: string;
  field: string;
  help: string;
  incomplete: string;
}) {
  const deskMarkup = page.deskLabel ? `<a id="desk">${page.deskLabel}</a>\n` : '';
  const openClass = page.deskLabel ? ' class="secondary"' : '';
  const script = `
  var value = location.hash.slice(1);
  var open = document.getElementById('open');
  var desk = document.getElementById('desk');
  if (/^[A-Za-z0-9_-]{43}$/.test(value)) {
    open.href = ${JSON.stringify(`${page.deepLink}?${page.field}=`)} + encodeURIComponent(value) + '&host=' + encodeURIComponent(location.host);
    if (desk && ${JSON.stringify(Boolean(page.deskHash))}) desk.href = ${JSON.stringify(page.deskHash ?? '')} + encodeURIComponent(value);
  } else {
    open.hidden = true;
    if (desk) desk.hidden = true;
    document.getElementById('note').textContent = ${JSON.stringify(page.incomplete)};
  }
`;
  return {
    csp: `default-src 'none'; script-src ${inlineHash(script)}; style-src ${inlineHash(PAGE_STYLE)}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${page.title}</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main>
<h1>${page.title}</h1>
${deskMarkup}<a id="open"${openClass}>Open in Anderton${page.deskLabel ? ' app' : ''}</a>
<p id="note">${page.help}</p>
</main>
<script>${script}</script>
</body>
</html>
`,
  };
}

export const PAIR_PAGE = linkPage({
  title: 'Finish Pairing',
  deskLabel: 'Open in Finish-Line Desk',
  deskHash: '/desk#pair=',
  deepLink: 'anderton://pair',
  field: 'code',
  help: "Open in your browser with Finish-Line Desk, or use the Anderton mobile app if installed. If nothing opens, copy this page's link and paste it into the app.",
  incomplete: 'This link is incomplete. Ask your agent to run ncl mobile pair again.',
});

export const REPLIES_PAGE = linkPage({
  title: 'Reply from Anderton',
  deepLink: 'anderton://replies-enabled',
  field: 'claim',
  help: 'If nothing opens, open this link on the phone that asked for it.',
  incomplete: 'This link is incomplete. Turn on replies in the app again.',
});
