// shavlo Service Worker — Offline Shell Cache + Rich Web Push + Quick Reply + Background Sync
const CACHE_NAME = 'shavlo-shell-v1229';
const MEDIA_CACHE = 'shavlo-media-cache-v1';
const MAX_MEDIA_ITEMS = 50;
const MEDIA_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const SHELL_ASSETS = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png'];

async function trimMediaCache(cache) {
  try {
    const keys = await cache.keys();
    const now = Date.now();
    const kept = [];
    for (const req of keys) {
      const res = await cache.match(req);
      const cachedAt = res ? Number(res.headers.get('sw-cached-at') || 0) : 0;
      if (cachedAt && now - cachedAt > MEDIA_TTL_MS) {
        await cache.delete(req);
      } else {
        kept.push({ req, cachedAt });
      }
    }
    if (kept.length > MAX_MEDIA_ITEMS) {
      kept.sort((a, b) => a.cachedAt - b.cachedAt);
      const dropCount = kept.length - MAX_MEDIA_ITEMS;
      for (let i = 0; i < dropCount; i++) {
        await cache.delete(kept[i].req);
      }
    }
  } catch (_) {}
}

async function storeWithTtl(cache, req, res) {
  try {
    const headers = new Headers(res.headers);
    headers.set('sw-cached-at', String(Date.now()));
    const body = await res.clone().arrayBuffer();
    const stamped = new Response(body, { status: res.status, statusText: res.statusText, headers });
    await cache.put(req, stamped);
    await trimMediaCache(cache);
  } catch (_) {}
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== MEDIA_CACHE).map((k) => caches.delete(k)))
    ).then(() => caches.open(MEDIA_CACHE).then((mc) => trimMediaCache(mc)).catch(() => {}))
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || req.headers.has('range') || req.destination === 'video') return;
  const url = new URL(req.url);
  if (((url.hostname.endsWith('.supabase.co') && url.pathname.includes('/storage/v1/object/public/shavlo-media/')) || (url.hostname === 'res.cloudinary.com' && url.pathname.includes('/image/'))) && !/\.(mp4|mov|webm|m4v)(\?|$)/i.test(url.pathname)) {
    event.respondWith(
      caches.open(MEDIA_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) {
          const cachedAt = Number(cached.headers.get('sw-cached-at') || 0);
          if (!cachedAt || Date.now() - cachedAt < MEDIA_TTL_MS) {
            return cached;
          }
          await cache.delete(req).catch(() => {});
        }
        try {
          const res = await fetch(req);
          if (res && res.ok && res.status === 200) {
            storeWithTtl(cache, req, res);
          }
          return res;
        } catch (_) {
          return cached || Response.error();
        }
      })
    );
    return;
  }
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});

self.addEventListener('push', (event) => {
  let data = { title: 'shavlo', body: 'New encrypted message', tag: 'shavlo-msg', roomId: '' };
  try {
    if (event.data) data = Object.assign(data, event.data.json());
  } catch (_) {}
  const roomTag = data.isCall
    ? ('shavlo-call-' + (data.roomId || 'active'))
    : (data.roomId ? ('shavlo-room-' + data.roomId) : (data.tag || 'shavlo-msg'));

  if (data.dismissCall) {
    event.waitUntil(
      self.registration.getNotifications({ tag: 'shavlo-call-' + (data.roomId || 'active') }).then((ns) => {
        ns.forEach((n) => n.close());
      })
    );
    return;
  }

  const notifData = { url: data.roomId ? ('./?chat=' + encodeURIComponent(data.roomId)) : (data.url || './'), roomId: data.roomId || '' };
  const basicOpts = {
    body: data.body || 'New activity',
    icon: './icon-192.png',
    badge: './icon-192.png',
    tag: roomTag,
    data: notifData
  };
  const richOpts = Object.assign({}, basicOpts, {
    renotify: true,
    vibrate: data.isCall ? [220, 120, 220, 120, 220] : [90, 40, 90],
    actions: data.isCall ? [{ action: 'open', title: 'Answer' }, { action: 'decline', title: 'Decline' }] : []
  });
  event.waitUntil(
    self.registration.showNotification(data.title || 'shavlo', richOpts).catch(() =>
      self.registration.showNotification(data.title || 'shavlo', basicOpts)
    )
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const notifData = event.notification.data || {};
  const roomId = notifData.roomId || '';
  let targetUrl = './';
  try {
    const parsedUrl = new URL(notifData.url || './', self.location.origin);
    if (parsedUrl.origin === self.location.origin) targetUrl = parsedUrl.href;
  } catch (_) {}

  if (event.action === 'decline') return;

  if (event.action === 'mark-read' && roomId) {
    event.waitUntil(
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
        clients.forEach((c) => {
          try { c.postMessage({ type: 'mark_read', roomId }); } catch (_) {}
        });
      })
    );
    return;
  }

  if (event.action === 'reply' && event.reply && roomId) {
    const replyText = String(event.reply).trim();
    event.waitUntil(
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
        if (clients.length > 0) {
          try { clients[0].postMessage({ type: 'quick_reply', roomId, text: replyText }); } catch (_) {}
          return;
        }
        if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
      })
    );
    return;
  }

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const c of clients) {
        if ('focus' in c) {
          if (roomId) {
            try { c.postMessage({ type: 'open_chat', roomId }); } catch (_) {}
          }
          return c.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});

self.addEventListener('sync', (event) => {
  if (event.tag === 'shavlo-outbox-sync') {
    event.waitUntil(
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
        clients.forEach((c) => {
          try { c.postMessage({ type: 'flush_outbox' }); } catch (_) {}
        });
      })
    );
  }
});
