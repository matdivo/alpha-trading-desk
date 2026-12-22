import { fetchJsonWithRetry } from 'lib/http';

export async function dispatchWorker({ ghPat, ghRepo, mode, payload }) {
  const url = `https://api.github.com/repos/${ghRepo}/actions/workflows/trade_runner.yml/dispatches`;
  await fetchJsonWithRetry(url, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${ghPat}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ref: 'main',
      inputs: {
        mode,
        payload_json: JSON.stringify(payload || {}),
      },
    }),
  });
}
