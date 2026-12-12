const fs = require('fs');
const readline = require('readline');
const { execSync } = require('child_process');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((res) => rl.question(q, (ans) => res(ans.trim())));

async function cfApi(cfToken, path, options = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${cfToken}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await res.json();
  if (!res.ok || !data.success) {
    const errMsg = data.errors?.map((e) => `${e.code}: ${e.message}`).join('; ') || JSON.stringify(data);
    throw new Error(`Cloudflare API (${path}) failed: ${errMsg}`);
  }
  return data.result;
}

(async () => {
  try {
    if (!fs.existsSync('worker/index.js')) {
      throw new Error('worker/index.js is missing. Make sure worker/index.js is saved first.');
    }

    let cfToken = (process.env.CLOUDFLARE_API_TOKEN || '').trim();
    if (!cfToken) {
      cfToken = await ask('1. Paste your Cloudflare API Token (Edit Cloudflare Workers): ');
    } else {
      console.log('1. Using saved CLOUDFLARE_API_TOKEN from environment.');
    }
    if (!cfToken) throw new Error('Cloudflare API Token is required.');

    const botToken = await ask('2. Paste your Telegram Bot API Token (from @BotFather): ');
    const me = await (await fetch(`https://api.telegram.org/bot${botToken}/getMe`)).json();
    if (!me.ok) {
      throw new Error('Invalid Telegram Bot Token: ' + JSON.stringify(me));
    }
    console.log(`   Verified Bot: @${me.result.username} (Bot ID: ${me.result.id})`);

    const rawId = await ask('3. Paste your personal numeric Telegram ID (from @userinfobot): ');
    const adminId = rawId.replace(/\D/g, '');
    if (!adminId) throw new Error('Numeric Telegram ID is required.');
    if (adminId === String(me.result.id)) {
      throw new Error('You entered the BOT ID! Message @userinfobot in Telegram to get YOUR personal numeric ID.');
    }

    // Verify Telegram can message your personal chat ID
    const testSend = await (
      await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: adminId,
          text: 'Telegram ID verified! Deploying Cloudflare Worker now...',
        }),
      })
    ).json();
    if (!testSend.ok) {
      throw new Error(`Telegram cannot message ID ${adminId}: ${testSend.description}`);
    }
    console.log('   Sent test confirmation message to your Telegram chat.');

    // Fetch Cloudflare Account ID
    console.log('\nFetching Cloudflare Account ID...');
    const accounts = await cfApi(cfToken, '/accounts');
    if (!accounts.length) {
      throw new Error('No Cloudflare accounts found for this token. Ensure Account Resources = All accounts.');
    }
    const accountId = accounts[0].id;
    console.log(`   Account: ${accounts[0].name} (${accountId})`);

    // Find or create KV namespace via Cloudflare REST API
    console.log('Setting up DESK_KV namespace...');
    const namespaces = await cfApi(cfToken, `/accounts/${accountId}/storage/kv/namespaces?per_page=100`);
    let kv = namespaces.find((n) => n.title === 'alpha-trading-desk-DESK_KV' || n.title === 'DESK_KV');
    if (!kv) {
      kv = await cfApi(cfToken, `/accounts/${accountId}/storage/kv/namespaces`, {
        method: 'POST',
        body: JSON.stringify({ title: 'alpha-trading-desk-DESK_KV' }),
      });
      console.log('   Created new KV Namespace:', kv.id);
    } else {
      console.log('   Reusing existing KV Namespace:', kv.id);
    }

    // Ensure workers.dev subdomain exists on new Cloudflare accounts
    try {
      await cfApi(cfToken, `/accounts/${accountId}/workers/subdomain`);
    } catch {
      const sub = `alpha-desk-${accountId.slice(0, 8)}`;
      console.log(`   Registering workers.dev subdomain: ${sub}...`);
      try {
        await cfApi(cfToken, `/accounts/${accountId}/workers/subdomain`, {
          method: 'PUT',
          body: JSON.stringify({ subdomain: sub }),
        });
      } catch (subErr) {
        console.log('   Subdomain notice:', subErr.message);
      }
    }

    // Write wrangler.jsonc
    const wranglerConfig = {
      name: 'alpha-trading-desk',
      account_id: accountId,
      main: 'worker/index.js',
      compatibility_date: '2026-12-01',
      vars: { ADMIN_ID: adminId },
      kv_namespaces: [{ binding: 'DESK_KV', id: kv.id }],
    };
    fs.writeFileSync('wrangler.jsonc', JSON.stringify(wranglerConfig, null, 2), 'utf8');
    console.log('Saved wrangler.jsonc');

    const childEnv = {
      ...process.env,
      CLOUDFLARE_API_TOKEN: cfToken,
      CLOUDFLARE_ACCOUNT_ID: accountId,
    };

    console.log('Uploading TG_BOT_TOKEN secret to Cloudflare...');
    execSync('npx --yes wrangler secret put TG_BOT_TOKEN', {
      input: botToken,
      env: childEnv,
      stdio: ['pipe', 'inherit', 'inherit'],
    });

    console.log('Deploying Cloudflare Worker...');
    const deployOut = execSync('npx --yes wrangler deploy', {
      encoding: 'utf8',
      env: childEnv,
    });
    console.log(deployOut);

    const urlMatch = deployOut.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/i);
    if (!urlMatch) {
      throw new Error('Could not find workers.dev URL in deploy output.');
    }
    const workerUrl = urlMatch[0];

    // Reset and register Telegram webhook
    await fetch(`https://api.telegram.org/bot${botToken}/deleteWebhook?drop_pending_updates=true`);
    const whJson = await (
      await fetch(`https://api.telegram.org/bot${botToken}/setWebhook?url=${encodeURIComponent(workerUrl)}`)
    ).json();
    if (!whJson.ok) {
      throw new Error('Telegram setWebhook failed: ' + JSON.stringify(whJson));
    }

    console.log('\nALL CHECKS PASSED! Worker URL:', workerUrl);
    console.log(`Open @${me.result.username} in Telegram and send /start now!`);
  } catch (err) {
    console.error('\nSETUP ERROR:', err.message);
  } finally {
    rl.close();
  }
})();