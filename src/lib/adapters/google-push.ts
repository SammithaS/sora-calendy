export interface GooglePushStatus {
  message: string;
  webhookUrl: string | null;
}

export function startGooglePush(
  getToken: () => Promise<string>,
  sync: () => Promise<boolean>,
  report: (status: GooglePushStatus) => void,
): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  const endpoint = '/api/calendar-push';
  let webhookUrl: string | null = null;
  let timer: ReturnType<typeof setTimeout>;
  let channel: { id: string; resourceId: string; expiration: number; readToken: string } | undefined;
  let accessToken: string | undefined;
  let revision: string | null = null;

  function stopChannel() {
    if (!channel || !accessToken) return;
    const { id, resourceId } = channel;
    void fetch('https://www.googleapis.com/calendar/v3/channels/stop', {
      method: 'POST', keepalive: true,
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, resourceId }),
    }).catch(() => {});
  }

  async function json(path = '', token?: string, method = 'GET') {
    const res = await fetch(endpoint + path, {
      method, cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) throw new Error('Calendar push unavailable.');
    return res.json();
  }

  async function check() {
    let interval = 5000;
    try {
      if (document.hidden) return;
      if (!channel || channel.expiration - Date.now() < 5 * 60_000) {
        const token = await getToken();
        const next = await json('?action=subscribe', token, 'POST');
        if (signal.aborted) return;
        stopChannel();
        channel = next;
        accessToken = token;
        revision = null;
        await sync();
      }
      if (!channel || signal.aborted) return;
      const status = await json(`?action=status&id=${encodeURIComponent(channel.id)}`, channel.readToken);
      if (status.revision && status.revision !== revision && await sync()) revision = status.revision;
      if (!signal.aborted) report({ webhookUrl, message: 'Active · checking for push notifications every 5 seconds' });
    } catch {
      interval = 60_000;
      if (!signal.aborted) report({ webhookUrl, message: 'Push unavailable · using regular sync' });
    } finally {
      if (!signal.aborted) timer = setTimeout(check, interval);
    }
  }

  void (async () => {
    try {
      if (location.protocol === 'https:') webhookUrl = (await json()).webhookUrl;
    } catch { /* A standalone build can use regular sync. */ }
    if (signal.aborted) return;
    if (webhookUrl) {
      report({ webhookUrl, message: 'Starting Google Calendar push' });
      await check();
    } else {
      report({ webhookUrl, message: 'Not configured · using regular sync' });
    }
  })();

  return () => { controller.abort(); clearTimeout(timer); stopChannel(); };
}
