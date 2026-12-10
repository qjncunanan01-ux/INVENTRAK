// Post a failed nightly check to the human who can fix it.
//
// Why a script and not two copies of curl: the JSON body differs by service.
// Slack wants {"text": "…"}, Discord wants {"content": "…"} and returns 400 for
// the wrong shape. The nightly workflow runs this on failure, and the manual
// "test alert" job runs it on demand, so the knowledge lives here once.
//
// Env:
//   OPS_ALERT_WEBHOOK  the URL (missing = print how to set it, exit 0)
//   OPS_ALERT_JOB      which check failed, e.g. "smoke test (smoke)"
//   OPS_ALERT_RUN_URL  link to the failed run
//
// The exit code is always 0. The job is already red; a second red step that says
// "could not post" only buries the failure that matters.
const webhook = process.env.OPS_ALERT_WEBHOOK || '';
const job = process.env.OPS_ALERT_JOB || 'nightly ops check';
const runUrl = process.env.OPS_ALERT_RUN_URL || '';

const message = `INVENTRAK nightly check failed: ${job}${runUrl ? `\n${runUrl}` : ''}`;

// Discord rejects a body without "content"; Slack rejects a body without
// "text". Detect the host rather than sending both and hoping.
const isDiscord = /discord(app)?\.com\/api\/webhooks/i.test(webhook);
const payload = isDiscord
  ? { content: message }
  : {
    text: message,
    // Blocks render as a readable card in Slack; a plain "text" endpoint
    // ignores the extra key.
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `*${message.split('\n')[0]}*` } },
      ...(runUrl ? [{ type: 'section', text: { type: 'mrkdwn', text: `<${runUrl}|Open the failed run>` } }] : []),
    ],
  };

async function main() {
  if (!webhook) {
    console.log('No OPS_ALERT_WEBHOOK secret is set, so this failure stays in GitHub.');
    console.log('To get a message instead: Settings -> Secrets and variables -> Actions');
    console.log('-> New repository secret, name OPS_ALERT_WEBHOOK, value = your Slack or');
    console.log('Discord incoming-webhook URL. See AGENTS.md.');
    return;
  }

  try {
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) {
      console.log(`Alert sent (${res.status}).`);
    } else {
      const body = await res.text();
      console.log(`Alert NOT sent: HTTP ${res.status} ${body.slice(0, 200)}`);
    }
  } catch (err) {
    console.log(`Alert NOT sent: ${err.message}`);
  }
}

main().catch((err) => {
  // Never fail the job twice: the check that called this already failed.
  console.log(`Alert NOT sent: ${err.message}`);
});
