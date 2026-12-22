import { api, db } from 'sdk';
import { eq } from 'sdk/db';
import { signals, accounts } from 'schema';
import { getSecret, getAllParams } from 'lib/config';
import { dispatchWorker } from 'lib/github';

const ADMIN_ID = 1002310373102;

export default async function (cq) {
  if (!cq || cq.from?.id !== ADMIN_ID) return;
  await api.answerCallbackQuery({ callback_query_id: cq.id });

  const [action, idStr] = (cq.data || '').split(':');
  const signalId = Number(idStr);
  const chatId = cq.message?.chat?.id;
  const messageId = cq.message?.message_id;
  if (!signalId || !chatId) return;

  const sig = await db.select().from(signals).where(eq(signals.id, signalId)).get();
  if (!sig) return;

  if (action === 'rej') {
    await db.update(signals).set({ status: 'rejected' }).where(eq(signals.id, signalId)).run();
    await api.editMessageText({ chat_id: chatId, message_id: messageId, text: `Signal #${signalId} rejected.` });
    return;
  }

  if (action === 'exec') {
    if (sig.status !== 'pending') {
      await api.sendMessage({ chat_id: chatId, text: `Signal #${signalId} already ${sig.status}.` });
      return;
    }
    await db.update(signals).set({ status: 'executing' }).where(eq(signals.id, signalId)).run();
    await api.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: `ROUTING #${signalId} (${sig.symbol} ${sig.direction}) to ${sig.assetClass.toUpperCase()} accounts...`,
    });

    try {
      const [ghPat, ghRepo, params, accts] = await Promise.all([
        getSecret('GH_PAT'),
        getSecret('GH_REPO'),
        getAllParams(),
        db.select().from(accounts).where(eq(accounts.active, 1)).all(),
      ]);
      await dispatchWorker({
        ghPat,
        ghRepo,
        mode: 'execute_multi',
        payload: { chatId, signal: sig, params, accounts: accts },
      });
    } catch (err) {
      await db.update(signals).set({ status: 'failed' }).where(eq(signals.id, signalId)).run();
      await api.sendMessage({ chat_id: chatId, text: `Dispatch error: ${err.message}` });
    }
  }
}
