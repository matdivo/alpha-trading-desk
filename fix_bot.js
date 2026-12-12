const fs = require('fs');
const readline = require('readline');
const { execSync } = require('child_process');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((res) => rl.question(q, (ans) => res(ans.trim())));

(async () => {
  try {
    if (!fs.existsSync('wrangler.jsonc')) {
      throw new Error('wrangler.jsonc not found. Run node setup_cf.js first.');
    }

    const cfg = JSON.parse(fs.readFileSync('wrangler.jsonc', 'utf8'));
    console.log('Current wrangler.jsonc ADMIN_ID:', cfg.vars?.ADMIN_ID);

    const botToken = await ask('1. Paste your Bot API Token from @BotFather: ');
    const meRes = await fetch(`https://api.telegram.org/bot${botToken}/getMe`);
    const me = await meRes.json();
    if (!me.ok) {
      throw new Error('Invalid Bot Token: ' + JSON.stringify(me));
    }
    console.log(`Verified Bot: @${me.result.username} (Bot ID: ${me.result.id})`);

    const whBefore = await (await fetch(`https://api.telegram.org/bot${botToken}/getWebhookInfo`)).json();
    console.log('Current Webhook URL:', whBefore.result?.url || '(none)');
    if (whBefore.result?.last_error_message) {
      console.log('Previous Webhook Error:', whBefore.result.last_error_message);
    }

    const rawId = await ask(`2. Enter your personal numeric Telegram ID from @userinfobot (press Enter to keep ${cfg.vars?.ADMIN_ID}): `);
    const adminId = (rawId || String(cfg.vars?.ADMIN_ID || '')).replace(/\D/g, '');

    if (!adminId) {
      throw new Error('Numeric Telegram ID is required.');
    }
    if (adminId === String(me.result.id)) {
      throw new Error('You entered the BOT ID! Message @userinfobot in Telegram to get YOUR personal numeric ID.');
    }

    // Test sending a direct message to verify botToken + adminId
    const testSend = await (
      await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: adminId,
          text: 'Direct API check passed! Updating Cloudflare Worker webhook now...',
        }),
      })
    ).json();

    if (!testSend.ok) {
      throw new Error(`Cannot message ADMIN_ID ${adminId}: ${testSend.description}`);
    }
    console.log('Direct message delivered to your Telegram chat!');

    // Save clean ADMIN_ID and redeploy
    cfg.vars = { ...(cfg.vars || {}), ADMIN_ID: adminId };
    fs.writeFileSync('wrangler.jsonc', JSON.stringify(cfg, null, 2), 'utf8');

    console.log('Updating TG_BOT_TOKEN secret on Cloudflare...');
    execSync('npx wrangler secret put TG_BOT_TOKEN', {
      input: botToken,
      stdio: ['pipe', 'inherit', 'inherit'],
    });

    console.log('Deploying Cloudflare Worker...');
    const deployOut = execSync('npx wrangler deploy', { encoding: 'utf8' });
    const urlMatch = deployOut.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/i);
    if (!urlMatch) {
      throw new Error('Could not find workers.dev URL in deploy output:\n' + deployOut);
    }
    const workerUrl = urlMatch[0];

    // Reset webhook cleanly to clear any Telegram DNS retry backoff
    await fetch(`https://api.telegram.org/bot${botToken}/deleteWebhook?drop_pending_updates=true`);
    const setWh = await (
      await fetch(`https://api.telegram.org/bot${botToken}/setWebhook?url=${encodeURIComponent(workerUrl)}`)
    ).json();
    if (!setWh.ok) {
      throw new Error('setWebhook failed: ' + JSON.stringify(setWh));
    }

    const whAfter = await (await fetch(`https://api.telegram.org/bot${botToken}/getWebhookInfo`)).json();
    console.log('\nALL CHECKS PASSED!');
    console.log('Active Webhook URL:', whAfter.result.url);
    console.log('Now send /start to @' + me.result.username + ' in Telegram!');
  } catch (err) {
    console.error('\nDIAGNOSTIC FOUND ISSUE:', err.message);
  } finally {
    rl.close();
  }
})();