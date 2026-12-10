import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../http';
import { runQuickBooksReceiptSlice } from './paymentReceiptBackground';
import type { Environment } from './preview';

export class QuickBooksReceiptAlarm extends DurableObject<Env> {
  private async schedule(at: number, advance = true) {
    await this.ctx.storage.transaction(async txn => {
      const stored = await txn.getAlarm();
      if (stored === null || (advance && at < stored)) await txn.setAlarm(at);
    });
  }

  async fetch(req: Request) {
    const url = new URL(req.url);
    const mode = url.pathname.slice(1);
    if (req.method !== 'POST' || (mode !== 'production' && mode !== 'sandbox')) return new Response(null, { status: 404 });
    await this.ctx.storage.put('mode', mode);
    await this.schedule(Date.now(), url.searchParams.has('expedite'));
    return new Response(null, { status: 204 });
  }

  async alarm() {
    const mode = await this.ctx.storage.get<Environment>('mode');
    if (!mode) return;
    const nextAt = await runQuickBooksReceiptSlice(this.env, mode);
    if (nextAt !== null) await this.schedule(Math.max(nextAt, Date.now() + 1_000));
  }
}
